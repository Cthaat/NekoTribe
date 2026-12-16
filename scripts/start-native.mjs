// Go / Rust 原生后端统一启动与预检编排器。
// 同时支持源码模式、显式二进制模式（--binary）与发布包自动模式（基于 native-package.json），
// 负责环境变量分层合并、必填项与端口校验、可选 ffprobe 注入，以及 --check / --check-config / skills 子命令调度。
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(scriptDirectory, '../..');
const usage = 'Usage: node start-native.mjs <go|rust> [--env-file PATH]... [--binary PATH] [--check|--check-config|skills ...], or omit the backend in a native worktree or release directory';
// 各原生后端的默认端口、端口环境变量键、源码清单标识及源码模式运行命令。
const backends = {
  go: {port:30006, portKey:'GO_BACKEND_PORT', manifest:'go.mod', command:'go', args:['run','./cmd/server']},
  rust: {port:30003, portKey:'RUST_BACKEND_PORT', manifest:'Cargo.toml', command:'cargo', args:['run','--locked']},
};
// 原生后端运行所必需的令牌签名密钥与 Oracle 数据库连接项（支持 NUXT_ 前缀优先匹配）。
const required = ['ACCESS_SECRET','REFRESH_SECRET','ORACLE_HOST','ORACLE_SERVICE_NAME','ORACLE_USER','ORACLE_PASSWORD'];

// 解析启动器命令行参数：支持多次 --env-file、单次 --binary，以及互斥的 --check / --check-config / skills 子命令。
function options(argv) {
  const [backend, ...args] = argv;
  if (!Object.hasOwn(backends,backend)) throw Error(usage);
  const envFiles = [];
  let binaryPath;
  let check = false;
  let backendCheck = false;
  let skillArgs;
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    // 遇到 skills 子命令后，其后的参数不再按启动器选项解析，直接原样透传给后端进程。
    if (option === 'skills' && !check && !backendCheck) {
      skillArgs = args.slice(i + 1);
      break;
    }
    if ((option === '--check' || option === '--check-config') && !check && !backendCheck) {
      check = option === '--check';
      backendCheck = option === '--check-config';
      continue;
    }
    if (option !== '--env-file' && (option !== '--binary' || binaryPath)) throw Error(usage);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw Error(usage);
    if (option === '--env-file') envFiles.push(resolve(value));
    else binaryPath = resolve(value);
  }
  return {backend, envFiles, binaryPath, check, backendCheck, skillArgs};
}

// 断言目标路径为可读普通文件，统一抛出脱敏后的业务提示消息。
function requireFile(path, message) {
  try {
    if (statSync(path).isFile()) return;
  } catch {
    // Treat missing or unreadable files alike in the launcher output.
  }
  throw Error(message);
}

// 读取并校验发布包同目录的 native-package.json，核对当前宿主 OS/架构匹配性并提取随行能力标记。
function releaseMetadata() {
  const path = resolve(scriptDirectory, 'native-package.json');
  requireFile(path, 'Release manifest not found. Select a backend for source mode.');
  let manifest;
  try {
    // 限制清单文件上限 8192 字节，防止异常大文件拖慢启动。
    if (statSync(path).size > 8192) throw Error();
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw Error('Invalid native release manifest.');
  }
  if (![1, 2, 3, 4].includes(manifest?.version) || !['go', 'rust'].includes(manifest.backend) ||
      !['windows', 'linux'].includes(manifest.os) || !['x64', 'arm64'].includes(manifest.arch)) {
    throw Error('Invalid native release manifest.');
  }
  // 校验发布包目标平台与当前宿主运行时完全一致，避免运行错误架构二进制。
  const actualOS = process.platform === 'win32' ? 'windows' : process.platform;
  if (manifest.os !== actualOS || manifest.arch !== process.arch) {
    throw Error(`This release targets ${manifest.os}-${manifest.arch}. Use a package for ${actualOS}-${process.arch}.`);
  }
  const executable = `nekotribe-${manifest.backend}${manifest.os === 'windows' ? '.exe' : ''}`;
  const hasProbe = manifest.version === 2 || (manifest.version >= 3 && manifest.ffprobe !== undefined);
  const ffprobe = hasProbe ? `ffprobe${manifest.os === 'windows' ? '.exe' : ''}` : undefined;
  if (manifest.executable !== executable || manifest.ffprobe !== ffprobe) throw Error('Invalid native release manifest.');
  return {backend: manifest.backend, executable, ffprobe, offlineConfigCheck: manifest.offlineConfigCheck === true,
    skillMaintenance: manifest.skillMaintenance === true};
}

