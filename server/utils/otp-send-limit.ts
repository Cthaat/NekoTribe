// OTP 验证码发送频次限流工具：
// 利用 Redis Lua 脚本原子执行“60 秒冷却期 + 1 小时窗口最多 5 次”双层发送配额控制，
// 并使用 Redis Cluster hash tag 保证两个限流键落在同一哈希槽，防止短信/邮件通道被刷爆。
import { createHash } from 'node:crypto';
import type Redis from 'ioredis';

// 双键原子发送限流 Lua 脚本（KEYS[1]=cooldown，KEYS[2]=window）：
// - 任一键无过期时间（PTTL == -1）或计数损坏时立即报错，避免脏状态永久放行或锁死；
// - 冷却未结束或小时次数已满 5 次时，返回需等待的剩余秒数（至少 1 秒）；
// - 允许发送时原子更新 3600 秒窗口计数并写入 60 秒冷却键，返回 0。
const otpSendLimitLua = `local cooldown = redis.call('PTTL', KEYS[1])
local window = redis.call('PTTL', KEYS[2])
local count = tonumber(redis.call('GET', KEYS[2]) or '0')
if cooldown == -1 or window == -1 or not count or count < 0 or count > 5 or count ~= math.floor(count) then
  return redis.error_reply('invalid OTP rate limit state')
end
local retry = cooldown
if count >= 5 then
  retry = math.max(retry, window)
end
if retry >= 0 then
  return math.max(1, math.ceil(retry / 1000))
end
if window == -2 then
  redis.call('SET', KEYS[2], '1', 'EX', 3600)
else
  redis.call('INCR', KEYS[2])
end
redis.call('SET', KEYS[1], '1', 'EX', 60)
return 0`;

/**
 * 为目标账号生成冷却键与小时窗口键。
 * 账号按 ASCII 小写归一化后取 SHA-256，并用 `{hash}` 哈希标签确保两键在集群模式下位于同一槽位。
 */
export function otpSendKeys(account: string): [string, string] {
  const normalized = account.replace(/[A-Z]/g, character => character.toLowerCase());
  const hash = createHash('sha256').update(normalized, 'utf8').digest('hex');
  const prefix = `neko:auth:otp-send:v1:{${hash}}`;
  return [`${prefix}:cooldown`, `${prefix}:window`];
}

/**
 * 为指定账号预占一次 OTP 发送配额。
 * - 返回 `0` 表示配额预占成功、可以发送；
 * - 返回正整数（1..3600）表示触发限流及建议客户端重试的等待秒数；
 * - Redis 不可用、2 秒超时或返回值异常时抛出错误交由上层按 503 处理。
 */
export async function reserveOtpSend(redis: Pick<Redis, 'eval'> | undefined, account: string): Promise<number> {
  if (!redis) throw new Error('OTP rate limit unavailable');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // 施加 2 秒超时保护并在 finally 清理定时器
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('OTP rate limit unavailable')), 2000);
    });
    const retry = await Promise.race([redis.eval(otpSendLimitLua, 2, ...otpSendKeys(account)), timeout]);
    // 严格校验脚本返回值落在合法秒数区间 [0, 3600]，防止异常返回类型穿透
    if (typeof retry !== 'number' || !Number.isSafeInteger(retry) || retry < 0 || retry > 3600) {
      throw new Error('OTP rate limit unavailable');
    }
    return retry;
  } finally {
    clearTimeout(timer);
  }
}
