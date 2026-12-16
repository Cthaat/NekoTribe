/**
 * 用户身份认证前端服务层。
 *
 * 职责与核心流程：
 * - 统一封装密码登录、Passkey 通行密钥登录、GitHub OAuth 登录、2FA 二步确认、注册、OTP 收发/核验、令牌刷新、密码重置与登出；
 * - 负责前端表单 ViewModel 到 v2 API 载荷的字段转换，并在消费响应前一律通过 `auth-response.ts` 严格校验结构与语义；
 * - 复用 `users.ts` 的 `mapCurrentUser` 输出已登录用户信息，区分“直通登录结果”与“待完成 2FA 挑战”两种分支。
 */
import {
  v2CreateOtp as apiCreateOtp,
  v2CompleteTwoFactorLogin as apiCompleteTwoFactorLogin,
  v2Login as apiLogin,
  v2LogoutCurrent,
  v2PasswordReset as apiPasswordReset,
  v2RefreshCurrentToken as apiRefreshCurrentToken,
  v2Register as apiRegister,
  v2VerifyOtp as apiVerifyOtp
} from '@/api/v2/auth';
import { authenticatePasskey } from '@/api/v2/passkeys';
import { authenticateGitHub } from '@/api/v2/github-oauth';
import type {
  V2AuthOtpPayload,
  V2AuthOtpVerificationPayload,
  V2LoginData,
  V2LoginPayload,
  V2PasswordResetPayload,
  V2RegistrationPayload,
  V2TokenData
} from '@/types/v2';
import type {
  AuthOtpFormVM,
  AuthOtpVerificationFormVM,
  AuthOtpVerificationVM,
  AuthOtpVM,
  AuthSessionVM,
  LoginFormVM,
  LoginResultVM,
  LoginVM,
  PasswordResetFormVM,
  RegistrationFormVM,
  TwoFactorLoginChallengeVM,
  TwoFactorLoginFormVM
} from '@/types/auth';
import { mapCurrentUser } from './users';
import { decodeAuthSession, decodeAuthOtp, decodeOtpVerification, invalidAuthResponse, validateLoginResponse, validateRegistrationResponse } from './auth-response';

// 透传当前会话登出 API，供 Store 与页面直接调用
export {
  v2LogoutCurrent
};

/** 将 OTP 发送表单映射为 v2 验证码申请载荷。 */
function mapOtpForm(form: AuthOtpFormVM): V2AuthOtpPayload {
  return {
    account: form.account,
    type: form.type,
    channel: form.channel
  };
}

/** 将 OTP 核验表单映射为 v2 验证码核验载荷。 */
function mapVerifyOtpForm(
  form: AuthOtpVerificationFormVM
): V2AuthOtpVerificationPayload {
  return {
    account: form.account,
    type: form.type,
    verification_id: form.verificationId,
    code: form.code
  };
}

/** 将注册表单视图模型映射为 v2 注册接口请求体。 */
function mapRegistrationForm(
  form: RegistrationFormVM
): V2RegistrationPayload {
  return {
    email: form.email,
    username: form.username,
    password: form.password,
    confirm_password: form.confirmPassword,
    display_name: form.displayName,
    bio: form.bio,
    location: form.location,
    phone: form.phone,
    birth_date: form.birthDate,
    verification_id: form.verificationId,
    agree_to_terms: form.agreeToTerms
  };
}

/** 将账号密码登录表单映射为 v2 登录载荷。 */
function mapLoginForm(form: LoginFormVM): V2LoginPayload {
  return {
    account: form.account,
    password: form.password,
    remember_me: form.rememberMe
  };
}

/** 通过严格响应校验器解码会话元信息（不含明文令牌）。 */
function mapSession(dto: V2TokenData): AuthSessionVM {
  return decodeAuthSession(dto);
}

/** 将非 2FA 挑战的登录响应映射为完整用户资料与会话对象，任何映射异常统一折叠为认证响应错误。 */
function mapLogin(dto: V2LoginData): LoginVM {
  if ('two_factor_required' in dto && dto.two_factor_required) {
    throw new Error('two-factor challenge cannot be mapped as login');
  }
  try {
    return { user: mapCurrentUser(dto.user), tokens: mapSession(dto.tokens) };
  } catch {
    throw invalidAuthResponse();
  }
}

