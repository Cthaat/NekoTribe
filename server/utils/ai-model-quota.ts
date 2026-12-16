/**
 * AI 模型调用配额与限流工具。
 * 基于 `ai-model-quota.json` 契约及 Redis Lua 脚本，对单账号（actor）与全局服务（service）
 * 双维度执行时间窗口配额查询和原子预扣；任一限流前置条件异常均采用 fail-closed 策略拒绝。
 */
import { createError, setResponseHeader, type H3Event } from 'h3';
import type Redis from 'ioredis';
import contract from '../../specifications/requirements/ai-model-quota.json';
import { v2Throw } from '~/server/utils/v2';

/** 配额耗尽时返回给前端的统一提示文案 */
export const aiQuotaExhaustedMessage = 'AI 请求额度已用完，请稍后重试';

/**
 * AI 配额异常。
 * - `retryAfter` 为正整数时表示配额耗尽，调用方应返回 429 并附带 `Retry-After` 响应头；
 * - `retryAfter` 为 `null` 时表示限流配置非法或 Redis 不可用，调用方应降级返回 503。
 */
export class AiQuotaError extends Error {
  constructor(readonly retryAfter: number | null) {
    super(retryAfter === null ? 'AI quota unavailable' : 'AI quota exhausted');
  }
}

/**
 * 解析环境变量中的配额上限；未配置时回退到契约默认值。
 * 仅允许 `[2, contract.maxLimit]` 范围内的纯正整数字符串，非法值直接抛不可用错误以防错误放行。
 */
function readLimit(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^[1-9][0-9]{0,5}$/.test(value)) throw new AiQuotaError(null);
  const limit = Number(value);
  if (limit < 2 || limit > contract.maxLimit) throw new AiQuotaError(null);
  return limit;
}

/**
 * 只读查询指定维度（账号或全局服务）的当前窗口配额使用情况。
 * 配置非法或 Redis 读取失败时将对应字段保留为 `null`，避免阻断观测/状态查询接口。
 */
async function readAiUsage(redis: Pick<Redis, 'get'> | undefined, key: string, limit: string | undefined, fallback: number) {
  const usage = { used_units: null as number | null, limit_units: null as number | null,
    window_seconds: contract.windowMilliseconds / 1000 };
  try {
    usage.limit_units = readLimit(limit, fallback);
  } catch { /* Invalid deployment limit is represented as unavailable. */ }
  try {
    if (redis) {
      const raw = await redis.get(key);
      const units = Number(raw);
      // 仅采信契约允许范围内的非负整数计数，过滤 Redis 异常值或脏数据
      if (Number.isInteger(units) && units >= 0 && units <= contract.maxLimit) usage.used_units = units;
    }
  } catch { /* Redis failure leaves usage unavailable. */ }
  return usage;
}

/** 读取指定账号在当前时间窗口内的 AI 配额占用与限额 */
export function readAiAccountQuota(redis: Pick<Redis, 'get'> | undefined, actor: number) {
  return readAiUsage(redis, `${contract.keyPrefix}:actor:${actor}`, process.env.AI_QUOTA_ACTOR_PER_MINUTE, contract.actorLimit);
}

/** 读取全局服务在当前时间窗口内的 AI 配额占用与限额 */
export function readAiServiceQuota(redis: Pick<Redis, 'get'> | undefined) {
  return readAiUsage(redis, `${contract.keyPrefix}:service`, process.env.AI_QUOTA_SERVICE_PER_MINUTE, contract.serviceLimit);
}

/**
 * 原子预扣 AI 模型调用配额。
 * 通过 Redis 执行双键（actor + service）Lua 脚本校验并扣减 `cost`（1 或 2 单位）额度：
 * 返回 `0` 表示预扣成功；返回正整数表示被限流后需等待的秒数；
 * 入参不合法、Redis 缺失/执行失败或脚本返回值越界均按 fail-closed 抛出 `AiQuotaError(null)`。
 */
export async function reserveAiModelQuota(
  redis: Pick<Redis, 'eval'> | undefined,
  actor: number,
  cost: 1 | 2,
  environment = process.env,
): Promise<number> {
  // 校验限流前置条件：Redis 可用、actor 为正安全整数且消耗单位在契约允许的 1/2 范围内
  if (!redis || !Number.isSafeInteger(actor) || actor < 1 || (cost !== 1 && cost !== 2)) {
    throw new AiQuotaError(null);
  }
  const actorLimit = readLimit(environment.AI_QUOTA_ACTOR_PER_MINUTE, contract.actorLimit);
  const serviceLimit = readLimit(environment.AI_QUOTA_SERVICE_PER_MINUTE, contract.serviceLimit);
  let retry: unknown;
  try {
    // 原子校验并同时扣减账号键与全局服务键，防止并发请求穿透限额
    retry = await redis.eval(contract.lua, 2, `${contract.keyPrefix}:actor:${actor}`, `${contract.keyPrefix}:service`,
      cost, actorLimit, serviceLimit, contract.windowMilliseconds, contract.maxLimit);
  } catch {
    throw new AiQuotaError(null);
  }
  // 校验 Lua 脚本返回的等待秒数位于 `[0, 窗口总秒数]` 合法区间内
  if (typeof retry !== 'number' || !Number.isSafeInteger(retry) || retry < 0 || retry > contract.windowMilliseconds / 1000) {
    throw new AiQuotaError(null);
  }
  return retry;
}

/**
 * H3 请求配额守卫：为当前请求预扣 AI 额度，若返回等待秒数大于 0 则抛出携带重试秒数的限流异常。
 */
export async function requireAiModelQuota(event: H3Event, actor: number, cost: 1 | 2): Promise<void> {
  const retry = await reserveAiModelQuota(event.context.aiQuotaRedis, actor, cost);
  if (retry > 0) throw new AiQuotaError(retry);
}

/**
 * 将 `AiQuotaError` 转换为标准 HTTP 异常响应：
 * - 额度耗尽：设置 `Retry-After` 响应头并抛出 429（业务码 42901）；
 * - 限流基础设施不可用：抛出 503（业务码 50301）。
 */
export function throwAiQuotaResponse(event: H3Event, error: AiQuotaError): never {
  if (error.retryAfter !== null) {
    setResponseHeader(event, 'Retry-After', error.retryAfter);
    v2Throw(429, aiQuotaExhaustedMessage, 42901);
  }
  throw createError({
    statusCode: 503,
    statusMessage: 'Service temporarily unavailable',
    data: {code:50301,message:'服务暂不可用，请稍后重试。',data:null,meta:null},
  });
}
