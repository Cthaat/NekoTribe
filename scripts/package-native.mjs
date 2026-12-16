// Go / Rust 原生后端构建、发布包封装与完整性校验工具。
// 支持从源码编译打包（--build）、封装已有可执行文件（--binary）以及校验发布包清单与哈希（--verify）；
// 生成的发布目录包含 native-package.json 清单、启动脚本、自检脚本与可选的同平台 ffprobe。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const scripts = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(scripts,'../..');
const usage = 'Usage: node package-native.mjs <go|rust> --build|--binary PATH --out NEW_DIR [--ffprobe PATH] | --verify DIR';
// 清单文件名及各版本发布包约定包含的随行脚本与说明文件。
const manifestName = 'native-package.json';
const commonFiles = ['env.example','start-native.mjs','package-native.mjs','runtime-addresses.md'];
const launchers = ['start.cmd','start.sh'];
const endpointCheck = 'check-deployment-endpoints.mjs';

// 解析目标后端源码目录：兼容独立后端 worktree 布局与多后端 monorepo 布局。
function backendDirectory(backend) {
  const project = resolve(scripts, '..');
  const manifest = backend === 'go' ? 'go.mod' : 'Cargo.toml';
  return existsSync(join(project, manifest)) ? project : join(workspace, backend);
}

// 断言路径指向普通文件（经 lstat 拒绝目录与符号链接），避免打包或校验阶段被符号链接绕过。
async function regularFile(path) {
  if (!(await lstat(path)).isFile()) throw Error('PACKAGE_FILE_INVALID');
  return path;
}

// 流式计算普通文件的 SHA-256 十六进制摘要，用于生成和校验清单哈希表。
async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(await regularFile(path))) hash.update(chunk);
  return hash.digest('hex');
}

// 从已打开文件句柄的指定偏移量读取定长头部字节。
async function readHeader(file, length, offset) {
  const bytes = Buffer.alloc(length);
  const {bytesRead} = await file.read(bytes,0,length,offset);
  return bytes.subarray(0,bytesRead);
}

// 解析可执行文件二进制头以识别目标操作系统与 CPU 架构（支持 Linux ELF64 与 Windows PE 的 x64/arm64）。
export async function nativeTarget(path) {
  const file = await open(await regularFile(path),'r');
  try {
    const header = await readHeader(file,64,0);
    // 校验 Linux ELF64 小端可执行文件或 PIE（ET_EXEC=2 / ET_DYN=3），仅接受 x86_64(62) 与 AArch64(183)。
    if (header.length === 64 && header.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46])) &&
        header[4] === 2 && header[5] === 1 && [0,3].includes(header[7]) && [2,3].includes(header.readUInt16LE(16))) {
      const machine = header.readUInt16LE(18);
      if (machine === 62 || machine === 183) return {os:'linux',arch:machine === 62 ? 'x64' : 'arm64'};
    }
    // 校验 Windows PE 可执行映像：定位 DOS 头中 e_lfanew 指向的 PE 签名，排除 DLL（0x2000）且要求可执行位（0x0002）。
    if (header.length === 64 && header.toString('ascii',0,2) === 'MZ') {
      const pe = await readHeader(file,24,header.readUInt32LE(60));
      if (pe.length === 24 && pe.readUInt32LE(0) === 0x4550 && (pe.readUInt16LE(22) & 0x2002) === 2) {
        const machine = pe.readUInt16LE(4);
        if (machine === 0x8664 || machine === 0xaa64) return {os:'windows',arch:machine === 0x8664 ? 'x64' : 'arm64'};
      }
    }
    throw Error('UNSUPPORTED_NATIVE_EXECUTABLE');
  } finally {
    await file.close();
  }
}

// 根据后端类型与目标系统生成标准化的发布包可执行文件名。
const binaryName = (backend,os) => `nekotribe-${backend}${os === 'windows' ? '.exe' : ''}`;
const probeName = os => os === 'windows' ? 'ffprobe.exe' : 'ffprobe';

