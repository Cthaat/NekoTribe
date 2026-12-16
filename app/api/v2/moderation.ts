// 社区审核、举报与申诉管理 V2 API 客户端：面向管理员与普通举报人提供统计、队列检索及处置接口。
// 所有高敏感审核处置、全局配置修改与举报提交均经 currentSessionMutation 绑定当前登录身份，防止账号切换期间误操作。
import {
  toV2PagedResult,
  v2Request,
  v2RequestData,
  type V2QueryValue
} from './client';
import { currentSessionMutation } from './auth-mutation';
import type {
  V2CreateReportPayload,
  V2ModerationAppeal,
  V2ModerationAppealPayload,
  V2ModerationActionPayload,
  V2ModerationContentItem,
  V2ModerationReport,
  V2ModerationSetting,
  V2ModerationSettingsPayload,
  V2ModerationStats,
  V2ModerationUserActionPayload,
  V2ModerationUserItem,
  V2PagedResult
} from '@/types/v2';

// 待审内容队列筛选参数（支持情感风险信号、优先级、原因与时间范围过滤）
export interface V2ModerationContentQuery
  extends Record<string, V2QueryValue> {
  q?: string;
  status?: string;
  priority?: string;
  reason?: string;
  date_range?: string;
  sort?: string;
  sentiment_signal?: '0' | '1';
  page?: number;
  page_size?: number;
}

// 举报工单分页筛选参数
export interface V2ModerationReportsQuery
  extends Record<string, V2QueryValue> {
  status?: string;
  reason?: string;
  target_type?: string;
  page?: number;
  page_size?: number;
}

// 受管用户列表筛选参数
export interface V2ModerationUsersQuery
  extends Record<string, V2QueryValue> {
  q?: string;
  status?: string;
  sort?: string;
  page?: number;
  page_size?: number;
}

// 用户处罚申诉列表筛选参数
export interface V2ModerationAppealsQuery
  extends Record<string, V2QueryValue> {
  status?: string;
  page?: number;
  page_size?: number;
}

// 获取审核工作台概览统计数据
export async function v2GetModerationStats(): Promise<V2ModerationStats> {
  return await v2RequestData<V2ModerationStats>(
    '/api/v2/moderation/stats',
    {
      method: 'GET'
    }
  );
}

// 分页查询内容审核队列
export async function v2ListModerationContent(
  query: V2ModerationContentQuery = {}
): Promise<V2PagedResult<V2ModerationContentItem>> {
  const response = await v2Request<
    V2ModerationContentItem[],
    undefined,
    V2ModerationContentQuery
  >('/api/v2/moderation/content', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 对单篇帖子执行审核处置（通过/拒绝/标记/移除/恢复），绑定当前会话身份以防跨身份提交
export async function v2ModeratePost(
  postId: number,
  payload: V2ModerationActionPayload
): Promise<V2ModerationContentItem> {
  return await currentSessionMutation(() => v2RequestData<
    V2ModerationContentItem,
    V2ModerationActionPayload
  >(`/api/v2/moderation/content/${postId}/actions`, {
    method: 'POST',
    body: payload
  }));
}

// 批量对多篇帖子执行同一审核动作，返回实际处理条数
export async function v2BulkModeratePosts(payload: {
  post_ids: number[];
  action: 'approve' | 'reject' | 'flag' | 'remove' | 'restore';
  note?: string;
  reason?: string;
}): Promise<{ processed_count: number }> {
  return await currentSessionMutation(() => v2RequestData<
    { processed_count: number },
    typeof payload
  >('/api/v2/moderation/content/bulk-actions', {
    method: 'POST',
    body: payload
  }));
}

// 分页查询用户提交的违规举报列表
export async function v2ListModerationReports(
  query: V2ModerationReportsQuery = {}
): Promise<V2PagedResult<V2ModerationReport>> {
  const response = await v2Request<
    V2ModerationReport[],
    undefined,
    V2ModerationReportsQuery
  >('/api/v2/moderation/reports', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 更新单条举报记录的处理状态
export async function v2PatchModerationReport(
  reportId: number,
  status: V2ModerationReport['status']
): Promise<V2ModerationReport> {
  return await v2RequestData<
    V2ModerationReport,
    { status: V2ModerationReport['status'] }
  >(`/api/v2/moderation/reports/${reportId}`, {
    method: 'PATCH',
    body: { status }
  });
}

// 分页查询审核后台的用户治理列表
export async function v2ListModerationUsers(
  query: V2ModerationUsersQuery = {}
): Promise<V2PagedResult<V2ModerationUserItem>> {
  const response = await v2Request<
    V2ModerationUserItem[],
    undefined,
    V2ModerationUsersQuery
  >('/api/v2/moderation/users', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 分页查询用户的处罚申诉队列
export async function v2ListModerationAppeals(
  query: V2ModerationAppealsQuery = {}
): Promise<V2PagedResult<V2ModerationAppeal>> {
  const response = await v2Request<
    V2ModerationAppeal[],
    undefined,
    V2ModerationAppealsQuery
  >('/api/v2/moderation/appeals', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 审批或驳回单条处罚申诉（绑定当前管理员身份执行）
export async function v2PatchModerationAppeal(
  appealId: number,
  payload: V2ModerationAppealPayload
): Promise<V2ModerationAppeal> {
  return await currentSessionMutation(() => v2RequestData<
    V2ModerationAppeal,
    V2ModerationAppealPayload
  >(`/api/v2/moderation/appeals/${appealId}`, {
    method: 'PATCH',
    body: payload
  }));
}

// 对指定用户执行处罚或解封等治理动作（绑定当前管理员身份执行）
export async function v2ModerateUser(
  userId: number,
  payload: V2ModerationUserActionPayload
): Promise<V2ModerationUserItem> {
  return await currentSessionMutation(() => v2RequestData<
    V2ModerationUserItem,
    V2ModerationUserActionPayload
  >(`/api/v2/moderation/users/${userId}/actions`, {
    method: 'POST',
    body: payload
  }));
}

// 获取站点级审核策略与开关设置列表
export async function v2GetModerationSettings(): Promise<
  V2ModerationSetting[]
> {
  return await v2RequestData<V2ModerationSetting[]>(
    '/api/v2/moderation/settings',
    {
      method: 'GET'
    }
  );
}

// 批量修改站点审核策略配置（绑定当前管理员身份执行）
export async function v2PatchModerationSettings(
  payload: V2ModerationSettingsPayload
): Promise<V2ModerationSetting[]> {
  return await currentSessionMutation(() => v2RequestData<
    V2ModerationSetting[],
    V2ModerationSettingsPayload
  >('/api/v2/moderation/settings', {
    method: 'PATCH',
    body: payload
  }));
}

// 普通用户向审核系统提交违规举报（绑定当前用户会话身份）
export async function v2CreateReport(
  payload: V2CreateReportPayload
): Promise<V2ModerationReport> {
  return await currentSessionMutation(() => v2RequestData<
    V2ModerationReport,
    V2CreateReportPayload
  >('/api/v2/reports', {
    method: 'POST',
    body: payload
  }));
}
