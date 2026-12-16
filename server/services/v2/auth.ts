/**
 * V2 账号认证、会话管理与双因素认证（2FA）核心服务模块。
 * 职责涵盖：邮箱 OTP 签发/核验、用户注册、密码及第三方凭证登录、TOTP/恢复码/受信设备全流程管理、
 * JWT Access/Refresh 令牌签发与 CAS 轮换、新设备/异地登录告警、密码重置全量吊销及多端会话控制。
 */
import { requireFeatureSchema } from '~/server/database/readiness';
import { restoreExpiredBan } from './moderation-ban-expiry';
import { validNewEmail, validRegistrationName } from '../../../shared/utils/account-input';
import { sessionLifetimes } from '../../../scripts/runtime-env.mjs';
import { ACTIVE_SESSION_ACCOUNT_SQL } from '../../utils/auth-session';
import { verifyV2SessionToken } from '../../utils/auth-session-token';
import type { H3Event } from 'h3';
import {
  createError,
  deleteCookie,
  getCookie,
  getHeader,
  setResponseHeader,
  setCookie
} from 'h3';
import { useRuntimeConfig } from '#imports';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import type oracledb from 'oracledb';
import {
  v2Auth,
  v2BadRequest,
  v2Body,
  v2Boolean,
  v2Conflict,
  v2Connection,
  v2DateString,
  v2Execute,
  v2Forbidden,
  v2NextId,
  v2NotFound,
  v2Null,
  v2Number,
  v2Ok,
  v2One,
  v2Page,
  v2RequestIp,
  v2RequiredString,
  v2Rows,
  v2ServerError,
  v2String,
  v2StringOrNull,
  v2Throw,
  v2Unauthorized,
  v2Unprocessable,
  v2UserAgent
} from '~/server/utils/v2';
import { buildV2TokenData } from '~/server/utils/auth-token-response';
import { readRefreshCredential } from '../../utils/auth-refresh-request';
import { v2RequireSelfUser } from '~/server/models/v2';
import Mailer from '../../utils/auth/mailer';
import { changedLoginRegion } from '../../utils/login-region';
import { v2CreateNotification } from './notifications';
import { reserveOtpSend } from '~/server/utils/otp-send-limit';
import { v2ServiceUnavailable } from '../../utils/auth-entry-errors';
import { requireOtpAttempt } from '~/server/utils/otp-attempt-limit';

// OTP 与双因素认证（TOTP / 受信设备）核心时间窗口与编码常量。
const OTP_EXPIRES_SECONDS = 300;
const TWO_FACTOR_CHALLENGE_EXPIRES_SECONDS = 300;
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const TOTP_ALLOWED_DRIFT_STEPS = 1;
const TWO_FACTOR_TRUSTED_DEVICE_DAYS = 30;
const TRUSTED_DEVICE_COOKIE = 'nekotribe_trusted_device';
// 内部哨兵值：标识受信设备 Cookie 失效或已被吊销，用于触发回退至 2FA 挑战流程。
const TRUSTED_DEVICE_UNAVAILABLE = Symbol('trusted device unavailable');
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 发送系统认证邮件所需的收件人、主题与纯文本/HTML 正文参数。 */
interface V2MailOptions {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** 通过配置的 SMTPS 连接发送认证类邮件（优先读取环境变量，回退至 Nuxt runtimeConfig）。 */
async function v2SendMail(
  options: V2MailOptions
): Promise<void> {
  const runtimeConfig = useRuntimeConfig();
  const host = process.env.NUXT_SMTP_HOST ?? process.env.SMTP_HOST ?? runtimeConfig.smtpHost;
  const port = process.env.NUXT_SMTP_PORT ?? process.env.SMTP_PORT ?? runtimeConfig.smtpPort;
  const user = process.env.NUXT_SMTP_USER ?? process.env.SMTP_USER ?? runtimeConfig.smtpUser;
  const pass = process.env.NUXT_SMTP_PASS ?? process.env.SMTP_PASS ?? runtimeConfig.smtpPass;
  const transporter = nodemailer.createTransport({
    host,
    port: Number(port),
    secure: true,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 15000,
    auth: {
      user,
      pass
    }
  });
  await transporter.sendMail({
    from: user,
    to: options.to,
    subject: options.subject,
    text: options.text,
    html: options.html
  });
}

/** 对动态文本执行基础 HTML 实体转义，防止邮件模板注入。 */
function v2EscapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * 异步投递新设备/异地登录风险提醒（站内高优通知 + 可选邮件告警）。
 * 因通过 `event.waitUntil` 在 HTTP 响应之后执行，需独立借用并在 `finally` 中关闭数据库连接。
 */
async function v2SendLoginAlert(
  event: H3Event,
  userId: number,
  sessionId: string,
  deviceInfo: string,
  deviceFingerprint: string,
  isNewDevice: boolean,
  changedRegion: boolean
): Promise<void> {
  const ipAddress = v2RequestIp(event);
  const userAgent = v2UserAgent(event);
  const reasons = [isNewDevice && '新设备', changedRegion && '异地'].filter(Boolean).join('、');
  const title = `${reasons}登录提醒`;
  const message = `你的账号刚刚通过${deviceInfo}登录，触发${reasons}提醒。`;
  let email = '';
  // Delivery outlives the HTTP handler and owns its connection.
  const connection = await v2Connection(event);
  try {
    const row = await v2One(
      connection,
      `
      SELECT
        u.email,
        NVL(us.login_alerts, 1) AS login_alerts,
        NVL(us.email_notification_enabled, 1) AS email_notification_enabled
      FROM n_users u
      LEFT JOIN n_user_settings us ON us.user_id = u.user_id
      WHERE u.user_id = :user_id
        AND u.is_active = 1
      `,
      { user_id: userId }
    );
    if (!row || !v2Boolean(row.LOGIN_ALERTS ?? 1)) return;
    if (v2Boolean(row.EMAIL_NOTIFICATION_ENABLED ?? 1)) email = v2String(row.EMAIL);
    try {
      await v2CreateNotification(connection, {
        userId,
        actorId: null,
        type: 'login_alert',
        title,
        message,
        resourceType: 'auth_session',
        resourceId: null,
        priority: 'high',
        metadata: {
          session_id: sessionId,
          device_info: deviceInfo,
          device_fingerprint: deviceFingerprint,
          ip_address: ipAddress,
          user_agent: userAgent
        }
      });
    } catch {
      console.error('[auth] login notification failed');
    }
  } finally {
    await connection.close();
  }
  if (!email) return;

  await Mailer.sendMail({
    to: email,
    subject: title,
    text: `${message}\nIP: ${ipAddress}\nUser-Agent: ${userAgent}`,
    html: `
      <p>${v2EscapeHtml(message)}</p>
      <p><strong>IP:</strong> ${v2EscapeHtml(ipAddress)}</p>
      <p><strong>User-Agent:</strong> ${v2EscapeHtml(userAgent)}</p>
      <p>如果这不是你本人操作，请尽快修改密码并注销其他设备。</p>
    `
  });
}

/** 使用加密安全随机数生成 6 位数字验证码。 */
function v2RandomCode(): string {
  return Array.from({ length: 6 })
    .map(() => crypto.randomInt(0, 10))
    .join('');
}

/** 计算令牌/设备凭证的 SHA-256 十六进制摘要，数据库仅落盘哈希不存明文。 */
function v2HashToken(token: string): string {
  return crypto
    .createHash('sha256')
    .update(token)
    .digest('hex');
}

/** 将字节缓冲区编码为无填充（`=`）的大写 RFC 4648 Base32 字符串，用于 TOTP 密钥与恢复码生成。 */
function v2Base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
}

/** 解码 Base32 编码的双因素密钥（忽略空白与末尾填充 `=`），包含非法字符时抛 400。 */
function v2Base32Decode(secret: string): Buffer {
  const normalized = secret
    .replace(/=+$/u, '')
    .replace(/\s+/gu, '')
    .toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of normalized) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) v2BadRequest('双因素密钥格式错误');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/** 使用常量时间比较两段文本，避免验证码比对暴露耗时侧信道。 */
function v2TimingSafeEqualText(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

/** 按 RFC 6238 / RFC 4226（HMAC-SHA1 + 动态截断）计算指定时间步长对应的 6 位 TOTP 动态口令。 */
function v2TotpCode(secret: string, step: number): string {
  const counter = Math.max(0, Math.trunc(step));
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuffer.writeUInt32BE(counter >>> 0, 4);

  const digest = crypto
    .createHmac('sha1', v2Base32Decode(secret))
    .update(counterBuffer)
    .digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);

  return String(binary % 10 ** TOTP_DIGITS).padStart(
    TOTP_DIGITS,
    '0'
  );
}

/** 校验 6 位数字 TOTP 码，允许当前时间步前后各漂移 `TOTP_ALLOWED_DRIFT_STEPS` 步（±30 秒）。 */
function v2VerifyTotpCode(secret: string, code: string): boolean {
  if (!/^\d{6}$/u.test(code)) return false;
  const currentStep = Math.floor(
    Date.now() / 1000 / TOTP_PERIOD_SECONDS
  );
  for (
    let offset = -TOTP_ALLOWED_DRIFT_STEPS;
    offset <= TOTP_ALLOWED_DRIFT_STEPS;
    offset += 1
  ) {
    if (
      v2TimingSafeEqualText(
        v2TotpCode(secret, currentStep + offset),
        code
      )
    ) {
      return true;
    }
  }
  return false;
}

