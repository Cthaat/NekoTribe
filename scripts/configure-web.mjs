// Flutter Web 发布包端点配置与校验工具。
// 支持 `--check` 只读检查或原地更新打包目录内的 `assets/assets/config/app_config.json`，
// 通过符号链接越界防护、独占锁文件及“临时文件 + fsync + 原子重命名”确保并发与断电安全。

import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const usage = 'Usage: node configure-web.mjs WEB_DIR --check | WEB_DIR --api HTTP_BASE [--realtime WS_BASE] [--media HTTP_BASE] [--share-site HTTP_BASE]';
const http = ['http:', 'https:'];
const websocket = ['ws:', 'wss:'];

// 校验并规范化外部端点基址：拒绝空白、反斜杠、query/fragment、内嵌凭据、非允许协议及 0 端口。
function baseUrl(value, protocols, label) {
  let url;
  try { url = new URL(value); } catch { throw Error(`Invalid ${label} base URL.`); }
  if (typeof value !== 'string' || /[\s\\?#]/u.test(value) || !/^[a-z]+:\/\/[^/]+/i.test(value) ||
      /^\w+:\/\/[^/]*@/i.test(value) || url.username || url.password ||
      !protocols.includes(url.protocol) || !url.hostname || url.port === '0') {
    throw Error(`Invalid ${label} base URL.`);
  }
  return url.href.replace(/\/+$/, '');
}

// 校验目标资源是位于 `root` 边界内的普通文件，防止符号链接逃逸修改目录外文件。
async function regularAsset(root, ...segments) {
  const path = join(root, ...segments);
  const actual = await realpath(path);
  const within = relative(root, actual);
  if (!within || isAbsolute(within) || within === '..' || within.startsWith(`..${sep}`) ||
      !(await lstat(path)).isFile()) throw Error('Invalid Flutter Web asset.');
  return actual;
}

// 从配置对象推导实际生效的各服务地址；缺省的 realtime / media 自动基于 apiBaseUrl 派生。
function addresses(config) {
  const api = baseUrl(config.defaults.apiBaseUrl, http, 'API');
  const realtime = config.defaults.wsBaseUrl
    ? baseUrl(config.defaults.wsBaseUrl, websocket, 'realtime')
    : api.replace(/^http/, 'ws');
  const media = config.defaults.storageBaseUrl
    ? baseUrl(config.defaults.storageBaseUrl, http, 'media')
    : api;
  const shareSite = config.groupPostShareBaseUrl
    ? baseUrl(config.groupPostShareBaseUrl, http, 'share site')
    : null;
  return {api, realtime, media, shareSite};
}

// 读取并校验 Flutter Web 配置文件：限制最大 1 MiB，并确认存在合法的 `defaults` 与 `presets` 结构。
async function readConfig(path) {
  if ((await lstat(path)).size > 1024 * 1024) throw Error('Invalid Flutter Web configuration.');
  let config;
  try { config = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw Error('Invalid Flutter Web configuration.'); }
  if (!config?.defaults || typeof config.defaults !== 'object' || Array.isArray(config.defaults) ||
      !Array.isArray(config.presets)) throw Error('Invalid Flutter Web configuration.');
  return config;
}

// 校验并按需更新指定 Flutter Web 目录的端点配置；`settings` 为空时仅执行只读检查。
export async function configureWeb(directory, settings = null) {
  const root = await realpath(directory);
  // 确认目标目录包含 Flutter Web 入口文件及默认配置文件，避免误改非发布目录。
  await Promise.all([regularAsset(root, 'index.html'), regularAsset(root, 'flutter_bootstrap.js')]);
  const path = await regularAsset(root, 'assets', 'assets', 'config', 'app_config.json');
  if (!settings) return addresses(await readConfig(path));

  // 使用 `wx` 独占创建锁文件防止并发改写，并配合随机临时文件实现原子替换。
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, 'wx');
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const config = await readConfig(path);
    config.defaults.apiBaseUrl = baseUrl(settings.api, http, 'API');
    config.defaults.presetId = 'custom';
    // 未单独指定 realtime / media 时移除旧字段，让运行时自动跟随新的 apiBaseUrl 推导。
    if (settings.realtime) config.defaults.wsBaseUrl = baseUrl(settings.realtime, websocket, 'realtime');
    else delete config.defaults.wsBaseUrl;
    if (settings.media) config.defaults.storageBaseUrl = baseUrl(settings.media, http, 'media');
    else delete config.defaults.storageBaseUrl;
    if (settings.shareSite !== undefined) config.groupPostShareBaseUrl = baseUrl(settings.shareSite, http, 'share site');
    const result = addresses(config);
    // 保留原配置文件权限位，写入临时文件并强制刷盘后再原子 rename 覆盖。
    const mode = (await lstat(path)).mode & 0o777;
    const file = await open(temporary, 'wx', mode);
    try {
      await file.writeFile(`${JSON.stringify(config, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    return result;
  } finally {
    try { await rm(temporary, { force: true }); }
    finally {
      await lock.close();
      await rm(lockPath);
    }
  }
}

// 解析 CLI 参数，支持 `WEB_DIR --check` 或 `WEB_DIR --api ...` 组合并拒绝重复或非法标志。
function parseArgs(argv) {
  const [directory, ...rest] = argv;
  if (!directory || directory.startsWith('--')) throw Error(usage);
  if (rest.length === 1 && rest[0] === '--check') return {directory, settings: null};
  const flags = new Map([['--api', 'api'], ['--realtime', 'realtime'], ['--media', 'media'], ['--share-site', 'shareSite']]);
  const settings = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = flags.get(rest[i]);
    const value = rest[i + 1];
    if (!key || Object.hasOwn(settings, key) || !value || value.startsWith('--')) throw Error(usage);
    settings[key] = value;
  }
  if (!settings.api) throw Error(usage);
  return {directory, settings};
}

// 直接运行脚本时执行配置检查或更新，并将底层文件锁/权限错误转为可读提示。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const {directory, settings} = parseArgs(process.argv.slice(2));
    console.info(JSON.stringify(await configureWeb(directory, settings)));
  } catch (error) {
    console.error(error.code ? (error.code === 'EEXIST' ? 'Flutter Web configuration is being updated.' :
      'Could not access the Flutter Web assets.') : error.message);
    process.exitCode = 1;
  }
}
