// Nuxt 生产发布包构建、完整性校验（`--verify`）与运行前依赖链接还原（`--prepare`）工具。
// 使用清洁隔离环境变量执行 `nuxt build` 与公开规则维护构建，输出带全量 SHA-256 摘要和符号链接清单的 `nuxt-package.json`（当前 v8），
// 并严格约束 `.output/server/node_modules/` 内的符号链接边界以防止打包与解包阶段的路径穿越。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestName = 'nuxt-package.json';
const usage = 'Usage: node package-nuxt.mjs --out NEW_DIR | --verify DIR | --prepare DIR';
const dependencies = '.output/server/node_modules/';
const supportFiles = ['.env.example','doc/runtime-addresses.md','scripts/run-nuxt.mjs',
  'scripts/runtime-env.mjs','scripts/package-nuxt.mjs'];
const launchers = ['start.cmd','start.sh'];
const migrationFiles = ['scripts/migrate-db.mjs','server/database/schema.mjs','server/database/schema-definition.mjs'];
const authorityLoader = 'server/database/b23-authority.mjs';
const endpointCheck = 'scripts/check-deployment-endpoints.mjs';
const schemaBaseline = 'data/nekotribe-schema-only.sql';
const schemaInitializer = 'scripts/init-db.mjs';
const maintenanceFiles = ['scripts/build-ai-public-terms.mjs','scripts/lib/ai-public-terms-build.mjs',
  'scripts/ai-public-terms-maintenance.mjs','scripts/ai-skill-config-maintenance.mjs',
  'specifications/requirements/ai-public-terms-catalog.json'];
const maintenanceBundle = '.output/server/ai-terms-maintenance.cjs';
const packageVersion = 8;

/** 按清单版本号返回随 Nuxt `.output/` 一同纳入发布包与哈希校验的支持文件列表（兼容 v1~v8）。 */
function filesForVersion(version) {
  return [
    ...supportFiles,
    ...(version >= 2 ? launchers : []),
    ...(version >= 3 ? migrationFiles : []),
    ...(version >= 4 ? [endpointCheck] : []),
    ...(version >= 5 ? [schemaBaseline] : []),
    ...(version >= 6 ? [schemaInitializer] : []),
    ...(version >= 7 ? maintenanceFiles : []),
    ...(version >= 8 ? [authorityLoader] : []),
  ];
}

/**
 * 递归清点 `.output/` 下的全部目录、普通文件与符号链接。
 * 符号链接会被归一化为相对于包根目录的 POSIX 路径；遇到 FIFO/Socket 等非常规文件类型立即中止。
 */
async function inventory(directory, prefix = '.output/', items = {dirs:new Set(),files:[],links:{}}) {
  if (!(await lstat(join(directory,prefix))).isDirectory()) throw Error('UNSUPPORTED_BUILD_FILE');
  items.dirs.add(prefix.slice(0,-1));
  for (const item of await readdir(join(directory,prefix),{withFileTypes:true})) {
    const name = `${prefix}${item.name}`;
    if (item.isDirectory()) await inventory(directory,`${name}/`,items);
    else if (item.isFile()) items.files.push(name);
    else if (item.isSymbolicLink()) {
      const target = await readlink(join(directory,name));
      items.links[name] = relative(directory,resolve(directory,posix.dirname(name),target)).split(sep).join('/');
    }
    else throw Error('UNSUPPORTED_BUILD_FILE');
  }
  return items;
}

/**
 * 校验清单与磁盘上的符号链接映射：
 * 1. 链接自身及指向目标必须全部位于 `.output/server/node_modules/` 内且不含 `..` / 盘符等越界路径；
 * 2. 目标必须是已存在的包内目录，且磁盘上实际存在的每个符号链接必须与清单记录完全一致。
 */