/** 规范化用户输入的 2FA 验证码：去除空白与连字符并转大写。 */
function v2NormalizeTwoFactorCode(value: unknown): string {
  return v2String(value)
    .trim()
    .replace(/[\s-]+/gu, '')
    .toUpperCase();
}

/** 构造用于 bcrypt 恢复码比对的去重候选形式（兼容历史带连字符与规范无连字符输入）。 */
function v2RecoveryCodeCandidates(value: unknown): string[] {
  const trimmed = v2String(value).trim();
  const normalized = v2NormalizeTwoFactorCode(trimmed);
  return Array.from(
    new Set(
      [normalized, trimmed, trimmed.toUpperCase()].filter(Boolean)
    )
  );
}

/** 从运行时签名密钥派生 32 字节 SHA-256 密钥，用于 TOTP 密钥落库的 AES-256-GCM 加密。 */
function v2TwoFactorEncryptionKey(): Buffer {
  const runtimeConfig = useRuntimeConfig();
  const keyMaterial = String(
    runtimeConfig.refreshSecret ||
      runtimeConfig.accessSecret ||
      'nekotribe-local-two-factor-key'
  );
  return crypto.createHash('sha256').update(keyMaterial).digest();
}

/** 使用随机 96 位 IV 与 AES-256-GCM 对明文 TOTP 密钥执行认证加密，返回密文、IV 与认证标签。 */
function v2EncryptTwoFactorSecret(secret: string): {
  encrypted: string;
  iv: string;
  tag: string;
} {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    v2TwoFactorEncryptionKey(),
    iv
  );
  const encrypted = Buffer.concat([
    cipher.update(secret, 'utf8'),
    cipher.final()
  ]);
  return {
    encrypted: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64')
  };
}

/** 从数据库行中的密文、IV 与 GCM AuthTag 还原明文 Base32 TOTP 密钥。 */
function v2DecryptTwoFactorSecret(row: Record<string, unknown>): string {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    v2TwoFactorEncryptionKey(),
    Buffer.from(v2String(row.SECRET_IV), 'base64')
  );
  decipher.setAuthTag(
    Buffer.from(v2String(row.SECRET_AUTH_TAG), 'base64')
  );
  return Buffer.concat([
    decipher.update(
      Buffer.from(v2String(row.SECRET_ENCRYPTED), 'base64')
    ),
    decipher.final()
  ]).toString('utf8');
}

/** 组装标准 `otpauth://totp/...` URI，供客户端渲染二维码导入验证器应用。 */
function v2TwoFactorUri(account: string, secret: string): string {
  const issuer = 'NekoTribe';
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS)
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** 生成 15 位 Base32 字符（按 `XXXXX-XXXXX-XXXXX` 分组）的一次性恢复码。 */
function v2RandomRecoveryCode(): string {
  const token = v2Base32Encode(crypto.randomBytes(10));
  return `${token.slice(0, 5)}-${token.slice(5, 10)}-${token.slice(10, 15)}`;
}

/** 校验双因素认证所需的数据库表结构均已迁移就绪。 */
async function v2EnsureTwoFactorSchema(
  connection: oracledb.Connection
): Promise<void> {
  await requireFeatureSchema(connection, 'two-factor');
}

/** 获取 Access Token 有效期（秒）。 */
function v2AccessExpiresSeconds(): number {
  return sessionLifetimes(process.env, useRuntimeConfig()).accessSeconds;
}

/** 获取 Refresh Token 有效期（秒）。 */
function v2RefreshExpiresSeconds(): number {
  return sessionLifetimes(process.env, useRuntimeConfig()).refreshSeconds;
}

/** 根据环境变量 `COOKIE_SECURE` 决定认证 Cookie 是否启用 Secure 标记。 */
function v2CookieSecure(): boolean {
  return process.env.COOKIE_SECURE === 'true';
  // return false;
}

/** 将签发的新 Access/Refresh Token 写入 HttpOnly + SameSite=Lax Cookie。 */
function v2SetAuthCookies(
  event: H3Event,
  accessToken: string,
  refreshToken: string
): void {
  setCookie(event, 'access_token', accessToken, {
    httpOnly: true,
    secure: v2CookieSecure(),
    sameSite: 'lax',
    path: '/',
    maxAge: v2AccessExpiresSeconds()
  });
  setCookie(event, 'refresh_token', refreshToken, {
    httpOnly: true,
    secure: v2CookieSecure(),
    sameSite: 'lax',
    path: '/',
    maxAge: v2RefreshExpiresSeconds()
  });
}

/** 清除客户端浏览器持有的 `access_token` 与 `refresh_token` Cookie。 */
export function v2ClearAuthCookies(event: H3Event): void {
  deleteCookie(event, 'access_token', { path: '/' });
  deleteCookie(event, 'refresh_token', { path: '/' });
}

/** 签发绑定 `sessionId` 与 `accessJti` 的短时效 Access JWT。 */
function v2SignAccessToken(
  payload: Omit<V2AuthPayload, 'type'>,
  accessJti: string
): string {
  return jwt.sign(
    {
      userId: payload.userId,
      userName: payload.userName,
      sessionId: payload.sessionId,
      type: 'access'
    },
    String(useRuntimeConfig().accessSecret),
    {
      expiresIn: v2AccessExpiresSeconds(),
      jwtid: accessJti
    }
  );
}

/** 签发带随机 `jti` 的长时效 Refresh JWT（配合数据库哈希实现一次性轮换）。 */
function v2SignRefreshToken(
  payload: Omit<V2AuthPayload, 'type'>
): string {
  return jwt.sign(
    {
      userId: payload.userId,
      userName: payload.userName,
      sessionId: payload.sessionId,
      type: 'refresh'
    },
    String(useRuntimeConfig().refreshSecret),
    {
      expiresIn: v2RefreshExpiresSeconds(),
      jwtid: crypto.randomUUID()
    }
  );
}

/** 校验 Access JWT 签名、有效期及 `type='access'` 声明，失败返回 null。 */
export function v2VerifyAccessToken(
  token: string
): V2AuthPayload | null {
  return verifyV2SessionToken(token, String(useRuntimeConfig().accessSecret ?? ''), 'access');
}

/** 校验 Refresh JWT（兼容旧版无 `type` 字段的 Refresh 令牌格式），失败返回 null。 */
function v2VerifyRefreshToken(
  token: string
): V2AuthPayload | null {
  return verifyV2SessionToken(token, String(useRuntimeConfig().refreshSecret ?? ''), 'refresh', {
    allowLegacyRefresh: true
  });
}

/** 校验 OTP 业务场景白名单（注册、重置密码、更换邮箱）。 */
function v2OtpType(
  value: string
): V2AuthOtpPayload['type'] {
  if (
    value === 'register' ||
    value === 'password_reset' ||
    value === 'change_email'
  ) {
    return value;
  }
  v2BadRequest('type 参数错误');
}

/** 校验 OTP 发送渠道白名单（email / sms）。 */
function v2OtpChannel(
  value: string
): V2AuthOtpPayload['channel'] {
  if (value === 'email' || value === 'sms') return value;
  v2BadRequest('channel 参数错误');
}

/** 解析并校验请求体中的 OTP 发送参数（默认渠道为 `email`）。 */
async function v2ParseOtpPayload(
  event: H3Event
): Promise<V2AuthOtpPayload> {
  const body = await v2Body(event);
  return {
    account: v2RequiredString(body, 'account'),
    type: v2OtpType(v2RequiredString(body, 'type')),
    channel: v2OtpChannel(v2String(body.channel, 'email'))
  };
}

/**
 * 生成并发送账号验证码（OTP）。
 * 流程：渠道与邮箱校验 -> Redis 发送频率配额扣减（异常返 50301、超限附 `Retry-After` 返 429）
 * -> 持久化 6 位验证码的 bcrypt 哈希至 `n_auth_otp_events` -> 通过邮件投递明文验证码。
 */
