/**
 * 服务端 CORS 跨域策略校验与响应头生成工具。
 * 统一处理允许来源白名单、开发环境本地环回放行、预检方法/请求头校验、
 * 媒体读取路径（私有媒体与公开 `/storage/`）的只读收紧及 Range/限流暴露头，以及 `Vary` 头安全合并。
 */

/** 普通 API 默认允许的跨域请求头（含客户端遥测与设备指纹头） */
export const DEFAULT_CORS_ALLOWED_HEADERS =
  'authorization,content-type,accept,origin,x-requested-with,x-request-id,' +
  'x-client-platform,x-client-route,x-client-component,' +
  'x-client-source,x-client-referer,x-device-fingerprint,x-device-info';

/** 普通 API 默认允许的跨域 HTTP 方法 */
export const DEFAULT_CORS_ALLOWED_METHODS =
  'GET,POST,PUT,PATCH,DELETE,OPTIONS';

/** 判断路径是否指向公开存储资源（必须包含 `/storage/` 之后的非空文件名/子路径） */
export function isPublicStoragePath(path: string): boolean {
  return path.startsWith('/storage/') && path.length > '/storage/'.length;
}

/** CORS 来源策略覆盖选项（用于测试或按路由定制策略） */
export interface CorsPolicyOptions {
  allowedOrigins?: readonly string[];
  allowLocalhostOrigins?: boolean;
}

/** 计算单次请求 CORS 响应头所需的完整入参 */
interface CorsHeadersOptions extends CorsPolicyOptions {
  path?: string;
  origin?: string | null;
  requestHeaders?: string | null;
  requestMethod?: string | null;
}

// An Origin is a serialized HTTP(S) origin, never a URL with credentials/path.
/** 严格校验并规范化 HTTP/HTTPS Origin；包含前后空白、路径、参数或凭据的字符串一律判无效 */
function normalizeOrigin(value?: string | null): string | null {
  if (!value || value !== value.trim()) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      value === url.origin ? url.origin : null;
  } catch {
    return null;
  }
}

/** 解析逗号分隔的 CORS 来源配置串，过滤非法项并去重 */
export function parseCorsAllowedOrigins(value?: string | null): string[] {
  return [...new Set((value ?? '').split(',')
    .map(item => normalizeOrigin(item.trim()))
    .filter((item): item is string => item !== null))];
}

/** 合并环境变量 `CORS_ALLOWED_ORIGINS` 与 `NUXT_CORS_ALLOWED_ORIGINS` 中的允许来源列表 */
export function configuredCorsAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  return [
    ...parseCorsAllowedOrigins(env.CORS_ALLOWED_ORIGINS),
    ...parseCorsAllowedOrigins(env.NUXT_CORS_ALLOWED_ORIGINS)
  ];
}

/**
 * 判定是否放行本地环回来源（`localhost`/`127.*`/`[::1]`）。
 * 若环境变量未显式配置，则仅在 `NODE_ENV === 'development'` 下默认开启，避免生产环境误放行。
 */
export function configuredCorsLocalhost(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const configured = env.NUXT_CORS_ALLOW_LOCALHOST_ORIGINS ??
    env.CORS_ALLOW_LOCALHOST_ORIGINS;
  return configured === undefined
    ? env.NODE_ENV === 'development'
    : configured === 'true';
}

/**
 * 校验请求 `Origin` 是否被策略允许：优先精确匹配白名单，其次按配置检查本地环回主机名。
 * 校验通过返回规范化后的 Origin，否则返回 `null`。
 */
export function resolveCorsOrigin(
  origin?: string | null,
  options: CorsPolicyOptions = {}
): string | null {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return null;
  if ((options.allowedOrigins ?? configuredCorsAllowedOrigins()).includes(normalized)) {
    return normalized;
  }
  if (options.allowLocalhostOrigins ?? configuredCorsLocalhost()) {
    const hostname = new URL(normalized).hostname;
    if (hostname === 'localhost' || hostname === '[::1]' ||
        /^127(?:\.\d{1,3}){3}$/.test(hostname)) return normalized;
  }
  return null;
}

/**
 * 根据请求来源、路径及预检声明计算完整的 CORS 响应头集合；
 * 若来源不在白名单内，或预检请求的方法/请求头超出当前路径允许范围，返回 `null` 拒绝放行。
 */
export function corsHeadersForRequest(
  options: CorsHeadersOptions
): Record<string, string> | null {
  const allowedOrigin = resolveCorsOrigin(options.origin, options);
  if (!allowedOrigin) return null;
  const path = options.path ?? '';
  // 私有媒体内容接口与公开存储路径按只读媒体策略收紧方法，并额外允许 Range 断点续传请求
  const privateMedia = /^\/api\/v2\/media\/[^/]+\/content$/.test(path);
  const mediaRead = privateMedia || isPublicStoragePath(path);
  const methods = mediaRead ? 'GET,HEAD,OPTIONS' : DEFAULT_CORS_ALLOWED_METHODS;
  const allowedHeaders = mediaRead ? `${DEFAULT_CORS_ALLOWED_HEADERS},range` : DEFAULT_CORS_ALLOWED_HEADERS;
  // 按路径类型拼装前端 JS 可见的暴露响应头（v2 限流头、媒体分片头及私有媒体下载文件名头）
  let exposedHeaders = 'content-length,content-type,Retry-After,X-Request-Id';
  if (path.startsWith('/api/v2/')) exposedHeaders += ',RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset';
  if (mediaRead) exposedHeaders += ',content-range,accept-ranges';
  if (privateMedia) exposedHeaders += ',content-disposition';
  // 预检方法或任一预检请求头不在白名单中时整单拒绝
  if (options.requestMethod != null &&
      !methods.split(',').includes(options.requestMethod)) return null;
  const requested = options.requestHeaders == null ? [] :
    options.requestHeaders.split(',').map(header => header.trim().toLowerCase());
  const allowed = allowedHeaders.split(',');
  if (requested.some(header => !allowed.includes(header))) return null;
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': requested.length
      ? [...new Set(requested)].join(',') : allowedHeaders,
    'Access-Control-Expose-Headers': exposedHeaders,
    'Access-Control-Max-Age': '86400'
  };
}

/**
 * 将 CORS 关键缓存维度（`Origin`、`Access-Control-Request-Method`、`Access-Control-Request-Headers`）
 * 大小写不敏感地合并进现有 `Vary` 响应头；若原值为 `*` 则直接保留 `*`。
 */
export function mergeCorsVary(existing: string | number | string[] | undefined): string {
  const values = String(existing ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (values.includes('*')) return '*';
  for (const value of ['Origin', 'Access-Control-Request-Method', 'Access-Control-Request-Headers']) {
    if (!values.some(existing => existing.toLowerCase() === value.toLowerCase())) values.push(value);
  }
  return values.join(', ');
}
