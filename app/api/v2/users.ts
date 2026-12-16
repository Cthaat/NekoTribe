// 用户资料、安全设置、数据导出与社交关系 V2 API 客户端：覆盖个人资料与用量查询、即时数据导出、
// 邮箱变更/2FA/账号注销（委托独立严格解码器）、账号处罚声明与申诉、用户检索推荐、数据分析及关注操作。
import {
  toV2PagedResult,
  v2Request,
  v2RequestData
} from './client';
import type {
  V2AccountStatement,
  V2AccountDeletionData,
  V2AccountDeletionPayload,
  V2AvatarData,
  V2ChangeEmailData,
  V2ChangeEmailPayload,
  V2FollowUserData,
  V2PagedResult,
  V2PublicUser,
  V2SelfUser,
  V2StatementAppealData,
  V2StatementAppealPayload,
  V2StatementStatusData,
  V2TwoFactorConfirmData,
  V2TwoFactorConfirmPayload,
  V2TwoFactorDisablePayload,
  V2TwoFactorSetupData,
  V2TwoFactorSetupPayload,
  V2TwoFactorStatusData,
  V2UpdateSettingsPayload,
  V2UpdateStatementPayload,
  V2UpdateUserPayload,
  V2UserAnalytics,
  V2UserDailyAnalytics,
  V2UserSearchQuery,
  V2UserSettings
} from '@/types/v2';
import { decodeEmailChangeResponse } from './email-change-response';
import { currentSessionMutation } from './auth-mutation';
import { apiFetch } from '@/composables/useApi';
import { decodeSettingsResponse } from './settings-response';
import {
  decodeAccountDeletionResponse,
  decodeFactorConfirmResponse,
  decodeFactorDisableResponse,
  decodeFactorSetupResponse
} from './security-response';

// 当前账号的资源用量摘要（AI 配额窗口、媒体存储占用与 AI 会话数量）
export interface AccountUsage {
  ai_quota: { used_units: number | null; limit_units: number | null; window_seconds: number };
  media: { bytes: number; files: number };
  ai_history: { conversations: number };
}

export type AccountExportFormat = 'json' | 'markdown';

// --- 当前账号资料、用量、导出与安全中心 ---

// 获取当前账号的 AI 配额、媒体存储及历史会话统计
export function v2GetAccountUsage(signal?: AbortSignal) {
  return v2RequestData<AccountUsage>('/api/v2/users/me/usage', { signal });
}

// 即时下载当前账号数据导出文件（JSON 或 Markdown），禁用缓存与重定向以保护个人敏感数据
export function v2DownloadAccountExport(format: AccountExportFormat, signal?: AbortSignal) {
  return apiFetch<Blob, 'blob'>('/api/v2/users/me/export', {
    query: { format },
    responseType: 'blob',
    cache: 'no-store',
    redirect: 'error',
    signal
  });
}

// 获取当前登录用户的完整个人档案，并强校验信封状态及 user_id 合法性
export async function v2GetMe(): Promise<V2SelfUser> {
  const response = await v2Request<V2SelfUser>('/api/v2/users/me', {
    method: 'GET'
  });
  const data = response?.data;
  if (
    response?.code !== 200 || response.message !== 'success' ||
    response.meta !== null || !data ||
    !Number.isSafeInteger(data.user_id) || data.user_id <= 0
  ) {
    throw new Error('Invalid current user profile response');
  }
  return data;
}

// 更新当前用户的昵称、简介等基础资料
export async function v2PatchMe(
  payload: V2UpdateUserPayload
): Promise<V2SelfUser> {
  return await v2RequestData<
    V2SelfUser,
    V2UpdateUserPayload
  >('/api/v2/users/me', {
    method: 'PATCH',
    body: payload
  });
}

// 注销当前账号：浅拷贝提交体防外部变更，经 currentSessionMutation 绑定当前身份后以严格解码器确认注销回执
export async function v2DeleteMe(
  payload: V2AccountDeletionPayload
): Promise<V2AccountDeletionData> {
  const submitted = { ...payload };
  const response = await currentSessionMutation(() => v2Request<
    unknown,
    V2AccountDeletionPayload
  >('/api/v2/users/me', {
    method: 'DELETE',
    body: submitted
  }));
  return decodeAccountDeletionResponse(response);
}

