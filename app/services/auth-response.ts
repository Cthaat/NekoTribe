/**
 * 认证接口响应严格运行时校验与解码模块。
 *
 * 职责与核心流程：
 * - 在 `services/auth.ts` 消费后端登录、注册、OTP 及 Token 刷新响应前，验证核心字段类型、时间戳合法性与账号一致性；
 * - 拒绝不合法或被篡改的响应负载并抛出统一 `Invalid authentication response` 异常；
 * - 解码会话时显式丢弃明文 `access_token` / `refresh_token`，仅保留会话 ID 与过期时间元信息，维持 HttpOnly Cookie 安全边界。
 */
import { parseStrictTimestamp } from '@/utils/strict-timestamp';
import type { AuthSessionVM, AuthOtpVM, AuthOtpVerificationVM } from '@/types/auth';

/** 构造统一的认证响应格式错误，避免向调用方泄露底层校验细节。 */
export function invalidAuthResponse(): Error {
  return new Error('Invalid authentication response');
}

/** 断言输入为非空且非数组的普通键值对象。 */
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidAuthResponse();
  return value as Record<string, unknown>;
}

/** 断言输入为非纯空白字符串。 */
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw invalidAuthResponse();
  return value;
}

/** 断言用户身份对象包含合法正整数 `user_id` 与非空 `username`。 */
function identity(value: unknown): Record<string, unknown> {
  const user = record(value);
  if (typeof user.user_id !== 'number' || !Number.isSafeInteger(user.user_id) || user.user_id < 1) throw invalidAuthResponse();
  text(user.username);
  return user;
}

/** 断言响应回显的账号字符串与前端提交的目标账号完全一致（去首尾空白后比对）。 */
function account(value: unknown, expected: string): string {
  const actual = text(value);
  if (actual !== expected.trim()) throw invalidAuthResponse();
  return actual;
}

/** Match Dart's calendar validation and microsecond precision, not Date.parse rollover. */
/** 使用严格 ISO 时间解析器校验时间戳，对齐 Dart 客户端日历校验与微秒精度，拒绝 Date.parse 溢出滚转。 */
function expiry(value: unknown): bigint {
  try { return parseStrictTimestamp(value); }
  catch { throw invalidAuthResponse(); }
}

/**
 * 校验并解码认证会话响应：
 * 确认令牌字段存在且刷新令牌过期时间严格晚于访问令牌过期时间，仅返回安全可持久化的会话元信息。
 */
export function decodeAuthSession(value: unknown): AuthSessionVM {
  const data = record(value);
  const sessionId = text(data.session_id);
  text(data.access_token);
  text(data.refresh_token);
  const accessTokenExpiresAt = text(data.access_token_expires_at);
  const refreshTokenExpiresAt = text(data.refresh_token_expires_at);
  // 刷新令牌有效期必须严格大于访问令牌有效期，否则视为异常会话载荷
  if (expiry(refreshTokenExpiresAt) <= expiry(accessTokenExpiresAt)) throw invalidAuthResponse();
  // Tokens remain HttpOnly Cookie/server response data, never a new readable preference.
  // 令牌正文仅存留于服务端签发的 HttpOnly Cookie，绝不写入前端可读偏好状态
  return { sessionId, accessTokenExpiresAt, refreshTokenExpiresAt };
}

/** 校验并解码 OTP 验证码签发响应，确保目标账号匹配且过期时间戳合法。 */
export function decodeAuthOtp(value: unknown, expectedAccount: string): AuthOtpVM {
  const data = record(value);
  const expiresAt = text(data.expires_at);
  expiry(expiresAt);
  return { account: account(data.account, expectedAccount), verificationId: text(data.verification_id), expiresAt };
}

/** 校验并解码 OTP 核验响应，要求 `verified === true`、账号一致且验证时间合法。 */
export function decodeOtpVerification(value: unknown, expectedAccount: string): AuthOtpVerificationVM {
  const data = record(value);
  if (data.verified !== true) throw invalidAuthResponse();
  const verifiedAt = text(data.verified_at);
  expiry(verifiedAt);
  return { account: account(data.account, expectedAccount), verified: true, verifiedAt };
}

/** 校验注册响应中的用户对象，确保返回的邮箱与用户名与提交表单严格匹配。 */
export function validateRegistrationResponse(value: unknown, email: string, username: string): void {
  const user = identity(record(value).user);
  account(user.email, email);
  if (user.username !== username.trim()) throw invalidAuthResponse();
}

/** Validate authentication fields; complete profile mapping remains in users.ts. */
/**
 * 校验登录或 2FA 完成响应的核心鉴权字段（完整用户资料映射交由 `users.ts` 处理）。
 *
 * @param completion 为 true 表示 2FA 二次确认完成阶段，禁止再次返回 `two_factor_required: true`。
 */
export function validateLoginResponse(value: unknown, completion = false): void {
  const data = record(value);
  const hasFlag = Object.prototype.hasOwnProperty.call(data, 'two_factor_required');
  // 登录初验要求布尔标志明确存在；2FA 完成响应可省略该标志，但若出现必须为 false
  if (completion ? hasFlag && data.two_factor_required !== false : typeof data.two_factor_required !== 'boolean') throw invalidAuthResponse();
  if (data.two_factor_required === true) {
    // 需进入二步验证挑战分支：校验挑战 ID、目标账号与挑战过期时间
    text(data.challenge_id);
    text(data.account);
    expiry(data.expires_at);
    return;
  }
  identity(data.user);
}