// 执行原生编译命令（禁用 shell）；当 captureArtifact 为 true 时解析 Cargo JSON 输出提取最终二进制路径。
async function runBuild(command, args, cwd, captureArtifact) {
  const child = spawn(command, args, {
    cwd, shell: false, stdio: ['ignore', captureArtifact ? 'pipe' : 'inherit', 'inherit'],
  });
  let executable;
  if (captureArtifact) {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      // Cargo may report artifacts from dependencies. Select the requested binary target.
      // 逐行解析 Cargo JSON 构建事件，仅记录目标名与类型匹配的主后端二进制路径。
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.reason === 'compiler-artifact' && message.target?.name === 'nekotribe-backend' &&
          message.target.kind?.includes('bin') && typeof message.executable === 'string') {
        executable = message.executable;
      }
    });
  }
  await new Promise((resolveBuild, reject) => {
    child.once('error', error => reject(Error(error.code === 'ENOENT' ? 'NATIVE_TOOLCHAIN_NOT_FOUND' : 'NATIVE_BUILD_FAILED')));
    child.once('close', code => code === 0 ? resolveBuild() : reject(Error('NATIVE_BUILD_FAILED')));
  });
  return executable;
}

// 从源码编译指定后端（Rust Release 或 Go 静态修剪路径）并封装为具备离线配置检查与 Skill 维护能力的发布包。
export async function buildNative(backend, output, probePath) {
  if (!['go','rust'].includes(backend)) throw Error(usage);
  const source = backendDirectory(backend);
  await regularFile(join(source, backend === 'go' ? 'go.mod' : 'Cargo.toml'));
  // 提前拒绝已存在的输出路径，避免耗费长时间编译后才在打包阶段失败。
  const existing = await lstat(output).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing) throw Error('OUTPUT_DIRECTORY_EXISTS');
  if (backend === 'rust') {
    const executable = await runBuild('cargo', ['build', '--locked', '--release', '--bin', 'nekotribe-backend',
      '--message-format=json-render-diagnostics'], source, true);
    if (!executable) throw Error('RUST_ARTIFACT_NOT_FOUND');
    return packageNative(backend, resolve(source, executable), output, probePath, {offlineConfigCheck:true, skillMaintenance:true});
  }

  // Go 编译产物先写入临时暂存目录，打包完成后无论成败均清理暂存文件。
  const staging = await mkdtemp(join(dirname(output), '.native-build-'));
  const executable = join(staging, 'backend');
  try {
    await runBuild('go', ['build', '-mod=readonly', '-trimpath', '-o', executable, './cmd/server'], source, false);
    return await packageNative(backend, executable, output, probePath, {offlineConfigCheck:true, skillMaintenance:true});
  } finally {
    await rm(executable, {force:true});
    await rmdir(staging);
  }
}

// 断言指定可执行文件与期望的操作系统及架构完全一致。
async function requireTarget(path, os, arch) {
  const target = await nativeTarget(path);
  if (target.os !== os || target.arch !== arch) throw Error('PACKAGE_TARGET_MISMATCH');
}

// 将已编译二进制及配套运行脚本封装为 v4 版本发布目录，并生成全量文件 SHA-256 清单；失败时自动回滚清理。
export async function packageNative(backend, binary, output, probePath, {offlineConfigCheck = false, skillMaintenance = false} = {}) {
  if (!['go','rust'].includes(backend)) throw Error(usage);
  await nativeTarget(binary);
  await mkdir(output);
  const created = [];
  try {
    // 拷贝文件到输出目录并登记到 created 列表，确保异常时能准确回滚清理。
    async function add(source,name) {
      const destination = join(output,name);
      created.push(destination);
      await copyFile(source,destination);
    }
    // 先将二进制复制到目录内临时名再二次解析头部并重命名，避免校验与复制之间的 TOCTOU 竞争。
    const staged = 'backend.tmp';
    const stagedPath = join(output,staged);
    await add(binary,staged);
    const {os,arch} = await nativeTarget(stagedPath);
    const executable = binaryName(backend,os);
    const destination = join(output,executable);
    await rename(stagedPath,destination);
    created.push(destination);
    if (os === 'linux') await chmod(join(output,executable),0o755);
    const source = backendDirectory(backend);
    await add(join(source,'env.example'),'env.example');
    await add(join(scripts,'start-native.mjs'),'start-native.mjs');
    await add(fileURLToPath(import.meta.url),'package-native.mjs');
    // 运行地址契约文档优先取仓库 doc/ 目录，缺失时回落到后端 contracts/ 目录。
    const documentedAddresses = join(scripts,'../doc/runtime-addresses.md');
    const addresses = existsSync(documentedAddresses)
      ? documentedAddresses
      : join(source,'contracts/runtime-addresses.md');
    await add(addresses,'runtime-addresses.md');
    for (const name of launchers) await add(join(scripts,'release','native',name),name);
    await add(join(scripts,endpointCheck),endpointCheck);
    const expected = [executable,...commonFiles,...launchers,endpointCheck];
    const manifest = {version:4,backend,os,arch,executable,files:{}};
    if (offlineConfigCheck) manifest.offlineConfigCheck = true;
    if (skillMaintenance) manifest.skillMaintenance = true;
    if (probePath) {
      // 可选内嵌 ffprobe：必须与主二进制具备相同的目标平台与 CPU 架构。
      await regularFile(probePath);
      const name = probeName(os);
      await add(probePath,name);
      const probe = join(output,name);
      await requireTarget(probe,os,arch);
      if (os === 'linux') await chmod(probe,0o755);
      manifest.ffprobe = name;
      expected.push(name);
    }
    for (const name of expected) manifest.files[name] = await digest(join(output,name));
    const path = join(output,manifestName);
    created.push(path);
    // 使用 wx 标志独占创建清单文件，防止意外覆盖。
    await writeFile(path,`${JSON.stringify(manifest,null,2)}\n`,{flag:'wx'});
    return manifest;
  } catch (error) {
    // 任意步骤失败时尽力删除已复制文件与新建的输出目录，不留残缺发布包。
    await Promise.allSettled(created.map(path => rm(path,{force:true})));
    await rmdir(output).catch(() => {});
    throw error;
  }
}

