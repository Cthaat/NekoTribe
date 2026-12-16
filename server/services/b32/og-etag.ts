/**
 * B3.2 公开 Open Graph（OG）元数据强 ETag 生成与条件缓存（304）服务：
 * 按规范化字段顺序计算后端分域强 ETag，严格隔离匿名公网缓存与带凭据私有响应，
 * 并确保非公开（private/followers/deleted）资源绝不通过 OG 端点泄露。
 */
import { createHash } from 'node:crypto';
import type { H3Event } from 'h3';
import { createError, getHeader, getQuery, setResponseHeader, setResponseStatus } from 'h3';

/** 抛出符合 V2 响应体契约的 B3.2 HTTP 业务错误。 */
function b32Throw(statusCode: number, message: string, code: number): never {
  throw createError({
    statusCode,
    message,
    data: { code, message, data: null, meta: null }
  });
}

const b32NotFound = (message = '公开元数据不存在'): never => b32Throw(404, message, 40401);
const b32Unprocessable = (message = '无效 OG 查询参数'): never => b32Throw(422, message, 42201);

/** 支持生成公开 OG 卡片的目标实体类型。 */
export type OgTargetType = 'post' | 'user' | 'group' | 'tag';

/** 对外暴露的公开 OG 元数据载荷（所有字段均参与规范 ETag 哈希）。 */
export interface OgMetaPayload {
  description: string;
  id: string;
  image: string | null;
  siteName: string;
  title: string;
  type: OgTargetType;
  updatedAt: string;
  url: string;
}

/** 内部源记录，在 OG 载荷基础上附加可见性控制字段。 */
export interface OgSourceRecord extends OgMetaPayload {
  visibility: 'public' | 'private' | 'followers' | 'deleted';
}

/** B3.2 契约纪元号：用于协议升级时使所有旧 ETag 整体失效。 */
export const B32_CONTRACT_EPOCH = 'b32v1';
/** 匿名公开 OG 响应的 CDN/代理缓存策略。 */
export const B32_PUBLIC_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';
/** 带凭据请求的防共享缓存策略，避免私有上下文被中间代理复用。 */
export const B32_PRIVATE_CACHE_CONTROL = 'private, no-store';
/** 告知共享缓存按认证凭据与编码维度拆分缓存键。 */
export const B32_VARY = 'Authorization, Cookie, Accept-Encoding';

/** 检查 B3.2 OG 元数据接口特性开关（默认开启，仅 `NUXT_B32_ENABLE=0` 时关闭）。 */
export function b32Enabled(): boolean {
  return process.env.NUXT_B32_ENABLE !== '0';
}

/** 按固定字母序键名序列化 `OgMetaPayload`，保证跨运行/跨构造顺序生成一致摘要。 */
export function canonicalOgJson(payload: OgMetaPayload): string {
  return JSON.stringify({
    description: payload.description,
    id: payload.id,
    image: payload.image,
    siteName: payload.siteName,
    title: payload.title,
    type: payload.type,
    updatedAt: payload.updatedAt,
    url: payload.url
  });
}

/**
 * 基于规范化 JSON 计算强 ETag，格式为 `"${backend}-${epoch}-${sha256前16位}"`。
 * 嵌入后端标识与契约纪元以隔离多后端灰度期间的缓存验证器。
 */
export function computeBackendEtag(
  payload: OgMetaPayload,
  backend: 'nuxt' | 'go' | 'rust' = 'nuxt',
  epoch = B32_CONTRACT_EPOCH
): string {
  const canonical = canonicalOgJson(payload);
  const hex16 = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
  return `"${backend}-${epoch}-${hex16}"`;
}

/**
 * 判断 `If-None-Match` 请求头是否强匹配期望 ETag。
 * 显式忽略 `W/` 弱验证器，仅当逗号分隔列表中存在精确相等的强 ETag 时返回 `true`。
 */
export function matchesStrongIfNoneMatch(headerValue: string | undefined, expectedEtag: string): boolean {
  if (!headerValue) return false;
  return headerValue
    .split(',')
    .map(part => part.trim())
    .some(tag => tag.length > 0 && !tag.startsWith('W/') && tag === expectedEtag);
}

const VALID_TYPES = new Set<OgTargetType>(['post', 'user', 'group', 'tag']);

/** 校验 OG 查询参数中的 `type` 白名单与 `id` 合法性（非空、≤128 字符、无空白或控制字符）。 */
export function parseOgQuery(query: Record<string, unknown>): { type: OgTargetType; id: string } {
  const type = typeof query.type === 'string' ? query.type : '';
  const id = typeof query.id === 'string' ? query.id.trim() : '';
  if (!VALID_TYPES.has(type as OgTargetType) || !id || id.length > 128 || /[\s\u0000-\u001f]/.test(id)) {
    throw b32Unprocessable('无效 OG 查询参数');
  }
  return { type: type as OgTargetType, id };
}

