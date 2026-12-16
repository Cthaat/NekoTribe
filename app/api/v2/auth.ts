// 认证与会话管理 V2 API 客户端：覆盖 OTP 申请/校验、账号注册、密码与两步登录、令牌续期、登出、密码重置及多端会话管理。
// 登录、2FA 完成、刷新令牌与登出均通过 authMutation 进入认证队列串行化，防止多请求并发竞争。
import { authMutation } from './auth-mutation';
import {
  toV2PagedResult,
  v2Request,
  v2RequestData
} from './client';
import type {
  V2AuthOtpData,
  V2AuthOtpPayload,
  V2AuthOtpVerificationData,
  V2AuthOtpVerificationPayload,
  V2LoginData,
  V2LoginPayload,
  V2PagedResult,
  V2PasswordResetPayload,
  V2RegistrationPayload,
  V2SessionItem,
  V2SelfUser,
  V2TwoFactorLoginPayload,
  V2TokenData
} from '@/types/v2';

// 申请发送一次性邮箱验证码（OTP）
export async function v2CreateOtp(
  payload: V2AuthOtpPayload
): Promise<V2AuthOtpData> {
  return await v2RequestData<V2AuthOtpData, V2AuthOtpPayload>(
    '/api/v2/auth/otp',
    {
      method: 'POST',
      body: payload
    }
  );
}

// 校验 OTP 验证码以换取后续注册/重置凭证
export async function v2VerifyOtp(
  payload: V2AuthOtpVerificationPayload
): Promise<V2AuthOtpVerificationData> {
  return await v2RequestData<
    V2AuthOtpVerificationData,
    V2AuthOtpVerificationPayload
  >('/api/v2/auth/otp/verification', {
    method: 'POST',
    body: payload
  });
}

// 提交新用户注册信息并返回创建后的用户资料
export async function v2Register(
  payload: V2RegistrationPayload
): Promise<{ user: V2SelfUser }> {
  return await v2RequestData<
    {
      user: V2SelfUser;
    },
    V2RegistrationPayload
  >('/api/v2/auth/registration', {
    method: 'POST',
    body: payload
  });
}

// 密码登录：浅拷贝请求体并标记为身份切换变更，避免外部响应式对象在排队期间被篡改
export async function v2Login(
  payload: V2LoginPayload
): Promise<V2LoginData> {
  const body = { ...payload };
  return await authMutation(() => v2RequestData<V2LoginData, V2LoginPayload>(
    '/api/v2/auth/tokens',
    {
      method: 'POST',
      body
    }
  ), true);
}

// 提交两步验证挑战以完成登录，按身份切换排入认证队列
export async function v2CompleteTwoFactorLogin(
  challengeId: string,
  payload: V2TwoFactorLoginPayload
): Promise<V2LoginData> {
  const body = { ...payload };
  return await authMutation(() => v2RequestData<
    V2LoginData,
    V2TwoFactorLoginPayload
  >(`/api/v2/auth/two-factor/challenges/${challengeId}`, {
    method: 'POST',
    body
  }), true);
}

// 续期当前访问令牌（同身份串行队列，不触发身份切换失效）
export async function v2RefreshCurrentToken(): Promise<V2TokenData> {
  return await authMutation(() => v2RequestData<V2TokenData>(
    '/api/v2/auth/tokens/current',
    {
      method: 'PATCH'
    }
  ));
}

// 注销当前会话令牌，标记为身份切换以阻断旧身份未决写操作
export async function v2LogoutCurrent(): Promise<void> {
  await authMutation(() => v2RequestData<null>('/api/v2/auth/tokens/current', {
    method: 'DELETE'
  }), true);
}

// 使用验证凭证重置账号密码
export async function v2PasswordReset(
  payload: V2PasswordResetPayload
): Promise<void> {
  await v2RequestData<null, V2PasswordResetPayload>(
    '/api/v2/auth/password-reset',
    {
      method: 'POST',
      body: payload
    }
  );
}

// 分页查询当前账号在各设备上的活跃会话列表
export async function v2ListSessions(query: {
  page?: number;
  page_size?: number;
} = {}): Promise<V2PagedResult<V2SessionItem>> {
  const response = await v2Request<
    V2SessionItem[],
    undefined,
    typeof query
  >('/api/v2/auth/sessions', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 吊销指定会话 ID 对应的登录设备
export async function v2RevokeSession(
  sessionId: string
): Promise<void> {
  await v2RequestData<null>(`/api/v2/auth/sessions/${sessionId}`, {
    method: 'DELETE'
  });
}

// 一次性吊销除当前会话外的全部其他设备会话，返回被吊销数量
export async function v2RevokeOtherSessions(): Promise<{
  revoked_count: number;
}> {
  return await v2RequestData<{
    revoked_count: number;
  }>('/api/v2/auth/sessions/others', {
    method: 'DELETE'
  });
}