// 构建完整的原生后端启动计划（命令、参数、工作目录与合并后的环境变量）；导出以便离线测试直接验证编排逻辑。
export function prepareNativeLaunch(argv, inherited = process.env, root = workspace) {
  const project = resolve(scriptDirectory, '..');
  // 当未显式指定 <go|rust> 时启用自动推导：优先识别发布包清单，其次识别单后端源码 worktree。
  const automatic = argv.length === 0 || argv[0] === 'skills' || argv[0].startsWith('--');
  const release = automatic && existsSync(resolve(scriptDirectory, 'native-package.json')) ? releaseMetadata() : null;
  const sourceBackends = automatic && !release && basename(scriptDirectory) === 'scripts'
    ? Object.keys(backends).filter(name => existsSync(resolve(project, backends[name].manifest)))
    : [];
  if (automatic && !release && sourceBackends.length !== 1) throw Error(usage);
  const localBackend = release?.backend ?? sourceBackends[0];
  const {backend, envFiles, binaryPath: explicitBinary, check, backendCheck, skillArgs} = options(automatic ? [localBackend, ...argv] : argv);
  // 发布包模式禁止再指定 --binary；离线配置检查与 Skill 维护仅在源码模式或标记支持的发布包中开放。
  if (release && explicitBinary) throw Error('Specify a backend to use --binary.');
  if (backendCheck && (explicitBinary || (release && !release.offlineConfigCheck))) {
    throw Error('Offline backend configuration checks require the source worktree or a release created with --build.');
  }
  if (skillArgs && (explicitBinary || (release && !release.skillMaintenance))) {
    throw Error('Skill maintenance requires the source worktree or a release with Skill maintenance support.');
  }
  const binaryPath = release ? resolve(scriptDirectory, release.executable) : explicitBinary;
  const target = backends[backend];
  const source = root === workspace && existsSync(resolve(project, target.manifest))
    ? project
    : resolve(root, backend);
  const cwd = binaryPath ? dirname(binaryPath) : source;
  if (binaryPath) requireFile(binaryPath, 'The backend binary is missing or unreadable.');
  else requireFile(resolve(cwd,target.manifest), 'The selected backend worktree is missing.');

  // 使用无原型对象承载最终环境表；Windows 下统一将键名大写以模拟不区分大小写的覆盖语义。
  const env = Object.create(null);
  function merge(layer) {
    for (const [key,value] of Object.entries(layer)) {
      env[process.platform === 'win32' ? key.toUpperCase() : key] = value;
    }
  }
  // 自动模式下未传 --env-file 时尝试读取默认 .env.<backend>（缺省文件不存在时允许静默跳过）。
  const paths = envFiles.length || !automatic ? envFiles : [resolve(release ? scriptDirectory : source, `.env.${backend}`)];
  for (const path of paths) {
    try {
      merge(parseEnv(readFileSync(path,'utf8')));
    } catch (error) {
      if (automatic && !envFiles.length && error.code === 'ENOENT') continue;
      throw Error(envFiles.length ? 'Could not read an explicit environment file.' : 'Could not read the local backend environment file.');
    }
  }
  // 宿主进程继承的环境变量最后合并，确保运行时显式注入的变量优先于 .env 文件。
  merge(inherited);
  const args = binaryPath ? [] : [...target.args];
  // skills 维护子命令无需校验服务监听端口和业务必填项，直接透传参数执行。
  if (skillArgs) {
    if (!binaryPath && backend === 'rust') args.push('--');
    args.push('skills', ...skillArgs);
    return {backend, check:false, env, cwd, command:binaryPath ?? target.command, args};
  }
  // 若发布包内嵌 ffprobe 且调用方未显式覆写 FFPROBE_PATH，则自动指向包内可执行文件。
  if (release?.ffprobe && !env.FFPROBE_PATH?.trim()) {
    const path = resolve(scriptDirectory, release.ffprobe);
    requireFile(path, 'The packaged ffprobe executable is missing or unreadable.');
    env.FFPROBE_PATH = path;
  }
  // Rust 后端通过此启动器运行时强制锁定为原生模式（而非 compat 反向代理模式）。
  if (backend === 'rust') env.RUST_BACKEND_MODE = 'native';
  // 必填项校验遵循 NUXT_<KEY> 优先、无前缀 <KEY> 回落的共享环境约定。
  const missing = required.filter(key => !(env[`NUXT_${key}`] ?? env[key])?.trim());
  if (missing.length) throw Error(`Missing native backend settings: ${missing.join(', ')}`);
  // 端口优先级：后端专属端口变量 > 通用 PORT > 默认端口；严格校验 1..65535 后归一化回写。
  const port = env[target.portKey] || env.PORT || String(target.port);
  if (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw Error(`Invalid ${target.portKey} or PORT.`);
  }
  env[target.portKey] = String(Number(port));

  if (backendCheck) {
    if (!binaryPath && backend === 'rust') args.push('--');
    args.push('--check-config');
  }
  return {backend, port:Number(port), check, env, cwd,
    command:binaryPath ?? target.command, args};
}

// 执行启动计划：--check 仅打印校验结果；常规模式直接拉起子进程并转发 SIGTERM 与退出码。
function run(plan) {
  if (plan.check) {
    console.info(`${plan.backend} native configuration checked for port ${plan.port}.`);
    return;
  }
  const child = spawn(plan.command,plan.args,{cwd:plan.cwd,env:plan.env,stdio:'inherit',shell:false});
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGTERM',terminate);
  child.once('close',(code, signal) => {
    process.off('SIGTERM',terminate);
    // 若子进程被信号终止，按 POSIX 惯例将 SIGINT 映射为 130、其他信号映射为 143。
    if (!process.exitCode) process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
  });
  child.once('error',() => {
    console.error('Could not start the backend. Check the toolchain or explicit binary.');
    process.exitCode = 1;
  });
}

// 仅在直接以 CLI 方式执行时触发启动编排。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run(prepareNativeLaunch(process.argv.slice(2))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
