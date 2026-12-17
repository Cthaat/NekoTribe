import { createHash } from 'node:crypto';
import type { H3Event } from 'h3';
import { createError, getHeader, getQuery, setResponseHeader, setResponseStatus } from 'h3';

function b32Throw(statusCode: number, message: string, code: number): never {
  throw createError({
    statusCode,
    message,
    data: { code, message, data: null, meta: null }
  });
}

const b32NotFound = (message = '公开元数据不存在'): never => b32Throw(404, message, 40401);
const b32Unprocessable = (message = '无效 OG 查询参数'): never => b32Throw(422, message, 42201);

export type OgTargetType = 'post' | 'user' | 'group' | 'tag';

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

export interface OgSourceRecord extends OgMetaPayload {
  visibility: 'public' | 'private' | 'followers' | 'deleted';
}

export const B32_CONTRACT_EPOCH = 'b32v1';
export const B32_PUBLIC_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';
export const B32_PRIVATE_CACHE_CONTROL = 'private, no-store';
export const B32_VARY = 'Authorization, Cookie, Accept-Encoding';

export function b32Enabled(): boolean {
  return process.env.NUXT_B32_ENABLE !== '0';
}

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

export function computeBackendEtag(
  payload: OgMetaPayload,
  backend: 'nuxt' | 'go' | 'rust' = 'nuxt',
  epoch = B32_CONTRACT_EPOCH
): string {
  const canonical = canonicalOgJson(payload);
  const hex16 = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
  return `"${backend}-${epoch}-${hex16}"`;
}

export function matchesStrongIfNoneMatch(headerValue: string | undefined, expectedEtag: string): boolean {
  if (!headerValue) return false;
  return headerValue
    .split(',')
    .map(part => part.trim())
    .some(tag => tag.length > 0 && !tag.startsWith('W/') && tag === expectedEtag);
}

const VALID_TYPES = new Set<OgTargetType>(['post', 'user', 'group', 'tag']);

export function parseOgQuery(query: Record<string, unknown>): { type: OgTargetType; id: string } {
  const type = typeof query.type === 'string' ? query.type : '';
  const id = typeof query.id === 'string' ? query.id.trim() : '';
  if (!VALID_TYPES.has(type as OgTargetType) || !id || id.length > 128 || /[\s\u0000-\u001f]/.test(id)) {
    throw b32Unprocessable('无效 OG 查询参数');
  }
  return { type: type as OgTargetType, id };
}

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

  function set(record: OgSourceRecord): void {
    records.set(`${record.type}:${record.id}`, record);
  }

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

export const defaultOgMetaCatalog = createOgMetaCatalog();

export function hasRequestCredentials(headers: { authorization?: string; cookie?: string }): boolean {
  return Boolean(headers.authorization?.trim() || headers.cookie?.trim());
}

export function evaluateOgRequest(input: {
  query: Record<string, unknown>;
  headers: { authorization?: string; cookie?: string; ifNoneMatch?: string };
  catalog?: ReturnType<typeof createOgMetaCatalog>;
  resolvedPayload?: OgMetaPayload | null;
}) {
  const { type, id } = parseOgQuery(input.query);
  const payload = input.resolvedPayload ?? (input.catalog ?? defaultOgMetaCatalog).resolvePublic(type, id);
  const etag = computeBackendEtag(payload, 'nuxt');
  const authenticated = hasRequestCredentials(input.headers);
  const cacheControl = authenticated ? B32_PRIVATE_CACHE_CONTROL : B32_PUBLIC_CACHE_CONTROL;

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

export function handleOgMetaEvent(event: H3Event, resolvedPayload?: OgMetaPayload | null) {
  if (!b32Enabled()) throw b32NotFound('未启用 B3.2');
  const result = evaluateOgRequest({
    query: getQuery(event) as Record<string, unknown>,
    headers: {
      authorization: getHeader(event, 'authorization'),
      cookie: getHeader(event, 'cookie'),
      ifNoneMatch: getHeader(event, 'if-none-match')
    },
    resolvedPayload
  });
  for (const [k, v] of Object.entries(result.headers)) setResponseHeader(event, k, v);
  if (result.status === 304) {
    setResponseStatus(event, 304);
    return null;
  }
  return result.body;
}