function validateLinks(links, items) {
  if (!links || typeof links !== 'object' || Array.isArray(links)) throw Error('INVALID_NUXT_PACKAGE');
  for (const [name,target] of Object.entries(links)) {
    if (!name.startsWith(dependencies) || /[\\:]/.test(name) ||
        name.split('/').some(part => !part || part === '.' || part === '..') ||
        !items.dirs.has(posix.dirname(name)) || items.dirs.has(name) || items.files.includes(name) ||
        typeof target !== 'string' || !target.startsWith(dependencies) || !items.dirs.has(target)) {
      throw Error('UNSUPPORTED_BUILD_LINK');
    }
  }
  for (const [name,target] of Object.entries(items.links)) {
    if (links[name] !== target) throw Error('PACKAGE_LINK_MISMATCH');
  }
}

/** 流式计算单个普通文件的 SHA-256 摘要，拒绝符号链接或目录。 */
async function fileHash(path) {
  if (!(await lstat(path)).isFile()) throw Error('PACKAGE_FILE_INVALID');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** 校验关键入口产物存在，并计算支持文件与 `.output/` 全量文件的 SHA-256 哈希表。 */
async function hashes(directory, outputFiles, version) {
  if (!outputFiles.includes('.output/server/index.mjs')) throw Error('BUILD_ENTRY_MISSING');
  if (version >= 7 && !outputFiles.includes(maintenanceBundle)) throw Error('MAINTENANCE_BUNDLE_MISSING');
  const files = {};
  for (const path of [...filesForVersion(version),...outputFiles.sort()]) files[path] = await fileHash(join(directory,path));
  return files;
}

/**
 * 构造构建期最小环境变量白名单。
 * 过滤掉宿主机中的私有业务 `.env` 密钥与运行时凭据，仅保留系统基础变量及可选的 sourcemap 开关，强制生产模式并关闭遥测。
 */
export function buildEnvironment(inherited) {
  const keep = new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','OS','TMP','TEMP','TMPDIR',
    'HOME','USERPROFILE','LOCALAPPDATA','APPDATA','LANG','LC_ALL']);
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) => keep.has(key.toUpperCase())));
  if (inherited.NUXT_DISABLE_SOURCEMAP === '1') env.NUXT_DISABLE_SOURCEMAP = '1';
  return {...env,NODE_ENV:'production',NUXT_TELEMETRY_DISABLED:'1'};
}

/** 校验并解析 Nuxt 构建进程的 Node.js 旧生代堆内存上限（允许范围 2048~32768 MiB，默认 4096）。 */
export function buildHeapMiB(value = '4096') {
  if (!/^\d{4,5}$/.test(value) || Number(value) < 2048 || Number(value) > 32768) {
    throw Error('INVALID_NUXT_BUILD_HEAP');
  }
  return Number(value);
}

/**
 * 将已构建好的 `.output/` 及支持脚本复制到发布目录，并生成 v8 `nuxt-package.json`。
 * 符号链接仅记录在 `manifest.links` 中而不在此阶段直接复制，由目标机 `--prepare` 按平台重建（如 Windows junction）。
 */
export async function copyNuxtOutput(project, output) {
  const items = await inventory(project);
  validateLinks(items.links,items);
  for (const name of items.dirs) await mkdir(join(output,name));
  for (const name of items.files) await copyFile(join(project,name),join(output,name));
  for (const name of filesForVersion(packageVersion)) {
    const source = launchers.includes(name) ? join(project,'scripts','release','nuxt',name) : join(project,name);
    const target = join(output,name);
    await mkdir(dirname(target),{recursive:true});
    await copyFile(source,target);
  }
  const manifest = {version:packageVersion,platform:process.platform,arch:process.arch,
    files:await hashes(output,items.files,packageVersion),links:items.links};
  await writeFile(join(output,manifestName),`${JSON.stringify(manifest,null,2)}\n`,{flag:'wx'});
  return manifest;
}

/**
 * 校验发布包清单、符号链接边界及全部文件的 SHA-256 完整性。
 * 当 `prepare` 为 true 时，额外校验当前运行平台/架构与发布包一致，并在缺失处按平台补建目录符号链接或 Windows Junction。
 */
