// 原生后端（Go / Rust）构建、离线发布打包与完整性校验脚本。
// 负责编译或接收已有可执行文件，解析 ELF/PE 二进制头确认目标平台与架构，汇编启动器、文档及可选 `ffprobe`，
// 并写入含 SHA-256 摘要的 `native-package.json`（当前版本 v4）；同时提供 `--verify` 复核发布包完整性。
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
const manifestName = 'native-package.json';
const commonFiles = ['env.example','start-native.mjs','package-native.mjs','runtime-addresses.md'];
const launchers = ['start.cmd','start.sh'];
const endpointCheck = 'check-deployment-endpoints.mjs';

/**
 * 定位指定原生后端源码目录。
 * 兼容在独立后端仓库内运行（上级目录直接含 `go.mod`/`Cargo.toml`）以及在多仓工作区下的 `../go`、`../rust` 布局。
 */
function backendDirectory(backend) {
  const project = resolve(scripts, '..');
  const manifest = backend === 'go' ? 'go.mod' : 'Cargo.toml';
  return existsSync(join(project, manifest)) ? project : join(workspace, backend);
}

/** 校验目标路径必须是普通文件（拒绝目录与符号链接），避免打包或校验阶段发生链接逃逸。 */
async function regularFile(path) {
  if (!(await lstat(path)).isFile()) throw Error('PACKAGE_FILE_INVALID');
  return path;
}

/** 流式计算指定普通文件的 SHA-256 十六进制摘要。 */
async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(await regularFile(path))) hash.update(chunk);
  return hash.digest('hex');
}

/** 从已打开文件描述符的指定偏移读取定长头部字节。 */
async function readHeader(file, length, offset) {
  const bytes = Buffer.alloc(length);
  const {bytesRead} = await file.read(bytes,0,length,offset);
  return bytes.subarray(0,bytesRead);
}

/**
 * 解析二进制文件头并识别受支持的目标平台与架构。
 * 仅接受 64 位小端 Linux ELF 可执行/PIE 文件（x64/arm64）或 Windows PE32+ 非 DLL 可执行文件（x64/arm64），
 * 用于防止将脚本、动态库或跨平台错配的可执行文件误打入发布包。
 */
export async function nativeTarget(path) {
  const file = await open(await regularFile(path),'r');
  try {
    const header = await readHeader(file,64,0);
    // ELF64 校验：魔数 `\x7fELF`、64 位 (`e_ident[4]=2`)、小端 (`e_ident[5]=1`)、System V/GNU ABI、ET_EXEC/ET_DYN、x86-64(62)/AArch64(183)。
    if (header.length === 64 && header.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46])) &&
        header[4] === 2 && header[5] === 1 && [0,3].includes(header[7]) && [2,3].includes(header.readUInt16LE(16))) {
      const machine = header.readUInt16LE(18);
      if (machine === 62 || machine === 183) return {os:'linux',arch:machine === 62 ? 'x64' : 'arm64'};
    }
    // Windows PE 校验：DOS `MZ` 魔数 -> `e_lfanew` 偏移处 `PE\0\0` -> Characteristics 要求可执行且非 DLL (`(flags & 0x2002) === 2`)。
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

const binaryName = (backend,os) => `nekotribe-${backend}${os === 'windows' ? '.exe' : ''}`;
const probeName = os => os === 'windows' ? 'ffprobe.exe' : 'ffprobe';

/**
 * 调用本地 `cargo` 或 `go` 工具链执行编译。
 * 当 `captureArtifact` 为 true 时监听 Cargo 的 JSON 标准输出，从中提取 `nekotribe-backend` 二进制产物的实际路径。
 */