/** 创建 OG 源记录目录（预置公开与私有对照样例），仅对公开记录暴露元数据。 */
export function createOgMetaCatalog() {
  const records = new Map<string, OgSourceRecord>([
    [
      'post:101',
      {
        type: 'post',
        id: '101',
        title: 'Hello NekoTribe Public Post',
        description: 'Public post description for OG meta preview.',
        image: 'https://cdn.nekotribe.example/media/post-101.png',
        url: 'https://nekotribe.example/posts/101',
        siteName: 'NekoTribe',
        updatedAt: '2026-12-01T00:00:00Z',
        visibility: 'public'
      }
    ],
    [
      'tag:rust',
      {
        type: 'tag',
        id: 'rust',
        title: '#rust',
        description: 'Topic #rust discussions and community showcases.',
        image: null,
        url: 'https://nekotribe.example/tags/rust',
        siteName: 'NekoTribe',
        updatedAt: '2026-12-01T00:00:00Z',
        visibility: 'public'
      }
    ],
    [
      'post:private-999',
      {
        type: 'post',
        id: 'private-999',
        title: 'Secret Draft',
        description: 'Must never leak',
        image: 'https://cdn.nekotribe.example/private/secret.png',
        url: 'https://nekotribe.example/posts/private-999',
        siteName: 'NekoTribe',
        updatedAt: '2026-12-01T00:00:00Z',
        visibility: 'private'
      }
    ]
  ]);

  /** 写入或覆盖目录中的 OG 源记录（键为 `${type}:${id}`）。 */
  function set(record: OgSourceRecord): void {
    records.set(`${record.type}:${record.id}`, record);
  }

  /** 解析指定目标的公开 OG 载荷；不存在或非 `public` 可见性均统一抛出 404 防探测。 */
  function resolvePublic(type: OgTargetType, id: string): OgMetaPayload {
    const rec = records.get(`${type}:${id}`);
    if (!rec || rec.visibility !== 'public') {
      throw b32NotFound('公开元数据不存在');
    }
    return {
      description: rec.description,
      id: rec.id,
      image: rec.image,
      siteName: rec.siteName,
      title: rec.title,
      type: rec.type,
      updatedAt: rec.updatedAt,
      url: rec.url
    };
  }

  return { set, resolvePublic };
}

/** 默认进程级单例 OG 元数据目录。 */
export const defaultOgMetaCatalog = createOgMetaCatalog();

/** 判断请求头是否携带 `Authorization` 或 `Cookie` 认证凭据。 */
export function hasRequestCredentials(headers: { authorization?: string; cookie?: string }): boolean {
  return Boolean(headers.authorization?.trim() || headers.cookie?.trim());
}

/**
 * 评估一次 OG 元数据请求并返回状态码、缓存/校验响应头与可选响应体：
 * 仅对匿名请求启用公开缓存和 304 条件协商；携带凭据的请求强制返回 200 且标记 `private, no-store`。
 */
export function evaluateOgRequest(input: {
  query: Record<string, unknown>;
  headers: { authorization?: string; cookie?: string; ifNoneMatch?: string };
  catalog?: ReturnType<typeof createOgMetaCatalog>;
}) {
  const { type, id } = parseOgQuery(input.query);
  const payload = (input.catalog ?? defaultOgMetaCatalog).resolvePublic(type, id);
  const etag = computeBackendEtag(payload, 'nuxt');
  const authenticated = hasRequestCredentials(input.headers);
  const cacheControl = authenticated ? B32_PRIVATE_CACHE_CONTROL : B32_PUBLIC_CACHE_CONTROL;

  // 仅当请求不含认证凭据且强 ETag 匹配时返回 304，防止带凭据路径误复用公开协商结果。
  if (!authenticated && matchesStrongIfNoneMatch(input.headers.ifNoneMatch, etag)) {
    return {
      status: 304 as const,
      headers: { ETag: etag, 'Cache-Control': cacheControl, Vary: B32_VARY },
      body: null
    };
  }
  return {
    status: 200 as const,
    headers: { ETag: etag, 'Cache-Control': cacheControl, Vary: B32_VARY },
    body: { code: 200, message: 'success', data: payload, meta: null }
  };
}

/** H3 路由适配入口：校验特性开关，评估 OG 条件缓存结果并写回响应头与 304/200 载荷。 */
export function handleOgMetaEvent(event: H3Event) {
  if (!b32Enabled()) throw b32NotFound('未启用 B3.2');
  const result = evaluateOgRequest({
    query: getQuery(event) as Record<string, unknown>,
    headers: {
      authorization: getHeader(event, 'authorization'),
      cookie: getHeader(event, 'cookie'),
      ifNoneMatch: getHeader(event, 'if-none-match')
    }
  });
  for (const [k, v] of Object.entries(result.headers)) setResponseHeader(event, k, v);
  if (result.status === 304) {
    setResponseStatus(event, 304);
    return null;
  }
  return result.body;
}