export async function verifyNuxt(output, prepare = false) {
  const path = join(output,manifestName);
  const info = await lstat(path);
  // 限制清单文件最大 16 MiB，避免解析异常大文件耗尽内存。
  if (!info.isFile() || info.size > 16*1024*1024) throw Error('INVALID_NUXT_PACKAGE');
  const manifest = JSON.parse(await readFile(path,'utf8'));
  if (!Number.isInteger(manifest?.version) || manifest.version < 1 || manifest.version > packageVersion ||
      typeof manifest.platform !== 'string' || typeof manifest.arch !== 'string') {
    throw Error('INVALID_NUXT_PACKAGE');
  }
  const items = await inventory(output);
  validateLinks(manifest.links,items);
  const expected = await hashes(output,items.files,manifest.version);
  if (Object.keys(manifest.files ?? {}).length !== Object.keys(expected).length ||
      Object.keys(expected).some(name => expected[name] !== manifest.files[name])) throw Error('PACKAGE_HASH_MISMATCH');
  if (prepare) {
    if (manifest.platform !== process.platform || manifest.arch !== process.arch) throw Error('PACKAGE_PLATFORM_MISMATCH');
    for (const [name,target] of Object.entries(manifest.links)) {
      if (Object.hasOwn(items.links,name)) continue;
      const path = join(output,name);
      const targetPath = join(output,target);
      // Windows 使用目录联接点（junction，免管理员权限），类 Unix 使用相对路径目录符号链接以保持可搬迁性。
      await symlink(process.platform === 'win32' ? targetPath : relative(dirname(path),targetPath),path,
        process.platform === 'win32' ? 'junction' : 'dir');
    }
  }
  return manifest;
}

/**
 * 端到端执行 Nuxt 生产构建、公开规则维护产物构建与发布目录打包。
 * 构建使用 `.env.example` 作为占位环境文件，避免把开发环境 `.env` 打包进前端或服务端产物。
 */
async function packageNuxt(output) {
  const heap = buildHeapMiB(process.env.NEKO_NUXT_BUILD_HEAP_MB);
  // Reserve the destination so a failed run cannot overwrite an earlier release.
  await mkdir(output);
  const build = spawnSync(process.execPath,[`--max-old-space-size=${heap}`,
    'node_modules/nuxt/bin/nuxt.mjs','build','--dotenv','.env.example'],{
    cwd:root,env:buildEnvironment(process.env),stdio:'inherit',shell:false,
  });
  if (build.error || build.status !== 0) throw Error('NUXT_BUILD_FAILED');
  const bundle = spawnSync(process.execPath,['scripts/build-ai-public-terms.mjs'],{
    cwd:root,env:buildEnvironment(process.env),stdio:'inherit',shell:false,
  });
  if (bundle.error || bundle.status !== 0) throw Error('MAINTENANCE_BUILD_FAILED');
  return copyNuxtOutput(root,output);
}

// 仅在作为独立 CLI 执行时解析 `--out` / `--verify` / `--prepare` 参数并运行。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode,path,...extra] = process.argv.slice(2);
  try {
    if (!path || extra.length || !['--out','--verify','--prepare'].includes(mode)) throw Error(usage);
    const manifest = await (mode === '--out' ? packageNuxt(resolve(path)) : verifyNuxt(resolve(path),mode === '--prepare'));
    console.info(`Nuxt ${manifest.platform}-${manifest.arch} ${mode === '--out' ? 'packaged' : mode === '--prepare' ? 'prepared' : 'verified'}.`);
  } catch (error) {
    console.error(error.code === 'EEXIST' ? 'Output directory already exists.' :
      error.message === usage || /^[A-Z_]+$/.test(error.message) ? error.message : 'Nuxt package operation failed.');
    process.exitCode = 1;
  }
}