export async function v2CreateOtp(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2AuthOtpData>> {
  const payload = await v2ParseOtpPayload(event);
  if (payload.channel === 'sms') v2Throw(501, '短信验证码暂不可用');
  if (payload.type !== 'password_reset' && !validNewEmail(payload.account)) v2BadRequest('邮箱格式错误');
  let retry: number;
  try {
    retry = await reserveOtpSend(event.context.redis, payload.account);
  } catch {
    throw createError({
      statusCode: 503,
      statusMessage: 'Service temporarily unavailable',
      data: { code: 50301, message: '服务暂不可用，请稍后重试。', data: null, meta: null }
    });
  }
  if (retry > 0) {
    setResponseHeader(event, 'Retry-After', retry);
    v2Throw(429, '验证码发送过于频繁，请稍后重试');
  }
  const code = v2RandomCode();
  const verificationId = `otp_${crypto.randomUUID()}`;
  const expiresAt = new Date(
    Date.now() + OTP_EXPIRES_SECONDS * 1000
  );
  const otpId = await v2Number(
    (
      await v2One(
        connection,
        'SELECT seq_otp_event_id.NEXTVAL AS id FROM dual'
      )
    )?.ID
  );

  await v2Execute(
    connection,
    `
    INSERT INTO n_auth_otp_events (
      otp_event_id,
      account,
      otp_type,
      send_channel,
      verification_code_hash,
      verification_id,
      expires_at
    ) VALUES (
      :otp_event_id,
      :account,
      :otp_type,
      :send_channel,
      :verification_code_hash,
      :verification_id,
      :expires_at
    )
    `,
    {
      otp_event_id: otpId,
      account: payload.account,
      otp_type: payload.type,
      send_channel: payload.channel,
      verification_code_hash: await bcrypt.hash(code, 10),
      verification_id: verificationId,
      expires_at: expiresAt
    }
  );

  if (payload.channel === 'email') {
    await v2SendMail({
      to: payload.account,
      subject: 'Your verification code',
      text: `Your verification code is ${code}`,
      html: `<p>Your verification code is <strong>${code}</strong></p>`
    });
  }

  return v2Ok({
    account: payload.account,
    verification_id: verificationId,
    expires_at: expiresAt.toISOString()
  });
}

/**
 * 核验指定账号与 `verification_id` 对应的未过期 OTP。
 * 命中后受 `requireOtpAttempt` 尝试次数限制保护，bcrypt 比对通过则写入 `verified_at` 时间戳。
 */
async function v2VerifyOtpCode(
  event: H3Event,
  connection: oracledb.Connection,
  account: string,
  type: V2AuthOtpPayload['type'],
  verificationId: string,
  code: string
): Promise<string> {
  const row = await v2One(
    connection,
    `
    SELECT verification_code_hash
    FROM n_auth_otp_events
    WHERE account = :account
      AND otp_type = :otp_type
      AND verification_id = :verification_id
      AND expires_at > CURRENT_TIMESTAMP
    ORDER BY created_at DESC
    FETCH FIRST 1 ROWS ONLY
    `,
    {
      account,
      otp_type: type,
      verification_id: verificationId
    }
  );

  if (!row) v2BadRequest('验证码不存在或已过期');
  await requireOtpAttempt(event, verificationId);
  const matched = await bcrypt.compare(
    code,
    v2String(row.VERIFICATION_CODE_HASH)
  );
  if (!matched) v2Unauthorized('验证码错误');

  await v2Execute(
    connection,
    `
    UPDATE n_auth_otp_events
    SET verified_at = CURRENT_TIMESTAMP
    WHERE verification_id = :verification_id
    `,
    { verification_id: verificationId }
  );

  const verified = await v2One(
    connection,
    `
    SELECT verified_at
    FROM n_auth_otp_events
    WHERE verification_id = :verification_id
    `,
    { verification_id: verificationId }
  );
  return (
    v2DateString(verified?.VERIFIED_AT) ||
    new Date().toISOString()
  );
}

// 注册阶段复用的已验证未消费 OTP 匹配条件、单次消费更新语句（置 expires_at = created_at 使其失效）及账号查重语句。
const registrationOtpMatchSql = `WHERE account = :account AND otp_type = 'register' AND verification_id = :verification_id
  AND expires_at > CURRENT_TIMESTAMP AND expires_at > created_at AND verified_at IS NOT NULL`;
const claimRegistrationOtpSql = `UPDATE n_auth_otp_events SET expires_at = created_at ${registrationOtpMatchSql}`;
const registrationExistsSql = `SELECT COUNT(*) AS total FROM n_users WHERE email = :email OR username = :username`;


/** 对外 OTP 核验接口入口，校验成功后返回 `verified: true` 及验证时间。 */
export async function v2VerifyOtp(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2AuthOtpVerificationData>> {
  const body = await v2Body(event);
  const account = v2RequiredString(body, 'account');
  const type = v2OtpType(v2RequiredString(body, 'type'));
  const verificationId = v2RequiredString(
    body,
    'verification_id'
  );
  const code = v2RequiredString(body, 'code');
  const verifiedAt = await v2VerifyOtpCode(
    event,
    connection,
    account,
    type,
    verificationId,
    code
  );

  return v2Ok({
    account,
    verified: true,
    verified_at: verifiedAt
  });
}

/** 校验指定活跃用户的当前登录密码，通过后返回数据库中的 `password_hash` 供后续并发一致性守卫使用。 */
export async function v2VerifyUserPassword(
  connection: oracledb.Connection,
  userId: number,
  password: string
): Promise<string> {
  const row = await v2One(
    connection,
    `
    SELECT password_hash, status, is_active
    FROM n_users
    WHERE user_id = :user_id
    `,
    { user_id: userId }
  );
  if (!row) v2NotFound('用户不存在');
  if (
    v2Number(row.IS_ACTIVE) !== 1 ||
    v2String(row.STATUS) !== 'active'
  ) {
    v2Forbidden('账号不可用');
  }
  const matched = await bcrypt.compare(
    password,
    v2String(row.PASSWORD_HASH)
  );
  if (!matched) v2Unauthorized('密码错误');
  return v2String(row.PASSWORD_HASH);
}

/** 确保 2FA 表就绪后查询指定用户的 TOTP 密钥配置行。 */
async function v2TwoFactorSecretRow(
  connection: oracledb.Connection,
  userId: number
): Promise<Record<string, unknown> | null> {
  await v2EnsureTwoFactorSchema(connection);
  return await v2One(
    connection,
    `
    SELECT *
    FROM n_user_two_factor_secrets
    WHERE user_id = :user_id
    `,
    { user_id: userId }
  );
}

/**
 * 在用户未使用的恢复码列表中匹配输入值。
 * 纯 6 位数字仅属于 TOTP 码，直接跳过恢复码 bcrypt 扫描以减少不必要的哈希计算开销。
 */
async function v2FindRecoveryCode(
  connection: oracledb.Connection,
  userId: number,
  code: string
): Promise<number | undefined> {
  const candidates = v2RecoveryCodeCandidates(code);
  if (
    candidates.length === 0 ||
    candidates.some(candidate => /^\d{6}$/u.test(candidate))
  ) {
    return undefined;
  }

  const rows = await v2Rows(
    connection,
    `
    SELECT recovery_code_id, code_hash
    FROM n_user_two_factor_recovery_codes
    WHERE user_id = :user_id
      AND used_at IS NULL
    ORDER BY created_at ASC
    `,
    { user_id: userId }
  );

  for (const row of rows) {
    const codeHash = v2String(row.CODE_HASH);
    let matched = false;
    for (const candidate of candidates) {
      if (await bcrypt.compare(candidate, codeHash)) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;

    return v2Number(row.RECOVERY_CODE_ID);
  }

  return undefined;
}

/** 校验用户的双因素验证码：优先尝试 TOTP 动态口令，未命中再回退匹配未使用的恢复码。 */
async function v2VerifyTwoFactorCode(
  connection: oracledb.Connection,
  userId: number,
  code: string
): Promise<{ secret: Record<string, unknown>; recoveryId?: number }> {
  const row = await v2TwoFactorSecretRow(connection, userId);
  if (!row || !row.ENABLED_AT) {
    v2Unprocessable('双因素认证尚未启用');
  }

  const normalizedCode = v2NormalizeTwoFactorCode(code);
  const secret = v2DecryptTwoFactorSecret(row);
  if (v2VerifyTotpCode(secret, normalizedCode)) return { secret: row };

  const recoveryId = await v2FindRecoveryCode(connection, userId, normalizedCode);
  if (recoveryId !== undefined) return { secret: row, recoveryId };

  v2Unauthorized('双因素验证码错误');
}

/**
 * 在签发 2FA 登录会话的事务内锁定用户 2FA 密钥行（`FOR UPDATE`），
 * 并核对密文、IV、AuthTag 与启用状态仍与校验时一致，防验证到签发间隙 2FA 被关闭或重置。
 */
async function v2LockVerifiedLoginFactor(
  connection: oracledb.Connection,
  userId: number,
  expected: Record<string, unknown>
): Promise<void> {
  const user = { user_id: userId };
  const locked = await v2One(connection,
    'SELECT user_id FROM n_user_two_factor_secrets WHERE user_id = :user_id FOR UPDATE', user);
  if (!locked) v2Unauthorized(TWO_FACTOR_CHALLENGE_EXPIRED);
  const current = await v2One(connection, `
    SELECT user_id FROM n_user_two_factor_secrets
    WHERE user_id = :user_id AND enabled_at IS NOT NULL
      AND secret_encrypted = :old_encrypted AND secret_iv = :old_iv AND secret_auth_tag = :old_tag
  `, {
    ...user, old_encrypted: v2String(expected.SECRET_ENCRYPTED),
    old_iv: v2String(expected.SECRET_IV), old_tag: v2String(expected.SECRET_AUTH_TAG)
  });
  if (!current) v2Unauthorized(TWO_FACTOR_CHALLENGE_EXPIRED);
}

/** 提取并按 Unicode 码点安全截断客户端设备指纹请求头（上限 200 字符）。 */
function v2RequestDeviceFingerprint(event: H3Event): string {
  const value = getHeader(event, 'x-device-fingerprint') || 'unknown';
  return Array.from(value).slice(0, 200).join('');
}

/** 提取并截断客户端上报的设备描述信息请求头。 */
function v2RequestDeviceInfo(event: H3Event): string {
  return v2String(
    getHeader(event, 'x-device-info'),
    'unknown'
  ).slice(0, 200);
}

/** 读取并校验受信设备 Cookie（格式须为 `td1_` + 64 位小写 hex），返回数据库存储用的哈希键。 */
function v2TrustedDeviceKey(event: H3Event): string | undefined {
  const proof = getCookie(event, TRUSTED_DEVICE_COOKIE);
  return proof?.length === 68 && /^td1_[0-9a-f]{64}$/.test(proof)
    ? `td1_${v2HashToken(proof)}`
    : undefined;
}

/**
 * 原子核销并刷新受信设备记录的最近使用时间与终端元数据。
 * 若记录不存在、已过期或已被吊销，抛出内部哨兵 `TRUSTED_DEVICE_UNAVAILABLE` 以回退 2FA 挑战。
 */
async function v2ClaimTrustedDevice(
  event: H3Event,
  connection: oracledb.Connection,
  userId: number,
  deviceKey: string
): Promise<void> {
  const touched = await v2Execute(
    connection,
    `
    UPDATE n_user_two_factor_trusted_devices
    SET last_used_at = CURRENT_TIMESTAMP,
        device_info = :device_info,
        ip_address = :ip_address,
        user_agent = :user_agent
    WHERE user_id = :user_id
      AND device_fingerprint = :device_fingerprint
      AND expires_at > CURRENT_TIMESTAMP
      AND revoked_at IS NULL
    `,
    {
      user_id: userId,
      device_fingerprint: deviceKey,
      device_info: v2RequestDeviceInfo(event),
      ip_address: v2RequestIp(event),
      user_agent: v2UserAgent(event)
    },
    false
  );

  if (touched === 0) throw TRUSTED_DEVICE_UNAVAILABLE;
  if (touched !== 1) v2ServerError();
}

/**
 * 为勾选“记住此设备”的 2FA 登录准备新受信设备凭证。
 * 提前分配主键与高熵随机 `proof`，返回待事务内执行的 `write` 闭包（数据库仅落盘 `proof` 的 SHA-256 哈希）。
 */
async function v2PrepareTrustedDevice(
  connection: oracledb.Connection,
  row: Record<string, unknown>
): Promise<{proof: string; write: () => Promise<void>} | undefined> {
  const fingerprint = v2String(row.DEVICE_FINGERPRINT);
  if (!fingerprint || fingerprint === 'unknown') {
    return undefined;
  }
  const proof = `td1_${crypto.randomBytes(32).toString('hex')}`;

  const trustedDeviceId = await v2NextId(
    connection,
    'seq_2fa_trusted_device_id'
  );
  const expiresAt = new Date(
    Date.now() +
      TWO_FACTOR_TRUSTED_DEVICE_DAYS * 24 * 60 * 60 * 1000
  );

  return {
    proof,
    write: async () => {
      if (await v2Execute(connection, `
        INSERT INTO n_user_two_factor_trusted_devices (
          trusted_device_id,user_id,device_fingerprint,device_info,ip_address,user_agent,expires_at
        ) VALUES (
          :trusted_device_id,:user_id,:device_fingerprint,:device_info,:ip_address,:user_agent,:expires_at
        )
        `, {
          trusted_device_id: trustedDeviceId,
          user_id: v2Number(row.USER_ID),
          device_fingerprint: `td1_${v2HashToken(proof)}`,
          device_info: v2StringOrNull(row.DEVICE_INFO),
          ip_address: v2StringOrNull(row.IP_ADDRESS),
          user_agent: v2StringOrNull(row.USER_AGENT),
          expires_at: expiresAt
        }, false) !== 1) v2ServerError();
    }
  };
}

// 2FA 挑战失效/过期/指纹不匹配或状态漂移时统一返回给客户端的脱敏提示。
const TWO_FACTOR_CHALLENGE_EXPIRED = '双因素验证已过期，请重新登录';

/**
 * 在对 `n_users` 加行锁（`FOR UPDATE`）的事务内执行登录写入回调。
 * 提交前再次确认账号仍处于激活状态且 `password_hash` 未发生变化（防范并发改密或封禁穿透），
 * 若遇到 Oracle 缺列/缺表错误（ORA-00904/00942）则统一折叠为 503 服务不可用。
 */
async function v2WithVerifiedPassword<T>(
  connection: oracledb.Connection,
  userId: number,
  verifiedPasswordHash: string,
  staleMessage: string,
  write: () => Promise<T>
): Promise<T> {
  try {
    const user = { user_id: userId };
    const locked = await v2One(connection,
      'SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE', user);
    if (!locked) v2Unauthorized(staleMessage);
    const current = await v2One(connection,
      "SELECT password_hash FROM n_users WHERE user_id = :user_id AND is_active = 1 AND status = 'active'", user);
    if (!verifiedPasswordHash || current?.PASSWORD_HASH !== verifiedPasswordHash) v2Unauthorized(staleMessage);
    const result = await write();
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    if (typeof error === 'object' && error !== null &&
        (('code' in error && (error.code === 'ORA-00904' || error.code === 'ORA-00942')) ||
         ('errorNum' in error && (error.errorNum === 904 || error.errorNum === 942)))) v2ServiceUnavailable();
    throw error;
  }
}

/** `v2WithVerifiedPassword` 的单条 SQL 写入便捷封装，要求受影响行数严格为 1。 */
async function v2CommitLoginWrite(
  connection: oracledb.Connection,
  userId: number,
  verifiedPasswordHash: string,
  statement: string,
  binds: oracledb.BindParameters,
  staleMessage = '账号或密码错误',
  beforeWrite?: () => Promise<void>
): Promise<void> {
  await v2WithVerifiedPassword(connection, userId, verifiedPasswordHash, staleMessage, async () => {
    await beforeWrite?.();
    if (await v2Execute(connection, statement, binds, false) !== 1) v2ServerError();
  });
}

/** 在通过主凭证校验且需二次验证时，持久化一条绑定设备指纹与 5 分钟有效期的 2FA 挑战记录。 */
async function v2CreateTwoFactorChallenge(
  event: H3Event,
  connection: oracledb.Connection,
  userId: number,
  account: string,
  rememberMe: boolean,
  verifiedPasswordHash: string
): Promise<V2TwoFactorLoginChallengeData> {
  await v2EnsureTwoFactorSchema(connection);
  const challengeId = `2fa_${crypto.randomUUID()}`;
  const expiresAt = new Date(
    Date.now() + TWO_FACTOR_CHALLENGE_EXPIRES_SECONDS * 1000
  );

  await v2CommitLoginWrite(
    connection,
    userId,
    verifiedPasswordHash,
    `
    INSERT INTO n_auth_two_factor_challenges (
      challenge_id,
      user_id,
      remember_me,
      device_info,
      device_fingerprint,
      ip_address,
      user_agent,
      expires_at
    ) VALUES (
      :challenge_id,
      :user_id,
      :remember_me,
      :device_info,
      :device_fingerprint,
      :ip_address,
      :user_agent,
      :expires_at
    )
    `,
    {
      challenge_id: challengeId,
      user_id: userId,
      remember_me: rememberMe ? 1 : 0,
      device_info: v2RequestDeviceInfo(event),
      device_fingerprint: v2RequestDeviceFingerprint(event),
      ip_address: v2RequestIp(event),
      user_agent: v2UserAgent(event),
      expires_at: expiresAt
    }
  );

  return {
    two_factor_required: true,
    challenge_id: challengeId,
    account,
    expires_at: expiresAt.toISOString()
  };
}

/**
 * 正式签发登录会话与 JWT 令牌对。
 * 在账号锁与密码哈希校验事务内先读取历史会话判断是否为新设备或异地登录，再插入 `n_auth_sessions` 并提交；
 * 提交后更新 `last_login_at`、种下认证 Cookie，并对命中风控的新设备/异地登录通过 `waitUntil` 异步派发告警。
 */
async function v2IssueLoginSession(
  event: H3Event,
  connection: oracledb.Connection,
  userId: number,
  username: string,
  verifiedPasswordHash: string,
  options: { staleMessage?: string; beforeSession?: () => Promise<void> } = {}
): Promise<V2LoginSuccessData> {
  const sessionId = `sess_${crypto.randomUUID()}`;
  const accessJti = crypto.randomUUID();
  const accessExpiresAt = new Date(
    Date.now() + v2AccessExpiresSeconds() * 1000
  );
  const refreshExpiresAt = new Date(
    Date.now() + v2RefreshExpiresSeconds() * 1000
  );
  const tokenPayload = {
    userId,
    userName: username,
    sessionId
  };
  const accessToken = v2SignAccessToken(
    tokenPayload,
    accessJti
  );
  const refreshToken = v2SignRefreshToken(tokenPayload);
  const deviceInfo = v2RequestDeviceInfo(event);
  const deviceFingerprint = v2RequestDeviceFingerprint(event);
  const ipAddress = v2RequestIp(event);
  let isNewDevice = false;
  let regionChanged = false;
  await v2CommitLoginWrite(
    connection,
    userId,
    verifiedPasswordHash,
    `
    INSERT INTO n_auth_sessions (
      session_id,
      user_id,
      access_jti,
      refresh_token_hash,
      device_info,
      device_fingerprint,
      ip_address,
      user_agent,
      access_token_expires_at,
      refresh_token_expires_at
    ) VALUES (
      :session_id,
      :user_id,
      :access_jti,
      :refresh_token_hash,
      :device_info,
      :device_fingerprint,
      :ip_address,
      :user_agent,
      :access_token_expires_at,
      :refresh_token_expires_at
    )
    `,
    {
      session_id: sessionId,
      user_id: userId,
      access_jti: accessJti,
      refresh_token_hash: v2HashToken(refreshToken),
      device_info: deviceInfo,
      device_fingerprint: deviceFingerprint,
      ip_address: ipAddress,
      user_agent: v2UserAgent(event),
      access_token_expires_at: accessExpiresAt,
      refresh_token_expires_at: refreshExpiresAt
    },
    options.staleMessage,
    async () => {
      await options.beforeSession?.();
      // Capture committed history under the account lock before inserting this session.
      const history = await v2One(connection, `
        SELECT COUNT(CASE WHEN NVL(device_fingerprint, 'unknown') = :device_fingerprint THEN 1 END) AS total,
          MAX(ip_address) KEEP (DENSE_RANK FIRST ORDER BY created_at DESC, session_id ASC) AS prior_ip
        FROM n_auth_sessions WHERE user_id = :user_id
      `, { user_id: userId, device_fingerprint: deviceFingerprint });
      isNewDevice = v2Number(history?.TOTAL) === 0;
      regionChanged = changedLoginRegion(v2String(history?.PRIOR_IP), ipAddress);
    }
  );

  await v2Execute(
    connection,
    `
    UPDATE n_users
    SET last_login_at = CURRENT_TIMESTAMP
    WHERE user_id = :user_id
    `,
    { user_id: userId }
  );

  const user = await v2RequireSelfUser(connection, userId);
  v2SetAuthCookies(event, accessToken, refreshToken);
  if (isNewDevice || regionChanged) {
    const delivery = v2SendLoginAlert(event, userId, sessionId, deviceInfo, deviceFingerprint,
      isNewDevice, regionChanged).catch(() => console.error('[auth] login alert failed'));
    event.waitUntil?.(delivery);
  }

  return {
    two_factor_required: false,
    user,
    tokens: buildV2TokenData({
      sessionId,
      accessToken,
      refreshToken,
      accessExpiresAt,
      refreshExpiresAt
    })
  };
}

/** 双因素配置原子变更批次中的单步 SQL 定义；`guard` 决定 0 行命中时的冲突/未授权错误语义。 */
interface FactorWrite {
  sql: string;
  binds: oracledb.BindParameters;
  guard?: 'secret' | 'recovery' | 'write';
}
/** 在单个数据库事务内顺序执行 2FA 配置变更列表；按 `guard` 拦截乐观锁失配或恢复码重放，失败统一回滚。 */
async function v2WriteFactorChanges(connection: oracledb.Connection, writes: FactorWrite[]): Promise<void> {
  try {
    for (const write of writes) {
      const count = await v2Execute(connection, write.sql, write.binds, false);
      if (write.guard && count === 0) {
        if (write.guard === 'secret')
          v2Conflict('双因素设置已变更，请重试');
        if (write.guard === 'recovery')
          v2Unauthorized('双因素验证码错误');
      }
      if (write.guard && count !== 1)
        v2ServerError();
    }
    await connection.commit();
  }
  catch (error) {
    await connection.rollback();
    throw error;
  }
}
/** 构造同步 `n_user_settings.two_factor_enabled` 标志的 `MERGE` 写操作。 */
function v2FactorSettingsWrite(userId: number, enabled: number): FactorWrite {
  return { sql: 'MERGE INTO n_user_settings target USING (SELECT :user_id AS user_id FROM dual) src ON (target.user_id = src.user_id) WHEN MATCHED THEN UPDATE SET two_factor_enabled = :enabled, updated_at = CURRENT_TIMESTAMP WHEN NOT MATCHED THEN INSERT (user_id, two_factor_enabled) VALUES (:user_id, :enabled)', binds: { user_id: userId, enabled }, guard: 'write' };
}
/** 构造清空用户全部 2FA 恢复码的删除操作。 */
function v2FactorClearCodes(userId: number): FactorWrite {
  return { sql: 'DELETE FROM n_user_two_factor_recovery_codes WHERE user_id = :user_id', binds: { user_id: userId } };
}
/** 构造清空用户全部 2FA 受信设备的删除操作。 */
function v2FactorClearDevices(userId: number): FactorWrite {
  return { sql: 'DELETE FROM n_user_two_factor_trusted_devices WHERE user_id = :user_id', binds: { user_id: userId } };
}
/**
 * 构造基于密文三元组（密文/IV/AuthTag）与当前启用状态的条件更新（乐观锁），
 * 防止并发重新初始化或开关 2FA 时覆盖新密钥。
 */
function v2FactorConditionalWrite(userId: number, row: Record<string, unknown>, enable: boolean): FactorWrite {
  return { sql: enable
      ? 'UPDATE n_user_two_factor_secrets SET confirmed_at = CURRENT_TIMESTAMP, enabled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND secret_encrypted = :old_encrypted AND secret_iv = :old_iv AND secret_auth_tag = :old_tag AND enabled_at IS NULL'
      : 'UPDATE n_user_two_factor_secrets SET enabled_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND secret_encrypted = :old_encrypted AND secret_iv = :old_iv AND secret_auth_tag = :old_tag AND enabled_at IS NOT NULL',
    binds: { user_id: userId, old_encrypted: v2String(row.SECRET_ENCRYPTED), old_iv: v2String(row.SECRET_IV), old_tag: v2String(row.SECRET_AUTH_TAG) }, guard: 'secret' };
}
/**
 * 第一步：启动双因素认证绑定。
 * 校验当前登录密码且未启用 2FA 后，生成 160 位随机 Base32 密钥并加密写入待确认态，
 * 同步清空旧恢复码与受信设备，响应严格标记 `private, no-store` 防止密钥被缓存。
 */
export async function v2StartTwoFactorSetup(event: H3Event, connection: oracledb.Connection): Promise<V2Response<V2TwoFactorSetupData>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event), body = await v2Body(event);
  await v2VerifyUserPassword(connection, auth.userId, v2RequiredString(body, 'password'));
  const row = await v2TwoFactorSecretRow(connection, auth.userId);
  if (row?.ENABLED_AT)
    v2Unprocessable('双因素认证已启用，请先关闭后再重新设置');
  const user = await v2RequireSelfUser(connection, auth.userId);
  const secret = v2Base32Encode(crypto.randomBytes(20)), encrypted = v2EncryptTwoFactorSecret(secret);
  await v2WriteFactorChanges(connection, [{
      sql: 'MERGE INTO n_user_two_factor_secrets target USING (SELECT :user_id AS user_id FROM dual) src ON (target.user_id = src.user_id) WHEN MATCHED THEN UPDATE SET secret_encrypted = :secret_encrypted, secret_iv = :secret_iv, secret_auth_tag = :secret_auth_tag, confirmed_at = NULL, enabled_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE target.enabled_at IS NULL WHEN NOT MATCHED THEN INSERT (user_id, secret_encrypted, secret_iv, secret_auth_tag) VALUES (:user_id, :secret_encrypted, :secret_iv, :secret_auth_tag)',
      binds: { user_id: auth.userId, secret_encrypted: encrypted.encrypted, secret_iv: encrypted.iv, secret_auth_tag: encrypted.tag }, guard: 'secret'
    }, v2FactorClearCodes(auth.userId), v2FactorClearDevices(auth.userId), v2FactorSettingsWrite(auth.userId, 0)]);
  return v2Ok({ secret, otpauth_url: v2TwoFactorUri(user.email || user.username, secret) });
}
/**
 * 第二步：确认并正式启用双因素认证。
 * 核验验证器生成的首个 TOTP 动态口令后，通过密文三元组条件锁置为已启用，
 * 生成 10 组一次性恢复码（数据库仅存 bcrypt 哈希）并向客户端一次性明文返回。
 */
export async function v2ConfirmTwoFactorSetup(event: H3Event, connection: oracledb.Connection): Promise<V2Response<V2TwoFactorConfirmData>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event), body = await v2Body(event), code = v2NormalizeTwoFactorCode(body.code);
  const row = await v2TwoFactorSecretRow(connection, auth.userId);
  if (!row)
    v2Unprocessable('请先生成双因素认证密钥');
  if (row.ENABLED_AT)
    v2Unprocessable('双因素认证已启用，请先关闭后再重新设置');
  const secret = v2DecryptTwoFactorSecret(row);
  if (!v2VerifyTotpCode(secret, code))
    v2Unauthorized('双因素验证码错误');
  const recoveryCodes = Array.from({ length: 10 }, () => v2RandomRecoveryCode());
  const writes: FactorWrite[] = [v2FactorConditionalWrite(auth.userId, row, true), v2FactorClearCodes(auth.userId)];
  for (const recoveryCode of recoveryCodes)
    writes.push({ sql: 'INSERT INTO n_user_two_factor_recovery_codes (recovery_code_id, user_id, code_hash) VALUES (:recovery_code_id, :user_id, :code_hash)', binds: { recovery_code_id: await v2NextId(connection, 'seq_2fa_recovery_code_id'), user_id: auth.userId, code_hash: await bcrypt.hash(v2NormalizeTwoFactorCode(recoveryCode), 10) }, guard: 'write' });
  writes.push(v2FactorSettingsWrite(auth.userId, 1));
  await v2WriteFactorChanges(connection, writes);
  return v2Ok({ enabled: true, recovery_codes: recoveryCodes });
}
/**
 * 关闭当前账号的双因素认证。
 * 需同时通过密码验证与 TOTP 或未使用恢复码校验；若凭恢复码关闭则在同一事务内将其置为已用，
 * 并清理全部恢复码、受信设备及关闭 `n_user_settings.two_factor_enabled`。
 */
