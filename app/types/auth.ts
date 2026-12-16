/**
 * 认证流程前端视图模型与表单契约定义。
 * 覆盖 OTP 验证码发送/核验、注册、常规登录、2FA 登录二次挑战、密码重置及吊销其他设备会话。
 * 上游对接认证服务层将 `v2.ts` 协议字段映射为驼峰模型，下游供登录/注册/找回密码页面与认证 Store 使用。
 */
import type {
  V2AuthOtpChannel,
  V2AuthOtpType
} from './v2';
import type { CurrentUserVM } from './users';

/** 请求发送一次性验证码（OTP）的表单载荷，支持按业务场景与投递通道区分。 */
export interface AuthOtpFormVM {
  account: string;
  type: V2AuthOtpType;
  channel: V2AuthOtpChannel;
}

/** 发送 OTP 成功后返回的校验回执，后续核验与注册/改密流程需回传 `verificationId`。 */
export interface AuthOtpVM {
  account: string;
  verificationId: string;
  expiresAt: string;
}

/** 核验 OTP 验证码的提交表单。 */
export interface AuthOtpVerificationFormVM {
  account: string;
  type: V2AuthOtpType;
  verificationId: string;
  code: string;
}

/** OTP 验证码核验结果。 */
export interface AuthOtpVerificationVM {
  account: string;
  verified: boolean;
  verifiedAt: string;
}

/** 新用户注册提交表单；`verificationId` 必须来自已通过核验的注册 OTP 会话。 */
export interface RegistrationFormVM {
  email: string;
  username: string;
  password: string;
  confirmPassword: string;
  displayName: string;
  bio?: string;
  location?: string;
  phone?: string;
  birthDate?: string;
  verificationId: string;
  agreeToTerms: boolean;
}

/** 账号密码登录表单；`account` 可为用户名或邮箱。 */
export interface LoginFormVM {
  account: string;
  password: string;
  rememberMe?: boolean;
}

/** 登录或刷新成功后暴露给前端的会话元数据（不含原始令牌明文，仅包含会话 ID 与过期时间）。 */
export interface AuthSessionVM {
  sessionId: string;
  accessTokenExpiresAt: string;
  refreshTokenExpiresAt: string;
}

/** 直接登录成功返回结果，包含当前完整用户信息与会话元数据。 */
export interface LoginVM {
  user: CurrentUserVM;
  tokens: AuthSessionVM;
}

/** 当账号已启用 2FA 时，首步密码验证返回二次认证挑战而非登录态。 */
export interface TwoFactorLoginChallengeVM {
  /** 判别联合标记：固定为 true，用于调用方区分登录成功与 2FA 挑战分支。 */
  twoFactorRequired: true;
  challengeId: string;
  account: string;
  expiresAt: string;
}

/** 登录接口前端结果联合类型：通过 `'twoFactorRequired' in result` 区分是否需进入 2FA 校验步骤。 */
export type LoginResultVM = LoginVM | TwoFactorLoginChallengeVM;

/** 提交 2FA 登录挑战验证码（TOTP 或恢复码）的表单。 */
export interface TwoFactorLoginFormVM {
  challengeId: string;
  code: string;
}

/** 忘记密码重置表单，需关联密码重置 OTP 的 `verificationId` 与验证码。 */
export interface PasswordResetFormVM {
  email: string;
  verificationId: string;
  code: string;
  newPassword: string;
}

/** 吊销除当前会话外其他所有登录会话后的结果。 */
export interface RevokedOtherSessionsVM {
  revokedCount: number;
}
