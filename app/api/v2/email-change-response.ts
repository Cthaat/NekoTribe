// 绑定邮箱变更响应解码器：对 /api/v2/users/me/email 等变更接口返回信封执行严格运行时校验，
// 防止异常状态码、非预期邮箱地址或畸形时间戳进入前端用户状态。
import type { V2ChangeEmailData } from '@/types/v2';
import { parseStrictTimestamp } from '@/utils/strict-timestamp';

function invalid(): never { throw new Error('Invalid email change response'); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) invalid();
  return value;
}
// 严格解码并校验邮箱变更响应：核对信封成功码、meta 结构、回执邮箱与预期值一致以及 ISO 时间戳有效性
export function decodeEmailChangeResponse(value: unknown, expectedEmail: string): V2ChangeEmailData {
  const body = record(value);
  if (body.code !== 200 || body.error === true || !Object.prototype.hasOwnProperty.call(body, 'meta')) invalid();
  text(body.message);
  if (body.meta !== null) {
    const meta = record(body.meta);
    if (meta.has_next !== undefined && meta.has_next !== null && typeof meta.has_next !== 'boolean') invalid();
  }
  const data = record(body.data), email = text(data.email), verifiedAt = text(data.email_verified_at);
  if (email !== expectedEmail.trim()) invalid();
  // 通过严格时间戳解析器校验 email_verified_at 格式，解析失败统一转为响应非法错误
  try { parseStrictTimestamp(verifiedAt); } catch { invalid(); }
  return { email, email_verified_at: verifiedAt };
}