export async function v2DisableTwoFactor(event: H3Event, connection: oracledb.Connection): Promise<V2Response<V2TwoFactorStatusData>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const auth = v2Auth(event), body = await v2Body(event);
  await v2VerifyUserPassword(connection, auth.userId, v2RequiredString(body, 'password'));
  const code = v2NormalizeTwoFactorCode(v2RequiredString(body, 'code')), row = await v2TwoFactorSecretRow(connection, auth.userId);
  if (!row || !row.ENABLED_AT)
    v2Unprocessable('双因素认证尚未启用');
  const secret = v2DecryptTwoFactorSecret(row);
  let recoveryId: number | null = null;
  if (!v2VerifyTotpCode(secret, code)) {
    if (!/^\d{6}$/u.test(code)) {
      const rows = await v2Rows(connection, 'SELECT recovery_code_id, code_hash FROM n_user_two_factor_recovery_codes WHERE user_id = :user_id AND used_at IS NULL ORDER BY created_at ASC', { user_id: auth.userId });
      for (const candidate of rows) {
        if (await bcrypt.compare(code, v2String(candidate.CODE_HASH))) {
          recoveryId = v2Number(candidate.RECOVERY_CODE_ID);
          break;
        }
      }
    }
    if (recoveryId === null)
      v2Unauthorized('双因素验证码错误');
  }
  const writes: FactorWrite[] = [v2FactorConditionalWrite(auth.userId, row, false)];
  if (recoveryId !== null)
    writes.push({ sql: 'UPDATE n_user_two_factor_recovery_codes SET used_at = CURRENT_TIMESTAMP WHERE recovery_code_id = :recovery_code_id AND user_id = :user_id AND used_at IS NULL', binds: { recovery_code_id: recoveryId, user_id: auth.userId }, guard: 'recovery' });
  writes.push(v2FactorClearCodes(auth.userId), v2FactorClearDevices(auth.userId), { sql: 'UPDATE n_user_settings SET two_factor_enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id', binds: { user_id: auth.userId } });
  await v2WriteFactorChanges(connection, writes);
  return v2Ok({ enabled: false });
}