// 变更绑定邮箱，并使用 decodeEmailChangeResponse 校验新邮箱与验证时间戳
export async function v2ChangeEmail(
  payload: V2ChangeEmailPayload
): Promise<V2ChangeEmailData> {
  const submitted = { ...payload };
  const response = await v2Request<
    unknown,
    V2ChangeEmailPayload
  >('/api/v2/users/me/email', {
    method: 'PATCH',
    body: submitted
  });
  return decodeEmailChangeResponse(response, submitted.new_email);
}

// 上传并替换当前用户头像图片
export async function v2UpdateAvatar(
  formData: FormData
): Promise<V2AvatarData> {
  return await v2RequestData<V2AvatarData, FormData>(
    '/api/v2/users/me/avatar',
    {
      method: 'PUT',
      body: formData
    }
  );
}

// 读取当前账号隐私、通知与 AI 情感分析配置并经 decodeSettingsResponse 严格解码
export async function v2GetSettings(): Promise<V2UserSettings> {
  return decodeSettingsResponse(await v2Request<unknown>(
    '/api/v2/users/me/settings',
    {
      method: 'GET'
    }
  ));
}

// 局部更新账号设置并严格校验持久化回执
export async function v2PatchSettings(
  payload: V2UpdateSettingsPayload
): Promise<V2UserSettings> {
  return decodeSettingsResponse(await v2Request<
    unknown,
    V2UpdateSettingsPayload
  >('/api/v2/users/me/settings', {
    method: 'PATCH',
    body: payload
  }));
}

// 初始化两步验证（TOTP）绑定流程，返回校验后的 Base32 密钥与 otpauth URI
export async function v2StartTwoFactorSetup(
  payload: V2TwoFactorSetupPayload
): Promise<V2TwoFactorSetupData> {
  const response = await v2Request<
    unknown,
    V2TwoFactorSetupPayload
  >('/api/v2/users/me/two-factor/setup', {
    method: 'POST',
    body: payload
  });
  return decodeFactorSetupResponse(response);
}

// 提交一次性动态码确认开启两步验证，返回校验后的 10 组恢复码
export async function v2ConfirmTwoFactorSetup(
  payload: V2TwoFactorConfirmPayload
): Promise<V2TwoFactorConfirmData> {
  const response = await v2Request<
    unknown,
    V2TwoFactorConfirmPayload
  >('/api/v2/users/me/two-factor/confirm', {
    method: 'POST',
    body: payload
  });
  return decodeFactorConfirmResponse(response);
}

// 关闭当前账号的两步验证并校验回执中的 enabled === false
export async function v2DisableTwoFactor(
  payload: V2TwoFactorDisablePayload
): Promise<V2TwoFactorStatusData> {
  const response = await v2Request<
    unknown,
    V2TwoFactorDisablePayload
  >('/api/v2/users/me/two-factor', {
    method: 'DELETE',
    body: payload
  });
  return decodeFactorDisableResponse(response);
}

// --- 账号审核通知声明与申诉 ---

