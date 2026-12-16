// 本脚本是原生后端（Go / Rust）的统一启动编排器，同时支持源码工作树模式、显式 --binary 模式及原生发布包自动模式。
// 上游由根目录 start.cmd/start.sh 与发布包内 scripts/release/native/start.cmd/start.sh 调用，也导出 prepareNativeLaunch 供测试。
// 核心流程：自动识别运行形态 -> 解析参数与分层合并环境变量 -> 校验必填配置/端口或分派 skills/check 子模式 -> 拉起子进程并转发信号。
// 核心不变量：环境变量按“env 文件依次覆盖 -> 宿主继承环境变量最高优先级”合并（Windows 统一大写键名）；发布包须与当前 OS/架构匹配。
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

// 各原生后端的默认监听端口、端口环境变量名、源码清单文件与源码模式启动命令。
const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(scriptDirectory, '../..');
const usage = 'Usage: node start-native.mjs <go|rust> [--env-file PATH]... [--binary PATH] [--check|--check-config|skills ...], or omit the backend in a native worktree or release directory';
const backends = {
  go: {port:30006, portKey:'GO_BACKEND_PORT', manifest:'go.mod', command:'go', args:['run','./cmd/server']},
  rust: {port:30003, portKey:'RUST_BACKEND_PORT', manifest:'Cargo.toml', command:'cargo', args:['run','--locked']},
};
// 启动服务端进程必须存在的密钥与 Oracle 连接配置项（同时兼容 NUXT_ 前缀）。
const required = ['ACCESS_SECRET','REFRESH_SECRET','ORACLE_HOST','ORACLE_SERVICE_NAME','ORACLE_USER','ORACLE_PASSWORD'];

// 解析规范化后的 CLI 参数：<go|rust> + 多个 --env-file + 至多一个 --binary + 互斥的 --check / --check-config / skills 子命令。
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
    // 命中 skills 后将其余参数原样透传给后端的 Skill 维护子命令，不再按启动器选项解析。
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

// 断言路径为可读常规文件，缺失、目录或权限错误均统一抛给启动器顶层格式化输出。
function requireFile(path, message) {
  try {
    if (statSync(path).isFile()) return;
  } catch {
    // Treat missing or unreadable files alike in the launcher output.
  }
  throw Error(message);
}

// 读取并校验同目录 native-package.json 发布清单：限制体积 <= 8192 字节，校验版本/平台与当前宿主一致，并验证可执行与 ffprobe 命名契约。
function releaseMetadata() {
  const path = resolve(scriptDirectory, 'native-package.json');
  requireFile(path, 'Release manifest not found. Select a backend for source mode.');
  let manifest;
  try {
    if (statSync(path).size > 8192) throw Error();
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw Error('Invalid native release manifest.');
  }
  if (![1, 2, 3, 4].includes(manifest?.version) || !['go', 'rust'].includes(manifest.backend) ||
      !['windows', 'linux'].includes(manifest.os) || !['x64', 'arm64'].includes(manifest.arch)) {
    throw Error('Invalid native release manifest.');
  }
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

// 构造完整的原生后端启动计划（命令、参数、工作目录、合并后的环境变量及检查模式标记），不直接产生进程副作用。
export function prepareNativeLaunch(argv, inherited = process.env, root = workspace) {
  const project = resolve(scriptDirectory, '..');
  // 省略后端名（无参、直接传 skills 或 -- 选项）时进入自动推断模式：发布目录优先读清单，源码目录仅在恰好匹配单个后端时生效。
  const automatic = argv.length === 0 || argv[0] === 'skills' || argv[0].startsWith('--');
  const release = automatic && existsSync(resolve(scriptDirectory, 'native-package.json')) ? releaseMetadata() : null;
  const sourceBackends = automatic && !release && basename(scriptDirectory) === 'scripts'
    ? Object.keys(backends).filter(name => existsSync(resolve(project, backends[name].manifest)))
    : [];
  if (automatic && !release && sourceBackends.length !== 1) throw Error(usage);
  const localBackend = release?.backend ?? sourceBackends[0];
  const {backend, envFiles, binaryPath: explicitBinary, check, backendCheck, skillArgs} = options(automatic ? [localBackend, ...argv] : argv);
  // 约束不合法的模式组合：发布包自动模式禁止覆盖 --binary；离线配置检查与 skills 维护需源码模式或具备对应能力位的构建发布包。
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

  // 使用无原型对象分层合并环境变量；Windows 上环境变量名大小写不敏感，统一转大写避免同名不同写冲突。
  const env = Object.create(null);
  function merge(layer) {
    for (const [key,value] of Object.entries(layer)) {
      env[process.platform === 'win32' ? key.toUpperCase() : key] = value;
    }
  }
  // 自动模式且未显式传 --env-file 时尝试加载默认 .env.<backend>（文件不存在则静默跳过，显式指定文件缺失必须报错）。
  const paths = envFiles.length || !automatic ? envFiles : [resolve(release ? scriptDirectory : source, `.env.${backend}`)];
  for (const path of paths) {
    try {
      merge(parseEnv(readFileSync(path,'utf8')));
    } catch (error) {
      if (automatic && !envFiles.length && error.code === 'ENOENT') continue;
      throw Error(envFiles.length ? 'Could not read an explicit environment file.' : 'Could not read the local backend environment file.');
    }
  }
  // 宿主进程继承的环境变量最后合入，保证命令行/容器注入的变量始终覆盖 .env 文件默认值。
  merge(inherited);
  const args = binaryPath ? [] : [...target.args];
  if (skillArgs) {
    // skills 维护子命令不需要 HTTP 端口与完整服务密钥校验；Rust 源码模式通过 -- 将子命令参数传递给二进制而非 cargo。
    if (!binaryPath && backend === 'rust') args.push('--');
    args.push('skills', ...skillArgs);
    return {backend, check:false, env, cwd, command:binaryPath ?? target.command, args};
  }
  // 发布包内打包了 ffprobe 且用户未手动指定 FFPROBE_PATH 时，自动将其绝对路径注入环境。
  if (release?.ffprobe && !env.FFPROBE_PATH?.trim()) {
    const path = resolve(scriptDirectory, release.ffprobe);
    requireFile(path, 'The packaged ffprobe executable is missing or unreadable.');
    env.FFPROBE_PATH = path;
  }
  if (backend === 'rust') env.RUST_BACKEND_MODE = 'native';
  // 校验服务端运行必填配置项（优先兼容 NUXT_* 前缀）以及合法监听端口范围 [1, 65535]。
  const missing = required.filter(key => !(env[`NUXT_${key}`] ?? env[key])?.trim());
  if (missing.length) throw Error(`Missing native backend settings: ${missing.join(', ')}`);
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

// 执行启动计划：--check 仅打印校验结果；否则禁用 shell 拉起子进程，并建立 SIGTERM 转发与标准信号退出码映射。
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
    // 按 POSIX 约定将信号终止转换为 130（SIGINT）或 143（SIGTERM 等），保留已有非零退出码不被覆盖。
    if (!process.exitCode) process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
  });
  child.once('error',() => {
    console.error('Could not start the backend. Check the toolchain or explicit binary.');
    process.exitCode = 1;
  });
}

// 仅在直接以脚本运行（非单测导入）时执行参数解析与启动流程。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run(prepareNativeLaunch(process.argv.slice(2))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
