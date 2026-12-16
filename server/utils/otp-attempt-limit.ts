// OTP 验证码校验尝试次数限流工具：
// 基于 Redis Lua 脚本对同一 verificationId 原子计数（1 小时窗口内上限 5 次），防止暴力撞库；
// 当 Redis 不可用、超时或计数状态异常时采取 fail-closed 策略返回 503，绝不放行未受保护的校验。
import { createHash } from 'node:crypto';
import { createError, type H3Event } from 'h3';
import { v2Throw } from './v2';

// 原子校验并递增尝试次数的 Lua 脚本：
// - key 不存在（PTTL == -2）：初始化计数为 1 并绑定 3600 秒 TTL，返回 1 放行；
// - key 缺少过期时间或计数越界/非整数：返回错误以触发 fail-closed；
// - 计数已达 5：返回 0 拒绝；否则递增并返回 1。
const otpAttemptLimitLua = `local ttl = redis.call('PTTL', KEYS[1])
if ttl == -2 then
  redis.call('SET', KEYS[1], '1', 'EX', 3600)
  return 1
end
local count = tonumber(redis.call('GET', KEYS[1]))
if ttl < 0 or not count or count < 1 or count > 5 or count ~= math.floor(count) then
  return redis.error_reply('invalid OTP attempt limit state')
end
if count == 5 then return 0 end
redis.call('INCR', KEYS[1])
return 1`;

/**
 * 为验证码会话 ID 生成哈希化 Redis 限流键，避免原始 verificationId 明文暴露。
 */
export function otpAttemptKey(verificationId: string): string {
  const hash = createHash('sha256').update(verificationId, 'utf8').digest('hex');
  return `neko:auth:otp-attempt:v1:${hash}`;
}

/**
 * 在校验 OTP 前消耗一次尝试配额：
 * - 返回 0 时抛出 429 提示重新获取验证码；
 * - Redis 缺失、2 秒超时或 Lua 状态校验失败时抛出 503（业务码 50301）。
 */
export async function requireOtpAttempt(event: H3Event, verificationId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let allowed: unknown;
  try {
    const redis = event.context.redis;
    if (redis) {
      // 施加 2 秒硬超时，避免 Redis 挂起拖垮认证接口工作线程
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('OTP attempt limit unavailable')), 2000);
      });
      allowed = await Promise.race([redis.eval(otpAttemptLimitLua, 1, otpAttemptKey(verificationId)), deadline]);
    }
  } catch {
    allowed = undefined;
  } finally {
    clearTimeout(timer);
  }
  if (allowed === 0) v2Throw(429, '验证码尝试次数已用完，请重新获取验证码');
  // 除明确返回 1 外一律 fail-closed，防止依赖故障绕过暴力破解防护
  if (allowed !== 1) {
    throw createError({
      statusCode: 503,
      statusMessage: 'Service temporarily unavailable',
      data: { code: 50301, message: '服务暂不可用，请稍后重试。', data: null, meta: null }
    });
  }
}