async function runBuild(command, args, cwd, captureArtifact) {
  const child = spawn(command, args, {
    cwd, shell: false, stdio: ['ignore', captureArtifact ? 'pipe' : 'inherit', 'inherit'],
  });
  let executable;
  if (captureArtifact) {
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      // Cargo may report artifacts from dependencies. Select the requested binary target.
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

/**
 * 从源码构建指定的 Go 或 Rust 后端，并在完成后直接调用 `packageNative` 生成发布包。
 * 构建前会预先检查目标目录不存在，避免耗时编译结束后才因目录冲突失败。
 */
export async function buildNative(backend, output, probePath) {
  if (!['go','rust'].includes(backend)) throw Error(usage);
  const source = backendDirectory(backend);
  await regularFile(join(source, backend === 'go' ? 'go.mod' : 'Cargo.toml'));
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

  // Go 产物先输出到输出目录同级的临时目录，打包完成后无论成败均清理临时文件与目录。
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

/** 断言指定可执行文件的实际 ELF/PE 平台架构与清单声明完全一致。 */
async function requireTarget(path, os, arch) {
  const target = await nativeTarget(path);
  if (target.os !== os || target.arch !== arch) throw Error('PACKAGE_TARGET_MISMATCH');
}

/**
 * 将已编译的原生后端二进制打包到全新目录，生成 v4 版 `native-package.json` 清单。
 * 若中途发生任何错误，会尽力回滚删除已创建的全部文件与空目录，不留残缺发布包。
 */
export async function packageNative(backend, binary, output, probePath, {offlineConfigCheck = false, skillMaintenance = false} = {}) {
  if (!['go','rust'].includes(backend)) throw Error(usage);
  await nativeTarget(binary);
  await mkdir(output);
  const created = [];
  try {
    async function add(source,name) {
      const destination = join(output,name);
      created.push(destination);
      await copyFile(source,destination);
    }
    // 先复制到目标目录内的临时文件再检测平台并重命名，降低校验与落盘间的 TOCTOU 替换风险。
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
    // 优先取主仓库 `doc/runtime-addresses.md`，在独立后端仓库内则回退到 `contracts/runtime-addresses.md`。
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
      // 可选随包捆绑的 `ffprobe` 必须与主后端二进制的 OS 与架构严格匹配。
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
    await writeFile(path,`${JSON.stringify(manifest,null,2)}\n`,{flag:'wx'});
    return manifest;
  } catch (error) {
    // 失败时清理本次创建的所有文件并移除空目标目录。
    await Promise.allSettled(created.map(path => rm(path,{force:true})));
    await rmdir(output).catch(() => {});
    throw error;
  }
}

/**
 * 校验原生后端发布包的 `native-package.json` 结构、文件列表、SHA-256 摘要以及二进制平台架构。
 * 向下兼容 v1~v4 清单版本，并限制清单体积不超过 8 KiB 以防恶意大文件输入。
 */
export async function verifyNative(output) {
  const path = await regularFile(join(output,manifestName));
  if ((await lstat(path)).size > 8192) throw Error('INVALID_PACKAGE_MANIFEST');
  const manifest = JSON.parse(await readFile(path,'utf8'));
  if (![1,2,3,4].includes(manifest?.version) || !['go','rust'].includes(manifest.backend) ||
      !['windows','linux'].includes(manifest.os) || !['x64','arm64'].includes(manifest.arch) ||
      manifest.executable !== binaryName(manifest.backend,manifest.os) ||
      (manifest.offlineConfigCheck !== undefined && manifest.offlineConfigCheck !== true) ||
      (manifest.skillMaintenance !== undefined && manifest.skillMaintenance !== true)) throw Error('INVALID_PACKAGE_MANIFEST');
  // 按清单版本号拼装预期文件集合（v2 强制含 ffprobe，v3 起含启动脚本且 ffprobe 可选，v4 起含端点检测脚本）。
  const expected = [manifest.executable,...commonFiles];
  if (manifest.version >= 3) expected.push(...launchers);
  if (manifest.version >= 4) expected.push(endpointCheck);
  if (manifest.version === 2 || (manifest.version >= 3 && manifest.ffprobe !== undefined)) {
    if (manifest.ffprobe !== probeName(manifest.os)) throw Error('INVALID_PACKAGE_MANIFEST');
    expected.push(manifest.ffprobe);
  } else if (manifest.ffprobe !== undefined) throw Error('INVALID_PACKAGE_MANIFEST');
  if (Object.keys(manifest.files ?? {}).length !== expected.length) throw Error('INVALID_PACKAGE_MANIFEST');
  for (const name of expected) {
    if (manifest.files[name] !== await digest(join(output,name))) throw Error('PACKAGE_HASH_MISMATCH');
  }
  await requireTarget(join(output,manifest.executable),manifest.os,manifest.arch);
  if (manifest.ffprobe) await requireTarget(join(output,manifest.ffprobe),manifest.os,manifest.arch);
  return manifest;
}

// 仅在直接以 CLI 运行时分派 `--verify` / `--build` / `--binary` 模式。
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
