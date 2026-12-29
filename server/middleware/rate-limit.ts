import { createError, defineEventHandler, getRequestURL, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type Redis from 'ioredis';
import policy from '../../specifications/requirements/rate-limit-policy-v1.json';
import { getClientIp } from '../utils/client-ip';
import { logWarn } from '../utils/logging';
import { v2ServiceUnavailable } from '../errors/v2-service-unavailable';
import { b23RequestTemplate } from '../utils/translation-draft';
import { sendB23Error } from '../utils/b23-http';

const policies = policy.tiers;
type Tier = keyof typeof policies;
const redisFailures: Record<Tier, number> = { auth: 0, ai: 0, transfer: 0, write: 0, read: 0 };

export function rateLimitRedisFailures(): Readonly<Record<Tier, number>> {
  return { ...redisFailures };
}

function unavailable(event: H3Event, tier: Tier): void {
  const action = policies[tier].redisUnavailable;
  logWarn('rate-limit', { event: 'redis:unavailable', tier, action, count: ++redisFailures[tier] });
  if (action === 'fail-closed') {
    setResponseHeader(event, 'Retry-After', policy.redisFailure.failClosed.retryAfterSeconds);
    v2ServiceUnavailable();
  }
}

function tierFor(method: string, path: string): Tier {
  if (path.startsWith('/auth/')) {
    const session = /^\/auth\/sessions(?:\/|$)/.test(path);
    if (!(session && (method === 'GET' || method === 'DELETE')) &&
        !(method === 'DELETE' && path === '/auth/tokens/current')) return 'auth';
  }
  if ((method === 'PATCH' && path === '/users/me/email') ||
      (method === 'POST' && /^\/users\/me\/two-factor\/(setup|confirm)$/.test(path)) ||
      (method === 'DELETE' && path === '/users/me/two-factor')) return 'auth';
  if (method === 'POST' && (/^\/ai\/conversations\/[^/]+\/(generate|knowledge-generate|group-generate|moderation-generate)$/.test(path) ||
      path === '/ai/media/describe' || path === '/users/me/ai-provider/test')) return 'ai';
  if ((method === 'GET' && path === '/users/me/export') ||
      (method === 'PUT' && path === '/users/me/avatar') ||
      (method === 'POST' && (path === '/media' || path === '/media/private' ||
        (process.env.NEKO_MEDIA_DRAFT_COMPILED === '1' && /^\/media\/uploads\/(?:init|[^/]+\/complete)$/.test(path))))) return 'transfer';
  return method === 'GET' || method === 'HEAD' ? 'read' : 'write';
}

const fixedWindow = `
local used = redis.call('GET', KEYS[1])
if not used then
  redis.call('SET', KEYS[1], 1, 'PX', ARGV[2])
  return {1, tonumber(ARGV[1]) - 1, tonumber(ARGV[2])}
end
local ttl = redis.call('PTTL', KEYS[1])
if tonumber(used) >= tonumber(ARGV[1]) then return {0, 0, ttl} end
return {1, tonumber(ARGV[1]) - redis.call('INCR', KEYS[1]), ttl}
`;

async function admit(event: H3Event, tier: Tier, v2: boolean, quotaClientOnly = false) {
  const context = event.context as {aiQuotaRedis?: Redis; redis?: Redis};
  const ip = getClientIp(event);
  const { limit, windowSeconds: seconds } = policies[tier];
  const key = v2 ? `${policy.window.keyPrefix}:${tier}:${ip}` : `rate_limit:window:1:${ip}`;
  let result: unknown;
  try {
    const client = context.aiQuotaRedis ?? (quotaClientOnly ? undefined : context.redis);
    if (!client && !v2) return;
    if (!client || (client.status !== undefined && client.status !== 'ready')) throw Error();
    result = await client.eval(fixedWindow, 1, key, limit, seconds * 1000);
    if (!Array.isArray(result) || result.length !== 3 || !Array.from(result).every(Number.isSafeInteger) ||
        ![0, 1].includes(result[0]) || result[1] < 0 || result[2] < 0) throw Error();
    if (result[1] >= limit || result[2] > seconds * 1000 ||
        (result[0] === 0 && result[1] !== 0)) throw Error();
  } catch {
    if (v2) return unavailable(event, tier);
    logWarn('rate-limit', { event: 'redis:unavailable' });
    return;
  }
  const [allowed, remaining, ttl] = result as [number, number, number];
  const reset = Math.max(1, Math.ceil(ttl / 1000));
  if (v2) {
    setResponseHeader(event, 'RateLimit-Limit', limit);
    setResponseHeader(event, 'RateLimit-Remaining', remaining);
    setResponseHeader(event, 'RateLimit-Reset', reset);
  }
  if (allowed) return;
  const message = '请求过于频繁，请稍后再试';
  if (v2) setResponseHeader(event, 'Retry-After', reset);
  throw createError({
    statusCode: 429, message,
    data: v2 ? { code: policy.rejection.code, message, data: null, meta: null }
      : { success: false, message, code: 429, timestamp: new Date().toISOString() }
  });
}

// Runs after CORS and before auth can update a session.
export const v2Admission = defineEventHandler(event => {
  const pathname = getRequestURL(event).pathname.replace(/\/+$/, '');
  if (event.method === 'OPTIONS' || !pathname.startsWith('/api/v2/')) return;
  const path = pathname.slice('/api/v2'.length);
  if (/^\/integrations\/sentiment-flow(?:\/|$)/.test(path)) return;
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const b23 = b23RequestTemplate(event.method, pathname);
  const inference = b23?.startsWith('/api/v2/ai/') === true;
  const admission = admit(event, inference ? 'ai' : tierFor(event.method, path), true, inference);
  return b23 ? admission.catch(error => sendB23Error(event, b23, error)) : admission;
});

export default defineEventHandler(event => {
  const path = getRequestURL(event).pathname;
  if (path.startsWith('/api/v2/') || path === '/api/v2' || path.startsWith('/__') ||
      path.startsWith('/_nuxt') || path === '/api/health' || path === '/api/ready' ||
      /^\/metrics\/*$/.test(path) || path === '/_ws' || path.startsWith('/internal/') ||
      event.method === 'OPTIONS') return;
  return admit(event, 'read', false);
});