/** 若后端要求二步验证，提取 2FA 挑战上下文；否则返回 `null` 交由常规登录映射处理。 */
function mapTwoFactorChallenge(
  dto: V2LoginData
): TwoFactorLoginChallengeVM | null {
  if ('two_factor_required' in dto && dto.two_factor_required) {
    return {
      twoFactorRequired: true,
      challengeId: dto.challenge_id,
      account: dto.account,
      expiresAt: dto.expires_at
    };
  }
  return null;
}

/** 将找回密码表单映射为 v2 重置密码载荷。 */
function mapPasswordResetForm(
  form: PasswordResetFormVM
): V2PasswordResetPayload {
  return {
    email: form.email,
    verification_id: form.verificationId,
    code: form.code,
    new_password: form.newPassword
  };
}

/** 发送邮箱/手机一次性验证码（OTP），并校验回执中的目标账号与有效期。 */
export async function v2CreateOtp(
  form: AuthOtpFormVM
): Promise<AuthOtpVM> {
  const payload = mapOtpForm(form);
  return decodeAuthOtp(await apiCreateOtp(payload), payload.account);
}

/** 核验用户输入的一次性验证码，并返回经严格验证的核验回执。 */
export async function v2VerifyOtp(
  form: AuthOtpVerificationFormVM
): Promise<AuthOtpVerificationVM> {
  const payload = mapVerifyOtpForm(form);
  return decodeOtpVerification(await apiVerifyOtp(payload), payload.account);
}

/** 提交用户注册信息，核验返回用户与表单邮箱/用户名一致后映射为当前用户视图模型。 */
export async function v2Register(
  form: RegistrationFormVM
): Promise<{ user: LoginVM['user'] }> {
  const payload = mapRegistrationForm(form);
  const result = await apiRegister(payload);
  validateRegistrationResponse(result, payload.email, payload.username);
  try { return { user: mapCurrentUser(result.user) }; }
  catch { throw invalidAuthResponse(); }
}

/** 执行账号密码登录；根据后端策略返回 2FA 挑战对象或已完成登录的用户与会话信息。 */
export async function v2Login(
  form: LoginFormVM
): Promise<LoginResultVM> {
  const result = await apiLogin(mapLoginForm(form));
  validateLoginResponse(result);
  return mapTwoFactorChallenge(result) ?? mapLogin(result);
}

/** 使用 WebAuthn Passkey 登录，传入 `current` 回调用于在页面切换时中止过期凭据校验。 */
export async function v2LoginWithPasskey(rememberMe: boolean, current: () => boolean): Promise<LoginResultVM> {
  const result = await authenticatePasskey(rememberMe, current);
  validateLoginResponse(result);
  return mapTwoFactorChallenge(result) ?? mapLogin(result);
}

/** 通过 GitHub OAuth 授权完成登录，兼容后续触发 2FA 挑战的统一结果结构。 */
export async function v2LoginWithGitHub(client: Parameters<typeof authenticateGitHub>[0], rememberMe: boolean): Promise<LoginResultVM> {
  const result = await authenticateGitHub(client, rememberMe);
  validateLoginResponse(result);
  return mapTwoFactorChallenge(result) ?? mapLogin(result);
}

/** 提交 2FA 挑战 ID 与验证码完成登录，强制断言响应不再返回二次挑战。 */
export async function v2CompleteTwoFactorLogin(
  form: TwoFactorLoginFormVM
): Promise<LoginVM> {
  const result = await apiCompleteTwoFactorLogin(
    form.challengeId,
    {
      challenge_id: form.challengeId,
      code: form.code
    }
  );
  validateLoginResponse(result, true);
  return mapLogin(result);
}

/** 基于当前 HttpOnly 刷新凭据换取新的会话元信息（由 `usePreferenceStore.refreshAccessToken` 串行调用）。 */
export async function v2RefreshCurrentToken(): Promise<AuthSessionVM> {
  return mapSession(await apiRefreshCurrentToken());
}

/** 提交验证码与新密码完成账号密码重置。 */
export async function v2PasswordReset(
  form: PasswordResetFormVM
): Promise<void> {
  await apiPasswordReset(mapPasswordResetForm(form));
}
