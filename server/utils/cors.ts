import { documentCapability, documentCapabilityHeader } from '../../scripts/knowledge-index/group-doc-contract.mjs';
import { groupDocsDraftEnabled } from './translation-draft.ts';

export const DEFAULT_CORS_ALLOWED_HEADERS =
  'authorization,content-type,accept,origin,x-requested-with,x-request-id,' +
  'x-client-platform,x-client-route,x-client-component,' +
  'x-client-source,x-client-referer,x-device-fingerprint,x-device-info';

export const DEFAULT_CORS_ALLOWED_METHODS =
  'GET,POST,PUT,PATCH,DELETE,OPTIONS';

export function isPublicStoragePath(path: string): boolean {
  return path.startsWith('/storage/') && path.length > '/storage/'.length;
}

export interface CorsPolicyOptions {
  allowedOrigins?: readonly string[];
  allowLocalhostOrigins?: boolean;
}

interface CorsHeadersOptions extends CorsPolicyOptions {
  path?: string;
  origin?: string | null;
  requestHeaders?: string | null;
  requestMethod?: string | null;
}

// An Origin is a serialized HTTP(S) origin, never a URL with credentials/path.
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

export function parseCorsAllowedOrigins(value?: string | null): string[] {
  return [...new Set((value ?? '').split(',')
    .map(item => normalizeOrigin(item.trim()))
    .filter((item): item is string => item !== null))];
}

export function configuredCorsAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  return [
    ...parseCorsAllowedOrigins(env.CORS_ALLOWED_ORIGINS),
    ...parseCorsAllowedOrigins(env.NUXT_CORS_ALLOWED_ORIGINS)
  ];
}

export function configuredCorsLocalhost(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const configured = env.NUXT_CORS_ALLOW_LOCALHOST_ORIGINS ??
    env.CORS_ALLOW_LOCALHOST_ORIGINS;
  return configured === undefined
    ? env.NODE_ENV === 'development'
    : configured === 'true';
}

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

function allowDocumentPreflight(path: string, method?: string | null): boolean {
  if (!groupDocsDraftEnabled() ||
      process.env.AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE !== documentCapability) return false;
  const match = /^\/api\/v2\/ai\/conversations\/([\da-fA-F-]+)\/(messages|knowledge-generate)$/.exec(path);
  if (!match || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(match[1]!)) return false;
  return (method === 'GET' && match[2] === 'messages') ||
    (method === 'POST' && match[2] === 'knowledge-generate');
}

export function corsHeadersForRequest(
  options: CorsHeadersOptions
): Record<string, string> | null {
  const allowedOrigin = resolveCorsOrigin(options.origin, options);
  if (!allowedOrigin) return null;
  const path = options.path ?? '';
  const privateMedia = /^\/api\/v2\/media\/[^/]+\/content$/.test(path);
  const mediaRead = privateMedia || isPublicStoragePath(path);
  const methods = mediaRead ? 'GET,HEAD,OPTIONS' : DEFAULT_CORS_ALLOWED_METHODS;
  const allowedHeaders = mediaRead ? `${DEFAULT_CORS_ALLOWED_HEADERS},range` : DEFAULT_CORS_ALLOWED_HEADERS;
  let exposedHeaders = 'content-length,content-type,Retry-After,X-Request-Id';
  if (path.startsWith('/api/v2/')) exposedHeaders += ',RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset';
  if (mediaRead) exposedHeaders += ',content-range,accept-ranges';
  if (privateMedia) exposedHeaders += ',content-disposition';
  if (options.requestMethod != null &&
      !methods.split(',').includes(options.requestMethod)) return null;
  const requested = options.requestHeaders == null ? [] :
    options.requestHeaders.split(',').map(header => header.trim().toLowerCase());
  const allowed = allowedHeaders.split(',');
  // A preflight carries only the header name. The handler still checks its value,
  // the active session, membership, current revision and model authorization.
  const documentRequest = requested.includes(documentCapabilityHeader);
  if (documentRequest && allowDocumentPreflight(path, options.requestMethod)) {
    allowed.push(documentCapabilityHeader);
  }
  if (requested.some(header => !allowed.includes(header))) return null;
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': documentRequest && options.requestMethod ? options.requestMethod : methods,
    'Access-Control-Allow-Headers': requested.length
      ? [...new Set(requested)].join(',') : allowedHeaders,
    'Access-Control-Expose-Headers': exposedHeaders,
    'Access-Control-Max-Age': '86400'
  };
}

export function mergeCorsVary(existing: string | number | string[] | undefined): string {
  const values = String(existing ?? '').split(',').map(value => value.trim()).filter(Boolean);
  if (values.includes('*')) return '*';
  for (const value of ['Origin', 'Access-Control-Request-Method', 'Access-Control-Request-Headers']) {
    if (!values.some(existing => existing.toLowerCase() === value.toLowerCase())) values.push(value);
  }
  return values.join(', ');
}
