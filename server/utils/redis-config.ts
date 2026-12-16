// Redis 连接选项解析与严格安全校验模块：
// 统一按 `NUXT_REDIS_*` > `REDIS_*` > `runtimeConfig` 优先级读取配置，
// 支持 `redis://` 与 `rediss://`（强制 TLS 1.2+ 与 SNI）连接串、IPv6 去括号及快速失败重连策略。
import { useRuntimeConfig } from '#imports';
import { isIP } from 'node:net';
import type { RedisOptions } from 'ioredis';

/**
 * 按优先级选取单个配置项：优先 Nuxt 前缀环境变量，其次兼容旧环境变量，最后回退到 runtimeConfig。
 * 环境变量被显式设为空字符串时视为未设置（不回退），便于显式清空默认配置。
 */
function pickRuntimeValue(
  nuxtKey: string,
  legacyKey: string,
  fallback?: string
): string | undefined {
  const runtimeValue =
    process.env[nuxtKey] ?? process.env[legacyKey];

  if (typeof runtimeValue === 'string') {
    return runtimeValue || undefined;
  }

  if (typeof fallback === 'string' && fallback) {
    return fallback;
  }

  return undefined;
}

/**
 * 严格解析端口或 DB 编号：仅接受纯数字字符串且范围限定在 `[minimum, 65535]`，非法值统一抛出配置错误。
 */
function parseInteger(
  value: string | undefined,
  defaultValue: number,
  minimum: number
): number {
  if (!value) return defaultValue;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > 65535) {
    throw Error('Invalid Redis configuration');
  }
  return parsed;
}

/**
 * 将 URL 解析产出的带方括号 IPv6 主机（如 `[::1]`）还原为裸 IPv6 地址，供 ioredis socket 直连。
 */
function unbracketIPv6(host: string): string {
  const address = host.slice(1, -1);
  return host.startsWith('[') && host.endsWith(']') && isIP(address) === 6 ? address : host;
}

/**
 * 解析 `redis://` 或 `rediss://` 连接串并填充到 `options`：
 * 校验协议白名单与禁止 fragment，解码鉴权凭证，并在 `rediss:` 协议下启用最低 TLSv1.2。
 */
function applyRedisUrl(
  redisUrl: string,
  options: RedisOptions
) {
  const normalizedUrl = redisUrl.includes('://')
    ? redisUrl
    : `redis://${redisUrl}`;

  try {
    const parsedUrl = new URL(normalizedUrl);
    if (!['redis:', 'rediss:'].includes(parsedUrl.protocol) || !parsedUrl.hostname || parsedUrl.hash) {
      throw Error('Invalid Redis configuration');
    }
    options.host = unbracketIPv6(parsedUrl.hostname);

    if (parsedUrl.port) {
      options.port = parseInteger(parsedUrl.port, 6379, 1);
    }

    const db = parsedUrl.pathname.replace(/^\/+/, '');
    if (db) {
      options.db = parseInteger(db, 0, 0);
    }

    if (parsedUrl.username) {
      options.username = decodeURIComponent(
        parsedUrl.username
      );
    }

    if (parsedUrl.password) {
      options.password = decodeURIComponent(
        parsedUrl.password
      );
    }
    // 加密连接强制 TLS 1.2 及以上版本，拒绝过时协议降级
    if (parsedUrl.protocol === 'rediss:') options.tls = { minVersion: 'TLSv1.2' };
  } catch {
    throw Error('Invalid Redis configuration');
  }
}

/**
 * 汇总环境变量与 runtimeConfig，构造标准化、快速失败的 `RedisOptions` 对象。
 * 独立指定的 host/port/db/password 会覆盖 `REDIS_URL` 中的同名字段。
 */
export function resolveRedisOptions(): RedisOptions {
  const runtimeConfig = useRuntimeConfig();
  const redisUrl = pickRuntimeValue(
    'NUXT_REDIS_URL',
    'REDIS_URL',
    runtimeConfig.redisUrl
  );
  const redisHost = pickRuntimeValue(
    'NUXT_REDIS_HOST',
    'REDIS_HOST',
    runtimeConfig.redisHost
  );
  const redisPort = pickRuntimeValue(
    'NUXT_REDIS_PORT',
    'REDIS_PORT',
    runtimeConfig.redisPort
  );
  const redisDb = pickRuntimeValue(
    'NUXT_REDIS_DB',
    'REDIS_DB',
    runtimeConfig.redisDb
  );
  const redisPassword = pickRuntimeValue(
    'NUXT_REDIS_PASSWORD',
    'REDIS_PASSWORD',
    runtimeConfig.redisPassword
  );

  const options: RedisOptions = {};

  if (redisUrl) {
    applyRedisUrl(redisUrl, options);
  }

  // 校验主机名不含空白或 URI 控制字符，并在 TLS 连接域名主机时补充 SNI servername
  options.host = unbracketIPv6(redisHost || options.host || '127.0.0.1');
  if (/[\s/@?#]/.test(options.host)) throw Error('Invalid Redis configuration');
  if (options.tls && !isIP(options.host)) options.tls.servername = options.host;
  options.port = parseInteger(
    redisPort,
    options.port ?? 6379,
    1
  );
  options.db = parseInteger(redisDb, options.db ?? 0, 0);

  if (redisPassword) {
    options.password = redisPassword;
  }

  // 快速失败配置：1.5s 连接超时、禁用离线命令堆积、单次退避重试，避免 Redis 故障拖慢 HTTP/WS 请求
  options.connectTimeout = 1500;
  options.maxRetriesPerRequest = 1;
  options.enableOfflineQueue = false;
  options.retryStrategy = times =>
    times > 1 ? null : Math.min(times * 200, 1000);

  return options;
}
