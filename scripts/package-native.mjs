// 本脚本负责原生后端（Go / Rust）发布包的源码构建（--build）、既有二进制打包（--binary）及清单完整性校验（--verify）。
// 产物目录包含后端可执行文件、配置模板、start-native.mjs、本脚本自身、运行地址文档、平台启动器、端点自检脚本、可选 ffprobe 与 native-package.json 清单。
// 上游由发布流水线调用打包，同时由发布包内的 start.cmd / start.sh 在启动前调用 --verify . 做防篡改校验。
// 核心不变量：直接解析二进制 ELF/PE 头判定真实目标平台（linux/windows 的 x64/arm64），打包失败回滚全部产物，校验阶段严格比对文件清单与 SHA-256 摘要。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// 发布包基础路径与各版本固定包含的文件清单常量。
const scripts = dirname(fileURLToPath(import.meta.url));
const workspace = resolve(scripts,'../..');
const usage = 'Usage: node package-native.mjs <go|rust> --build|--binary PATH --out NEW_DIR [--ffprobe PATH] | --verify DIR';
const manifestName = 'native-package.json';
const commonFiles = ['env.example','start-native.mjs','package-native.mjs','runtime-addresses.md'];
const launchers = ['start.cmd','start.sh'];
const endpointCheck = 'check-deployment-endpoints.mjs';

// 定位目标后端源码目录：优先识别当前单后端工作树，否则回退到上层多仓库工作区中的 go/rust 子目录。
function backendDirectory(backend) {
  const project = resolve(scripts, '..');
  const manifest = backend === 'go' ? 'go.mod' : 'Cargo.toml';
  return existsSync(join(project, manifest)) ? project : join(workspace, backend);
}

// 断言路径为普通文件（使用 lstat 拒绝符号链接与目录），防止打包或校验误读非常规文件。
async function regularFile(path) {
  if (!(await lstat(path)).isFile()) throw Error('PACKAGE_FILE_INVALID');
  return path;
}

// 流式计算普通文件的十六进制 SHA-256 摘要，用于清单生成与启动前完整性比对。
async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(await regularFile(path))) hash.update(chunk);
  return hash.digest('hex');
}

// 从已打开文件句柄的指定字节偏移读取定长头部切片。
async function readHeader(file, length, offset) {
  const bytes = Buffer.alloc(length);
  const {bytesRead} = await file.read(bytes,0,length,offset);
  return bytes.subarray(0,bytesRead);
}

// 通过解析二进制头部魔数与机器码识别可执行文件的真实目标 OS 与 CPU 架构（仅支持 linux/windows 的 x64/arm64）。
export async function nativeTarget(path) {
  const file = await open(await regularFile(path),'r');
  try {
    const header = await readHeader(file,64,0);
    // 校验 64 位小端 Linux ELF 可执行/PIE 文件头（EI_CLASS=2, EI_DATA=1, OSABI=0/3, e_type=ET_EXEC/ET_DYN, e_machine=62/183）。
    if (header.length === 64 && header.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46])) &&
        header[4] === 2 && header[5] === 1 && [0,3].includes(header[7]) && [2,3].includes(header.readUInt16LE(16))) {
      const machine = header.readUInt16LE(18);
      if (machine === 62 || machine === 183) return {os:'linux',arch:machine === 62 ? 'x64' : 'arm64'};
    }
    // 校验 Windows PE 可执行文件头：DOS MZ 魔数 -> e_lfanew 指向 PE\0\0 -> Characteristics 为可执行且非 DLL -> Machine 为 AMD64/ARM64。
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

// 按后端与目标 OS 生成发布包内约定的后端二进制与 ffprobe 文件名。
const binaryName = (backend,os) => `nekotribe-${backend}${os === 'windows' ? '.exe' : ''}`;
const probeName = os => os === 'windows' ? 'ffprobe.exe' : 'ffprobe';

// 禁用 shell 启动底层编译命令；当 captureArtifact 为 true（Rust 构建）时从 Cargo JSON 输出中提取目标二进制路径。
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

// 从源码构建指定原生后端并打成新发布包：先确保输出目录尚不存在，构建后启用 offlineConfigCheck 与 skillMaintenance 能力标记。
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

  // Go 编译产物先写入输出目录同级临时目录，打包完成后在 finally 中无条件清理临时文件与目录。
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

// 校验指定可执行文件的二进制头平台与预期 os/arch 完全一致（用于验证可选 ffprobe 及清单复核）。
async function requireTarget(path, os, arch) {
  const target = await nativeTarget(path);
  if (target.os !== os || target.arch !== arch) throw Error('PACKAGE_TARGET_MISMATCH');
}

// 将已编译好的后端二进制及相关运行/校验文件组装为 v4 原生发布包并写入 native-package.json。
// 任意步骤失败时自动清理全部已创建文件和空输出目录，避免残留半成品发布包。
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
    // 先将二进制复制到发布目录内的临时文件再复查头部并重命名，消除源路径在校验与复制间被替换的 TOCTOU 风险。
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
    // 兼容主仓 doc/runtime-addresses.md 与独立后端工作树 contracts/runtime-addresses.md 两种文档位置。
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
      // 可选打包 ffprobe 时强制其二进制平台与后端二进制一致，并在 Linux 下补齐可执行权限。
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
    // 失败回滚：尽力删除已复制的所有文件及输出空目录后原样抛出异常。
    await Promise.allSettled(created.map(path => rm(path,{force:true})));
    await rmdir(output).catch(() => {});
    throw error;
  }
}

// 校验发布包目录的清单结构（兼容 v1–v4）、精确文件集合、全量 SHA-256 哈希以及后端/ffprobe 的二进制目标平台。
export async function verifyNative(output) {
  const path = await regularFile(join(output,manifestName));
  if ((await lstat(path)).size > 8192) throw Error('INVALID_PACKAGE_MANIFEST');
  const manifest = JSON.parse(await readFile(path,'utf8'));
  if (![1,2,3,4].includes(manifest?.version) || !['go','rust'].includes(manifest.backend) ||
      !['windows','linux'].includes(manifest.os) || !['x64','arm64'].includes(manifest.arch) ||
      manifest.executable !== binaryName(manifest.backend,manifest.os) ||
      (manifest.offlineConfigCheck !== undefined && manifest.offlineConfigCheck !== true) ||
      (manifest.skillMaintenance !== undefined && manifest.skillMaintenance !== true)) throw Error('INVALID_PACKAGE_MANIFEST');
  // 按清单版本推导预期文件集合：v3 起包含平台启动器，v4 起包含端点自检脚本，v2 必含 ffprobe、v3+ 按需含 ffprobe。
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

// CLI 入口：根据首参分派 --verify、--build 或 --binary 模式，并屏蔽非约定内部异常细节以免暴露路径等敏感信息。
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
