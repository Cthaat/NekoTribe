// 基于 Redis 固定时间窗 Lua 脚本的分层限流中间件。
// 提供两套处理器：
// 1. 具名导出的 v2Admission（经 01-v2-admission.ts 挂接在鉴权前）：对 /api/v2/* 按业务风险分五档限流并写入 RateLimit-* 头；
// 2. 默认导出中间件：对非 /api/v2 路由执行基础读档位限流，放行内部探针、静态资源、指标与 WebSocket。
import { createError, defineEventHandler, getRequestURL, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type Redis from 'ioredis';
import { getClientIp } from '../utils/client-ip';
import { logWarn } from '../utils/logging';
import { v2ServiceUnavailable } from '../utils/v2-service-unavailable';
import { b23RequestTemplate } from '../utils/translation-draft';
import { sendB23Error } from '../utils/b23-http';

// 五级限流配额表，格式为 [窗口内最大允许次数, 窗口时长(秒)]。
const policies = {
  auth: [10, 60], ai: [10, 60], transfer: [10, 60], write: [40, 10], read: [100, 10]
} as const;
type Tier = keyof typeof policies;

// 根据 HTTP 方法与剥离 /api/v2 前缀后的路径判定所属限流档位。
function tierFor(method: string, path: string): Tier {
  // 认证类高危入口归入 auth 档位，但排除常规会话列表查询、会话撤销和主动登出以防误伤正常用户。
  if (path.startsWith('/auth/')) {
    const session = /^\/auth\/sessions(?:\/|$)/.test(path);
    if (!(session && (method === 'GET' || method === 'DELETE')) &&
        !(method === 'DELETE' && path === '/auth/tokens/current')) return 'auth';
  }
  if ((method === 'PATCH' && path === '/users/me/email') ||
      (method === 'POST' && /^\/users\/me\/two-factor\/(setup|confirm)$/.test(path)) ||
      (method === 'DELETE' && path === '/users/me/two-factor')) return 'auth';
  // AI 对话生成、图片描述与自备模型连通性测试归入高成本 ai 档位。
  if (method === 'POST' && (/^\/ai\/conversations\/[^/]+\/(generate|knowledge-generate|group-generate|moderation-generate)$/.test(path) ||
      path === '/ai/media/describe' || path === '/users/me/ai-provider/test')) return 'ai';
  // 账号数据导出、头像上传及媒体/分片上传归入带宽密集型 transfer 档位。
  if ((method === 'GET' && path === '/users/me/export') ||
      (method === 'PUT' && path === '/users/me/avatar') ||
      (method === 'POST' && (path === '/media' || path === '/media/private' ||
        (process.env.NEKO_MEDIA_DRAFT_COMPILED === '1' && /^\/media\/uploads\/(?:init|[^/]+\/complete)$/.test(path))))) return 'transfer';
  return method === 'GET' || method === 'HEAD' ? 'read' : 'write';
}

// Redis 原子固定时间窗脚本：返回三元组 {allowed(0|1), remaining, ttlMs}。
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

// 执行单次限流准入判定：支持严格模式（requireStorage=true 时 Redis 异常或返回值失真即 fail-closed 抛 503，普通路径 fail-open）。
async function admit(event: H3Event, tier: Tier, v2: boolean, requireStorage = false) {
  const context = event.context as {aiQuotaRedis?: Redis; redis?: Redis};
  // 优先使用禁用离线队列、2 秒快速超时的 aiQuotaRedis；严格模式下不允许回退到可能排队阻塞的常规客户端。
  const client = context.aiQuotaRedis ?? (requireStorage ? undefined : context.redis);
  if (!client) {
    if (requireStorage) v2ServiceUnavailable();
    return;
  }
  const ip = getClientIp(event);
  const [limit, seconds] = policies[tier];
  const key = v2 ? `neko:v2:admission:1:${tier}:${ip}` : `rate_limit:window:1:${ip}`;
  let result: unknown;
  try {
    result = await client.eval(fixedWindow, 1, key, limit, seconds * 1000);
    // 防御性校验 Lua 返回三元组边界，避免异常响应绕过限流或导致 NaN 头值。
    if (!Array.isArray(result) || result.length !== 3 || !result.every(Number.isSafeInteger) ||
        ![0, 1].includes(result[0]) || result[1] < 0 || result[2] < 0) throw Error();
    if (requireStorage && (result[1] >= limit || result[2] > seconds * 1000 ||
        (result[0] === 0 && result[1] !== 0))) throw Error();
  } catch {
    logWarn('rate-limit', { event: 'redis:unavailable' });
    if (requireStorage) v2ServiceUnavailable();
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
    data: v2 ? { code: 42901, message, data: null, meta: null }
      : { success: false, message, code: 429, timestamp: new Date().toISOString() }
  });
}

// Runs after CORS and before auth can update a session.
// API v2 前置准入限流处理器：跳过预检与情感分析 webhook；对 B2.3 AI 推理接口强制启用 ai 档位与 fail-closed 校验。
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

// 面向非 /api/v2 路由的通用兜底限流中间件，跳过 Nuxt 内部路径、静态资源、健康探针、指标及 WebSocket 握手。
export default defineEventHandler(event => {
  const path = getRequestURL(event).pathname;
  if (path.startsWith('/api/v2/') || path === '/api/v2' || path.startsWith('/__') ||
      path.startsWith('/_nuxt') || path === '/api/health' || path === '/api/ready' ||
      /^\/metrics\/*$/.test(path) || path === '/_ws' || path.startsWith('/internal/') ||
      event.method === 'OPTIONS') return;
  return admit(event, 'read', false);
});