/** 校验新密码长度下限（至少 6 个字符）。 */
function v2RequireNewPassword(password: string): void {
  if (password.length < 6) v2BadRequest('密码至少需要6个字符');
}

/**
 * 新用户邮箱注册服务。
 * 依次验证条款勾选、密码一致、邮箱/用户名格式及已核验的注册 OTP，
 * 在显式事务中先原子消费该注册 OTP（防并发复用）再插入 `n_users`，
 * 若并发触发 Oracle 唯一约束冲突（ORA-00001）且确系邮箱/用户名重复则映射为 409。
 */
export async function v2Register(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<{ user: V2SelfUser }>> {
  const body = await v2Body(event);
  const payload: V2RegistrationPayload = {
    email: v2RequiredString(body, 'email'),
    username: v2RequiredString(body, 'username'),
    password: v2RequiredString(body, 'password'),
    confirm_password: v2RequiredString(
      body,
      'confirm_password'
    ),
    display_name: v2RequiredString(body, 'display_name'),
    bio: v2String(body.bio),
    location: v2String(body.location),
    phone: v2String(body.phone),
    birth_date: v2String(body.birth_date),
    verification_id: v2RequiredString(
      body,
      'verification_id'
    ),
    agree_to_terms: body.agree_to_terms === true
  };

  if (!payload.agree_to_terms)
    v2BadRequest('必须同意服务条款');
  if (payload.password !== payload.confirm_password) {
    v2BadRequest('两次输入的密码不一致');
  }
  v2RequireNewPassword(payload.password);
  if (!validNewEmail(payload.email)) v2BadRequest('邮箱格式错误');
  if (!validRegistrationName(payload.username)) v2BadRequest('用户名至少需要2个字符');
  if (!validRegistrationName(payload.display_name)) v2BadRequest('昵称至少需要2个字符');
  const otpBinds = { account: payload.email, verification_id: payload.verification_id };
  const verified = await v2One(connection, `SELECT verified_at FROM n_auth_otp_events ${registrationOtpMatchSql}`, otpBinds);
  if (!verified) v2Unprocessable('请先完成验证码校验');
  const identity = { email: payload.email, username: payload.username };
  if (v2Number((await v2One(connection, registrationExistsSql, identity))?.TOTAL) > 0) {
    v2Conflict('邮箱或用户名已被注册');
  }

  const userId = v2Number(
    (
      await v2One(
        connection,
        'SELECT seq_user_id.NEXTVAL AS id FROM dual'
      )
    )?.ID
  );
  if (!Number.isSafeInteger(userId) || userId < 1) v2ServerError();
  const passwordHash = await bcrypt.hash(payload.password, 10);
  try {
    // 事务内先以条件 UPDATE 消费注册 OTP，防止同一已验证 OTP 并发注册多个账号。
    const claimed = await v2Execute(connection, claimRegistrationOtpSql, otpBinds, false);
    if (claimed === 0) v2Unprocessable('请先完成验证码校验');
    if (claimed !== 1) v2ServerError();
    const inserted = await v2Execute(
      connection,
      `
      INSERT INTO n_users (
        user_id,
        email,
        username,
        password_hash,
        display_name,
        bio,
        location,
        phone,
        birth_date,
        email_verified_at,
        status
      ) VALUES (
        :user_id,
        :email,
        :username,
        :password_hash,
        :display_name,
        :bio,
        :location,
        :phone,
        CASE WHEN :birth_date IS NULL THEN NULL ELSE TO_DATE(:birth_date, 'YYYY-MM-DD') END,
        CURRENT_TIMESTAMP,
        'active'
      )
      `,
      {
        user_id: userId,
        email: payload.email,
        username: payload.username,
        password_hash: passwordHash,
        display_name: payload.display_name,
        bio: payload.bio || null,
        location: payload.location || null,
        phone: payload.phone || null,
        birth_date: payload.birth_date || null
      }, false
    );
    if (inserted !== 1) v2ServerError();
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    // ORA-00001（唯一键冲突）：二次核对邮箱/用户名占用后转为 409，避免吞掉其他唯一索引异常。
    if (typeof error === 'object' && error !== null && 'errorNum' in error && error.errorNum === 1 &&
        v2Number((await v2One(connection, registrationExistsSql, identity))?.TOTAL) > 0) {
      v2Conflict('邮箱或用户名已被注册');
    }
    throw error;
  }

  return v2Ok(
    {
      user: await v2RequireSelfUser(connection, userId)
    },
    'registration success'
  );
}

/**
 * 账号密码主登录入口（支持邮箱或用户名）。
 * 若命中的账号处于 `suspended` 且停用态，先尝试按需恢复已到期的临时封禁再重新查询状态，
 * bcrypt 密码校验通过后统一交由 `v2CompletePrimaryLogin` 处理 2FA 分流与会话签发。
 */
export async function v2Login(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2LoginData>> {
  const body = await v2Body(event);
  const payload: V2LoginPayload = {
    account: v2RequiredString(body, 'account'),
    password: v2RequiredString(body, 'password'),
    remember_me: body.remember_me === true
  };

  const lookup = () => v2One(
    connection,
    `
    SELECT user_id, username, password_hash, status, is_active
    FROM n_users
    WHERE email = :account OR username = :account
    FETCH FIRST 1 ROWS ONLY
    `,
    { account: payload.account }
  );
  let row = await lookup();
  if (row?.STATUS === 'suspended' && v2Number(row.IS_ACTIVE) === 0) {
    await restoreExpiredBan(connection, v2Number(row.USER_ID));
    row = await lookup();
  }
  if (!row) v2Unauthorized('账号或密码错误');
  if (
    v2Number(row.IS_ACTIVE) !== 1 ||
    v2String(row.STATUS) !== 'active'
  ) {
    v2Forbidden('账号不可用');
  }

  const verifiedPasswordHash = v2String(row.PASSWORD_HASH);
  const matched = await bcrypt.compare(payload.password, verifiedPasswordHash);
  if (!matched) v2Unauthorized('账号或密码错误');

  return v2CompletePrimaryLogin(event, connection, {
    userId: v2Number(row.USER_ID), username: v2String(row.USERNAME),
    account: payload.account, rememberMe: payload.remember_me ?? false, passwordHash: verifiedPasswordHash,
  });
}

/**
 * 外部凭证（如 OAuth / Passkey 等）已校验通过后的登录收敛入口。
 * 与密码登录共享到期解封检查、账号状态门禁及 2FA/会话签发后续流程。
 */
export async function v2LoginAfterVerifiedCredential(
  event: H3Event,
  connection: oracledb.Connection,
  userId: number,
  rememberMe: boolean,
): Promise<V2Response<V2LoginData>> {
  const lookup = () => v2One(connection,
    'SELECT user_id, username, password_hash, status, is_active FROM n_users WHERE user_id = :user_id',
    { user_id: userId });
  let row = await lookup();
  if (row?.STATUS === 'suspended' && v2Number(row.IS_ACTIVE) === 0) {
    await restoreExpiredBan(connection, userId);
    row = await lookup();
  }
  if (!row) v2Unauthorized();
  if (v2Number(row.IS_ACTIVE) !== 1 || v2String(row.STATUS) !== 'active') v2Forbidden('账号不可用');
  const username = v2String(row.USERNAME);
  return v2CompletePrimaryLogin(event, connection, {
    userId, username, account: username, rememberMe, passwordHash: v2String(row.PASSWORD_HASH),
  });
}

/**
 * 主认证完成后的 2FA 分流与会话签发编排：
 * - 若账号启用了 2FA：优先校验受信设备 Cookie 并直接签发会话；无效或缺失时创建 5 分钟 2FA 挑战；
 * - 未启用 2FA：直接签发登录会话与令牌。
 */
async function v2CompletePrimaryLogin(
  event: H3Event,
  connection: oracledb.Connection,
  { userId, username, account, rememberMe, passwordHash }: {
    userId: number; username: string; account: string; rememberMe: boolean; passwordHash: string;
  },
): Promise<V2Response<V2LoginData>> {

  await v2EnsureTwoFactorSchema(connection);
  const twoFactorRow = await v2One(
    connection,
    `
    SELECT NVL(us.two_factor_enabled, 0) AS two_factor_enabled,
           tf.enabled_at
    FROM n_users u
    LEFT JOIN n_user_settings us ON us.user_id = u.user_id
    LEFT JOIN n_user_two_factor_secrets tf
      ON tf.user_id = u.user_id
    WHERE u.user_id = :user_id
    `,
    { user_id: userId }
  );
  if (
    v2Boolean(twoFactorRow?.TWO_FACTOR_ENABLED) &&
    twoFactorRow?.ENABLED_AT
  ) {
    const deviceKey = v2TrustedDeviceKey(event);
    if (deviceKey) {
      // 受信设备验证命中则跳过 2FA 挑战直接签发会话；仅当设备失效/吊销哨兵时静默降级至挑战流程。
      try {
        const session = await v2IssueLoginSession(
          event, connection, userId, username, passwordHash, {
            beforeSession: () => v2ClaimTrustedDevice(event, connection, userId, deviceKey)
          }
        );
        return v2Ok(session, 'login success');
      } catch (error) {
        if (error !== TRUSTED_DEVICE_UNAVAILABLE) throw error;
      }
    }

    return v2Ok(
      await v2CreateTwoFactorChallenge(
        event,
        connection,
        userId,
        account,
        rememberMe,
        passwordHash
      ),
      'two factor required'
    );
  }

  return v2Ok(
    await v2IssueLoginSession(event, connection, userId, username, passwordHash),
    'login success'
  );
}

/**
 * 完成双因素认证挑战并正式签发登录会话。
 * 校验挑战未过期、未消费且请求设备指纹与发起挑战时一致；
 * 在会话写入同一事务内锁定 2FA 密钥防并发关闭、原子标记挑战已消费与恢复码已使用，并按需持久化受信设备 Cookie。
 */
export async function v2CompleteTwoFactorLogin(
  event: H3Event,
  connection: oracledb.Connection,
  challengeId?: string
): Promise<V2Response<V2LoginData>> {
  const body = await v2Body(event);
  const normalizedChallengeId =
    challengeId || v2RequiredString(body, 'challenge_id');
  const code = v2RequiredString(body, 'code');
  await v2EnsureTwoFactorSchema(connection);

  const row = await v2One(
    connection,
    `
    SELECT c.challenge_id,
           c.user_id,
           c.remember_me,
           c.device_info,
           c.device_fingerprint,
           c.ip_address,
           c.user_agent,
           u.username, u.password_hash
    FROM n_auth_two_factor_challenges c
    JOIN n_users u ON u.user_id = c.user_id
    WHERE c.challenge_id = :challenge_id
      AND c.expires_at > CURRENT_TIMESTAMP
      AND c.consumed_at IS NULL
      AND u.is_active = 1
      AND u.status = 'active'
    `,
    { challenge_id: normalizedChallengeId }
  );
  if (!row || (v2String(row.DEVICE_FINGERPRINT) || 'unknown') !== v2RequestDeviceFingerprint(event)) {
    v2Unauthorized(TWO_FACTOR_CHALLENGE_EXPIRED);
  }

  const userId = v2Number(row.USER_ID);
  const verifiedPasswordHash = v2String(row.PASSWORD_HASH);
  const {secret, recoveryId} = await v2VerifyTwoFactorCode(connection, userId, code);
  const trustedDevice = v2Boolean(row.REMEMBER_ME)
    ? await v2PrepareTrustedDevice(connection, row)
    : undefined;
  const session = await v2IssueLoginSession(
    event,
    connection,
    userId,
    v2String(row.USERNAME),
    verifiedPasswordHash,
    {
      staleMessage: TWO_FACTOR_CHALLENGE_EXPIRED,
      beforeSession: async () => {
        // 同一事务内串行锁定 2FA 密钥未变、单次消费挑战、核销恢复码与记录受信设备，防并发重放。
        await v2LockVerifiedLoginFactor(connection, userId, secret);
        const consumed = await v2Execute(connection, `
          UPDATE n_auth_two_factor_challenges SET consumed_at = CURRENT_TIMESTAMP
          WHERE challenge_id = :challenge_id AND user_id = :user_id
            AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP
          `, { challenge_id: normalizedChallengeId, user_id: userId }, false);
        if (consumed === 0) v2Unauthorized(TWO_FACTOR_CHALLENGE_EXPIRED);
        if (consumed !== 1) v2ServerError();
        if (recoveryId !== undefined) {
          const updated = await v2Execute(connection, `
            UPDATE n_user_two_factor_recovery_codes SET used_at = CURRENT_TIMESTAMP
            WHERE recovery_code_id = :recovery_code_id AND user_id = :user_id AND used_at IS NULL
            `, { recovery_code_id: recoveryId, user_id: userId }, false);
          if (updated === 0) v2Unauthorized(TWO_FACTOR_CHALLENGE_EXPIRED);
          if (updated !== 1) v2ServerError();
        }
        await trustedDevice?.write();
      }
    }
  );
  if (trustedDevice) {
    setCookie(event, TRUSTED_DEVICE_COOKIE, trustedDevice.proof, {
      path: '/',
      httpOnly: true,
      secure: v2CookieSecure(),
      sameSite: 'lax',
      maxAge: TWO_FACTOR_TRUSTED_DEVICE_DAYS * 86400
    });
  }
  return v2Ok(session, 'login success');
}

/**
 * 刷新当前会话的 Access/Refresh 令牌对（带 Refresh Token 轮换）。
 * 核验 JWT 与数据库存活会话后，使用匹配 `old_refresh_token_hash` 的条件 UPDATE 原子轮换新哈希与新 `access_jti`，
 * 若受影响行数非 1（令牌已被并发轮换或会话已吊销）则立即拒绝 401，防止旧 Refresh Token 重放。
 */
export async function v2RefreshCurrentToken(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2TokenData>> {
  const refreshToken = await readRefreshCredential(event);
  if (!refreshToken) v2Unauthorized();
  const payload = v2VerifyRefreshToken(refreshToken);
  if (!payload?.sessionId) v2Unauthorized();

  const row = await v2One(
    connection,
    `
    SELECT session_id, user_id
    FROM n_auth_sessions
    WHERE session_id = :session_id
      AND user_id = :user_id
      AND refresh_token_hash = :refresh_token_hash
      AND revoked_at IS NULL
      AND refresh_token_expires_at > CURRENT_TIMESTAMP
      AND ${ACTIVE_SESSION_ACCOUNT_SQL}
    `,
    {
      session_id: payload.sessionId,
      user_id: payload.userId,
      refresh_token_hash: v2HashToken(refreshToken)
    }
  ).catch(() => v2ServerError());
  if (!row) v2Unauthorized();

  const accessJti = crypto.randomUUID();
  const accessExpiresAt = new Date(
    Date.now() + v2AccessExpiresSeconds() * 1000
  );
  const refreshExpiresAt = new Date(
    Date.now() + v2RefreshExpiresSeconds() * 1000
  );
  const tokenPayload = {
    userId: payload.userId,
    userName: payload.userName,
    sessionId: payload.sessionId
  };
  const newAccessToken = v2SignAccessToken(
    tokenPayload,
    accessJti
  );
  const newRefreshToken = v2SignRefreshToken(tokenPayload);

  const rotated = await v2Execute(
    connection,
    `
    UPDATE n_auth_sessions
    SET access_jti = :access_jti,
        refresh_token_hash = :refresh_token_hash,
        access_token_expires_at = :access_token_expires_at,
        refresh_token_expires_at = :refresh_token_expires_at,
        last_refresh_at = CURRENT_TIMESTAMP,
        last_accessed_at = CURRENT_TIMESTAMP
    WHERE session_id = :session_id
      AND user_id = :user_id
      AND refresh_token_hash = :old_refresh_token_hash
      AND revoked_at IS NULL
      AND refresh_token_expires_at > CURRENT_TIMESTAMP
      AND ${ACTIVE_SESSION_ACCOUNT_SQL}
    `,
    {
      access_jti: accessJti,
      refresh_token_hash: v2HashToken(newRefreshToken),
      access_token_expires_at: accessExpiresAt,
      refresh_token_expires_at: refreshExpiresAt,
      session_id: payload.sessionId,
      user_id: payload.userId,
      old_refresh_token_hash: v2HashToken(refreshToken)
    }
  ).catch(() => v2ServerError());
  if (rotated !== 1) v2Unauthorized();

  v2SetAuthCookies(event, newAccessToken, newRefreshToken);

  return v2Ok(
    buildV2TokenData({
      sessionId: payload.sessionId,
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      accessExpiresAt,
      refreshExpiresAt
    })
  );
}

/**
 * 退出当前登录会话（公开路由，不依赖鉴权中间件）。
 * 优先解析 Refresh 凭证、其次回退至 Access Cookie 或 Bearer Token，定位对应数据库会话并标记 `revoked_at`，
 * 无论令牌是否仍有效最终均清除客户端认证 Cookie。
 */
export async function v2LogoutCurrent(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<null>> {
  // This public route does not receive middleware auth context. Resolve the
  // supplied credential here, preserving Cookie precedence for browser clients.
  const refreshToken = await readRefreshCredential(event);
  const accessToken = getCookie(event, 'access_token') ||
    getHeader(event, 'authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const auth = refreshToken
    ? v2VerifyRefreshToken(refreshToken)
    : accessToken ? v2VerifyAccessToken(accessToken) : null;

  if (auth?.sessionId &&
      (refreshToken ? auth.type === 'refresh' : auth.type === 'access' && auth.jti)) {
    await v2Execute(
      connection,
      `
      UPDATE n_auth_sessions
      SET revoked_at = CURRENT_TIMESTAMP
      WHERE session_id = :session_id
        AND user_id = :user_id
        AND revoked_at IS NULL
        AND ${refreshToken
          ? 'refresh_token_hash = :refresh_token_hash'
          : 'access_jti = :access_jti'}
      `,
      {
        session_id: auth.sessionId,
        user_id: auth.userId,
        ...(refreshToken
          ? { refresh_token_hash: v2HashToken(refreshToken) }
          : { access_jti: auth.jti })
      }
    ).catch(() => v2ServerError());
  }
  v2ClearAuthCookies(event);
  return v2Null('logout success');
}

/**
 * 通过邮箱 OTP 重置账号登录密码。
 * 验证未过期 OTP 后，在单一显式事务中同时完成：
 * 1. 将 OTP 哈希置为 `'!consumed!'` 且立即过期防重放；
 * 2. 更新 `n_users.password_hash`；
 * 3. 级联吊销该用户所有在线会话、未消费 2FA 挑战与受信设备。
 */
export async function v2PasswordReset(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<null>> {
  const body = await v2Body(event);
  const payload: V2PasswordResetPayload = {
    email: v2RequiredString(body, 'email'),
    verification_id: v2RequiredString(
      body,
      'verification_id'
    ),
    code: v2RequiredString(body, 'code'),
    new_password: v2RequiredString(body, 'new_password')
  };
  v2RequireNewPassword(payload.new_password);
  const otp = await v2One(connection, `
    SELECT verification_code_hash
    FROM n_auth_otp_events
    WHERE account = :account AND otp_type = :otp_type
      AND verification_id = :verification_id AND expires_at > CURRENT_TIMESTAMP
    ORDER BY created_at DESC FETCH FIRST 1 ROWS ONLY
    `, {account: payload.email, otp_type: 'password_reset', verification_id: payload.verification_id});
  if (!otp) v2BadRequest('验证码不存在或已过期');
  await requireOtpAttempt(event, payload.verification_id);
  const codeHash = v2String(otp.VERIFICATION_CODE_HASH);
  if (!await bcrypt.compare(payload.code, codeHash)) v2Unauthorized('验证码错误');
  const passwordHash = await bcrypt.hash(payload.new_password, 10);

  try {
    const claimed = await v2Execute(connection, `
      UPDATE n_auth_otp_events SET verified_at = CURRENT_TIMESTAMP, expires_at = CURRENT_TIMESTAMP,
        verification_code_hash = '!consumed!'
      WHERE account = :account AND otp_type = 'password_reset'
        AND verification_id = :verification_id AND verification_code_hash = :code_hash
        AND expires_at > CURRENT_TIMESTAMP
      `, {account: payload.email, verification_id: payload.verification_id, code_hash: codeHash}, false);
    if (claimed === 0) v2BadRequest('验证码不存在或已过期');
    if (claimed !== 1) v2ServerError();
    const updated = await v2Execute(connection, `
      UPDATE n_users SET password_hash = :password_hash WHERE email = :email
      `, {password_hash: passwordHash, email: payload.email}, false);
    if (updated === 0) v2NotFound('用户不存在');
    if (updated !== 1) v2ServerError();
    await v2Execute(connection, `
      UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP
      WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND revoked_at IS NULL
      `, {email: payload.email}, false);
    await v2Execute(connection, `
      UPDATE n_auth_two_factor_challenges SET consumed_at = CURRENT_TIMESTAMP
      WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND consumed_at IS NULL
      `, {email: payload.email}, false);
    await v2Execute(connection, `
      UPDATE n_user_two_factor_trusted_devices SET revoked_at = CURRENT_TIMESTAMP
      WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND revoked_at IS NULL
      `, {email: payload.email}, false);
    await connection.commit();
  } catch (error) {
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
  return v2Null('password reset success');
}

// 分页查询当前用户全部未吊销在线会话的窗口 SQL，同时返回总会话数 `total` 与按最近访问时间倒序切片结果。
const sessionListSql = `WITH eligible AS (
  SELECT session_id, device_info, ip_address, last_accessed_at, created_at,
         ROW_NUMBER() OVER (ORDER BY last_accessed_at DESC, session_id ASC) AS rn
  FROM n_auth_sessions
  WHERE user_id = :user_id AND revoked_at IS NULL
)
SELECT t.total, e.session_id, e.device_info, e.ip_address, e.last_accessed_at, e.created_at
FROM (SELECT COUNT(*) AS total FROM eligible) t
LEFT JOIN eligible e ON e.rn BETWEEN :start_row AND :end_row
ORDER BY e.rn`;

/** 分页列出当前登录用户的全部活跃设备会话，并标记 `is_current` 标识当前请求所在会话。 */
export async function v2ListSessions(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2SessionItem[]>> {
  const auth = v2Auth(event);
  const pageState = v2Page(event);
  const page = pageState.page;
  const pageSize = pageState.page_size;
  const rows = await v2Rows(connection, sessionListSql, {
    user_id: auth.userId,
    start_row: pageState.start,
    end_row: pageState.end
  });
  const total = v2Number(rows[0]?.TOTAL);
  return v2Ok(
    rows.filter(row => row.SESSION_ID != null).map(row => ({
      session_id: v2String(row.SESSION_ID),
      device_info: v2String(row.DEVICE_INFO),
      ip_address: v2String(row.IP_ADDRESS),
      last_accessed_at:
        v2DateString(row.LAST_ACCESSED_AT) || '',
      created_at: v2DateString(row.CREATED_AT) || '',
      is_current:
        v2String(row.SESSION_ID) === auth.sessionId
    })),
    'success',
    {
      page,
      page_size: pageSize,
      total,
      has_next: page * pageSize < total
    }
  );
}

/** 执行会话吊销 SQL 并将底层数据库异常统一折叠为 500。 */
async function v2ExecuteSessionRevocation(
  connection: oracledb.Connection,
  sql: string,
  binds: oracledb.BindParameters
): Promise<number> {
  try { return await v2Execute(connection, sql, binds); }
  catch { v2ServerError(); }
}

/** 吊销当前用户指定的单个活跃会话；若被吊销的正是当前会话则同步清除认证 Cookie。 */
export async function v2RevokeSession(
  event: H3Event,
  connection: oracledb.Connection,
  sessionId: string
): Promise<V2Response<null>> {
  const auth = v2Auth(event);
  const updated = await v2ExecuteSessionRevocation(
    connection,
    `
    UPDATE n_auth_sessions
    SET revoked_at = CURRENT_TIMESTAMP
    WHERE session_id = :session_id
      AND user_id = :user_id
      AND revoked_at IS NULL
    `,
    { session_id: sessionId, user_id: auth.userId }
  );
  if (updated === 0) v2NotFound('会话不存在');
  if (sessionId === auth.sessionId)
    v2ClearAuthCookies(event);
  return v2Null('session revoked');
}

/** 批量吊销当前用户除当前会话以外的全部其他设备会话，返回实际吊销数量。 */
export async function v2RevokeOtherSessions(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<{ revoked_count: number }>> {
  const auth = v2Auth(event);
  const count = await v2ExecuteSessionRevocation(
    connection,
    `
    UPDATE n_auth_sessions
    SET revoked_at = CURRENT_TIMESTAMP
    WHERE user_id = :user_id
      AND session_id != :session_id
      AND revoked_at IS NULL
    `,
    {
      user_id: auth.userId,
      session_id: auth.sessionId || ''
    }
  );
  return v2Ok(
    { revoked_count: count },
    'other sessions revoked'
  );
}

/** 从当前请求的 Cookie 中读取 `refresh_token` 原值，不存在时返回 null。 */
export function v2CurrentRefreshToken(
  event: H3Event
): string | null {
  return getCookie(event, 'refresh_token') ?? null;
}

/** 验证并解析 Refresh Token 中的 `sessionId`，无效令牌返回 null。 */
export function v2SessionIdFromRefresh(
  refreshToken: string
): string | null {
  return (
    v2VerifyRefreshToken(refreshToken)?.sessionId ?? null
  );
}
