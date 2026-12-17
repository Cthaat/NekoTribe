/**
 * 一次性验证码（OTP）限流等待时间解析工具。
 * 职责：从 HTTP 429 错误响应的 `Retry-After` 头中提取合理的冷却倒计时秒数，
 * 对缺失、非纯数字或超出边界的值回退到安全默认值，防止前端按钮锁定过短或过长。
 */

// 缺少合法 Retry-After 头时采用的默认冷却秒数
const OTP_RETRY_FALLBACK_SECONDS = 60;
// 允许采纳的 Retry-After 上限（1 小时），防御异常响应头导致长时间无法重发
const OTP_RETRY_MAX_SECONDS = 3600;

/**
 * 解析 OTP 发送接口报错中的限流重试延迟（秒）。
 * - 非 429 错误返回 `null`（交由常规错误处理）；
 * - 429 错误优先解析纯整数秒数的 `Retry-After` 响应头，范围必须在 `[1, 3600]` 内，
 *   否则降级返回 `OTP_RETRY_FALLBACK_SECONDS`。
 */
export function otpRetryDelay(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const candidate = error as {
    statusCode?: number;
    response?: { status?: number; headers?: Pick<Headers, 'get'> };
  };
  if ((candidate.response?.status ?? candidate.statusCode) !== 429) return null;
  const raw = candidate.response?.headers?.get('Retry-After');
  // 仅接受纯十进制整数秒数（忽略 HTTP-date 格式或负数/畸形值，统一走默认冷却）
  if (!raw || !/^\d+$/.test(raw)) return OTP_RETRY_FALLBACK_SECONDS;
  const seconds = Number(raw);
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= OTP_RETRY_MAX_SECONDS
    ? seconds
    : OTP_RETRY_FALLBACK_SECONDS;
}