// 分页查询当前账号收到的违规处罚/系统声明记录
export async function v2ListAccountStatements(
  query: {
    page?: number;
    page_size?: number;
    status?: string;
    type?: string;
  } = {}
): Promise<V2PagedResult<V2AccountStatement>> {
  const response = await v2Request<
    V2AccountStatement[],
    undefined,
    typeof query
  >('/api/v2/users/me/account-statements', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 标记确认或更新账号声明状态（绑定当前登录身份执行）
export async function v2PatchAccountStatement(
  statementId: number,
  payload: V2UpdateStatementPayload
): Promise<V2StatementStatusData> {
  return await currentSessionMutation(() => v2RequestData<
    V2StatementStatusData,
    V2UpdateStatementPayload
  >(`/api/v2/users/me/account-statements/${statementId}`, {
    method: 'PATCH',
    body: payload
  }));
}

// 针对某条账号处罚声明提交复核申诉（绑定当前登录身份执行）
export async function v2CreateStatementAppeal(
  statementId: number,
  payload: V2StatementAppealPayload
): Promise<V2StatementAppealData> {
  return await currentSessionMutation(() => v2RequestData<
    V2StatementAppealData,
    V2StatementAppealPayload
  >(
    `/api/v2/users/me/account-statements/${statementId}/appeals`,
    {
      method: 'POST',
      body: payload
    }
  ));
}

// --- 公开用户检索、主页档案、数据分析与关注关系 ---

// 分页检索用户列表：将布尔筛选 verified 序列化为 'true' | 'false' 以匹配后端参数解析
export async function v2SearchUsers(
  query: V2UserSearchQuery,
  signal?: AbortSignal
): Promise<V2PagedResult<V2PublicUser>> {
  const response = await v2Request<
    V2PublicUser[],
    undefined,
    {
      q?: string;
      verified?: 'true' | 'false';
      sort?: 'popular' | 'newest' | 'oldest' | 'followers';
      page?: number;
      page_size?: number;
    }
  >('/api/v2/users', {
    method: 'GET',
    signal,
    query: {
      q: query.q,
      verified:
        query.verified === undefined
          ? undefined
          : query.verified
            ? 'true'
            : 'false',
      sort: query.sort,
      page: query.page,
      page_size: query.page_size
    }
  });
  return toV2PagedResult(response);
}

// 获取指定用户的公开档案，并强校验返回的 user_id 与请求 ID 一致
export async function v2GetUserById(
  userId: number
): Promise<V2PublicUser> {
  const user = await v2RequestData<V2PublicUser>(
    `/api/v2/users/${userId}`,
    {
      method: 'GET'
    }
  );
  if (!user || !Number.isSafeInteger(user.user_id) || user.user_id <= 0 || user.user_id !== userId) {
    throw new Error('Invalid public profile response');
  }
  return user;
}

// 获取侧边栏/引导页展示的推荐关注用户列表
export function v2RecommendedUsers(limit: number): Promise<V2PublicUser[]> {
  return v2RequestData<V2PublicUser[], undefined, { limit: number }>(
    '/api/v2/users/recommendations',
    { method: 'GET', query: { limit } }
  );
}

// 获取指定用户的创作者综合汇总指标
export async function v2GetUserAnalytics(
  userId: number
): Promise<V2UserAnalytics> {
  return await v2RequestData<V2UserAnalytics>(
    `/api/v2/users/${userId}/analytics`,
    {
      method: 'GET'
    }
  );
}

// 获取指定用户近 N 天按日聚合的互动趋势数据
export async function v2GetUserDailyAnalytics(
  userId: number,
  query: {
    days?: number;
  } = {},
  signal?: AbortSignal
): Promise<V2UserDailyAnalytics[]> {
  return await v2RequestData<V2UserDailyAnalytics[]>(
    `/api/v2/users/${userId}/analytics/daily`,
    {
      method: 'GET',
      query,
      signal
    }
  );
}

// 分页查询指定用户的粉丝列表
export async function v2ListUserFollowers(
  userId: number,
  query: {
    page?: number;
    page_size?: number;
  } = {}
): Promise<V2PagedResult<V2PublicUser>> {
  const response = await v2Request<
    V2PublicUser[],
    undefined,
    typeof query
  >(`/api/v2/users/${userId}/followers`, {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 分页查询指定用户的关注列表
export async function v2ListUserFollowing(
  userId: number,
  query: {
    page?: number;
    page_size?: number;
  } = {}
): Promise<V2PagedResult<V2PublicUser>> {
  const response = await v2Request<
    V2PublicUser[],
    undefined,
    typeof query
  >(`/api/v2/users/${userId}/following`, {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 关注指定用户并返回最新关注状态与粉丝数
export async function v2FollowUser(
  userId: number
): Promise<V2FollowUserData> {
  return await v2RequestData<V2FollowUserData>(
    `/api/v2/users/${userId}/followers`,
    {
      method: 'POST'
    }
  );
}

// 取消关注指定用户并返回最新关注状态与粉丝数
export async function v2UnfollowUser(
  userId: number
): Promise<V2FollowUserData> {
  return await v2RequestData<V2FollowUserData>(
    `/api/v2/users/${userId}/followers`,
    {
      method: 'DELETE'
    }
  );
}