// 校验发布包目录完整性：兼容 v1~v4 清单结构、逐项核对 SHA-256 哈希并验证二进制平台架构。
export async function verifyNative(output) {
  const path = await regularFile(join(output,manifestName));
  if ((await lstat(path)).size > 8192) throw Error('INVALID_PACKAGE_MANIFEST');
  const manifest = JSON.parse(await readFile(path,'utf8'));
  if (![1,2,3,4].includes(manifest?.version) || !['go','rust'].includes(manifest.backend) ||
      !['windows','linux'].includes(manifest.os) || !['x64','arm64'].includes(manifest.arch) ||
      manifest.executable !== binaryName(manifest.backend,manifest.os) ||
      (manifest.offlineConfigCheck !== undefined && manifest.offlineConfigCheck !== true) ||
      (manifest.skillMaintenance !== undefined && manifest.skillMaintenance !== true)) throw Error('INVALID_PACKAGE_MANIFEST');
  // 根据清单版本号拼装预期文件集合（v3 引入启动脚本，v4 引入端点巡检脚本，v2/v3+ 可包含 ffprobe）。
  const expected = [manifest.executable,...commonFiles];
  if (manifest.version >= 3) expected.push(...launchers);
  if (manifest.version >= 4) expected.push(endpointCheck);
  if (manifest.version === 2 || (manifest.version >= 3 && manifest.ffprobe !== undefined)) {
    if (manifest.ffprobe !== probeName(manifest.os)) throw Error('INVALID_PACKAGE_MANIFEST');
    expected.push(manifest.ffprobe);
  } else if (manifest.ffprobe !== undefined) throw Error('INVALID_PACKAGE_MANIFEST');
  // 严格校验文件数量匹配，拒绝夹带未声明条目或缺失必需条目。
  if (Object.keys(manifest.files ?? {}).length !== expected.length) throw Error('INVALID_PACKAGE_MANIFEST');
  for (const name of expected) {
    if (manifest.files[name] !== await digest(join(output,name))) throw Error('PACKAGE_HASH_MISMATCH');
  }
  await requireTarget(join(output,manifest.executable),manifest.os,manifest.arch);
  if (manifest.ffprobe) await requireTarget(join(output,manifest.ffprobe),manifest.os,manifest.arch);
  return manifest;
}

// CLI 入口：分派 --verify、--build 或 --binary 打包命令，并收敛异常为规范化错误码输出。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, option, ...args] = process.argv.slice(2);
    const build = option === '--build';
    const [binary, outFlag, output, ...extra] = build ? [undefined, ...args] : args;
    const hasProbe = extra.length === 2 && extra[0] === '--ffprobe' && extra[1] && !extra[1].startsWith('--');
    const probe = hasProbe ? resolve(extra[1]) : undefined;
    const result = mode === '--verify' && option && args.length === 0 ? await verifyNative(resolve(option)) :
      (build || (option === '--binary' && binary)) && outFlag === '--out' && output && (extra.length === 0 || hasProbe) ?
        (build ? await buildNative(mode, resolve(output), probe) :
          await packageNative(mode, resolve(binary), resolve(output), probe)) : null;
    if (!result) throw Error(usage);
    console.info(`${result.backend} ${result.os}-${result.arch} ${mode === '--verify' ? 'verified' : 'packaged'}.`);
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'Output directory already exists.' :
      error.message === usage || /^[A-Z_]+$/.test(error.message) ? error.message : 'Native package operation failed.');
    process.exitCode = 1;
  }
}
