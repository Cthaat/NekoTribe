// B3.1 扩展功能 V2 API 客户端：覆盖 Web Push 订阅、通知偏好配置、连续帖子串（Thread）、
// 用户自定义关注列表及其时间线、账号数据导出任务管理与归档二进制下载。
import { v2Request } from '@/api/v2/client';
import { apiFetch } from '@/composables/useApi';
import {
  parseB31ExportJobEnvelope,
  parseB31ListTimelineEnvelope,
  parseB31NotificationPreferencesEnvelope,
  parseB31PostThreadEnvelope,
  parseB31PushSubscriptionEnvelope,
  parseB31PushSubscriptionsEnvelope,
  parseB31UserListEnvelope,
  parseB31UserListsEnvelope,
  validateB31CreateExport,
  validateB31CreateList,
  validateB31CreatePostThread,
  validateB31NotificationPreferencesPatch,
  validateB31PatchList,
  validateB31PushEndpoint,
  validateB31PushKeys,
  type B31ExportFormat,
  type B31ExportJobRecord,
  type B31ListVisibility,
  type B31NotificationPreferences,
  type B31NotificationPreferencesPatch,
  type B31PostThreadResult,
  type B31PostVisibility,
  type B31PushSubscriptionRecord,
  type B31ThreadPostRecord,
  type B31UserListRecord
} from '@/utils/b31-client';

export interface B31RequestOptions {
  signal?: AbortSignal;
}

// --- Web Push 推送订阅管理 ---

// 列出当前账号已注册的全部浏览器 Web Push 订阅记录
export async function v2B31ListPushSubscriptions(
  options: B31RequestOptions = {}
): Promise<B31PushSubscriptionRecord[]> {
  const envelope = await v2Request<unknown>('/push/subscriptions', {
    signal: options.signal
  });
  return parseB31PushSubscriptionsEnvelope(envelope);
}

// 注册或幂等更新 Web Push 订阅端点与加密密钥（p256dh/auth）
export async function v2B31UpsertPushSubscription(
  input: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    userAgent?: string;
  },
  options: B31RequestOptions = {}
): Promise<B31PushSubscriptionRecord> {
  const body = {
    endpoint: validateB31PushEndpoint(input.endpoint),
    keys: validateB31PushKeys(input.keys),
    ...(input.userAgent ? { userAgent: input.userAgent } : {})
  };
  const envelope = await v2Request<unknown, typeof body>('/push/subscriptions', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB31PushSubscriptionEnvelope(envelope);
}

// 按订阅 ID 解除指定浏览器的 Web Push 推送订阅
export async function v2B31DeletePushSubscription(
  id: string,
  options: B31RequestOptions = {}
): Promise<{ deleted: true; id: string }> {
  const trimmed = id.trim();
  if (!trimmed) throw new Error('B31_INVALID_PUSH_ID');
  const res = await v2Request<{ deleted: true; id: string }>(
    `/push/subscriptions/${encodeURIComponent(trimmed)}`,
    { method: 'DELETE', signal: options.signal }
  );
  return res.data;
}

// --- 通知偏好设置 ---

// 获取当前用户的通知渠道、免打扰时段与事件订阅偏好
export async function v2B31GetNotificationPreferences(
  options: B31RequestOptions = {}
): Promise<B31NotificationPreferences> {
  const envelope = await v2Request<unknown>('/notifications/preferences', {
    signal: options.signal
  });
  return parseB31NotificationPreferencesEnvelope(envelope);
}

// 局部更新通知偏好配置并返回最新持久化视图
export async function v2B31UpdateNotificationPreferences(
  patch: B31NotificationPreferencesPatch,
  options: B31RequestOptions = {}
): Promise<B31NotificationPreferences> {
  const body = validateB31NotificationPreferencesPatch(patch);
  const envelope = await v2Request<unknown, typeof body>(
    '/notifications/preferences',
    { method: 'PATCH', body, signal: options.signal }
  );
  return parseB31NotificationPreferencesEnvelope(envelope);
}

// --- 连续帖子串（Post Thread） ---

// 一次性发布由多条有序内容组成的连续帖子串
export async function v2B31CreatePostThread(
  payload: { items: string[]; visibility?: B31PostVisibility },
  options: B31RequestOptions = {}
): Promise<B31PostThreadResult> {
  const body = validateB31CreatePostThread(payload);
  const envelope = await v2Request<unknown, typeof body>('/posts/threads', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB31PostThreadEnvelope(envelope);
}

// 根据任意成员帖子 ID 拉取所属完整帖子串
export async function v2B31GetPostThread(
  postId: number,
  options: B31RequestOptions = {}
): Promise<B31PostThreadResult> {
  if (!Number.isInteger(postId) || postId <= 0) {
    throw new Error('B31_INVALID_POST_ID');
  }
  const envelope = await v2Request<unknown>(`/posts/${postId}/thread`, {
    signal: options.signal
  });
  return parseB31PostThreadEnvelope(envelope);
}

// --- 自定义用户列表与列表时间线 ---

// 获取当前用户的自定义列表集合
export async function v2B31ListUserLists(
  options: B31RequestOptions = {}
): Promise<B31UserListRecord[]> {
  const envelope = await v2Request<unknown>('/lists', {
    signal: options.signal
  });
  return parseB31UserListsEnvelope(envelope);
}

// 创建新的自定义用户列表
export async function v2B31CreateUserList(
  payload: {
    name: string;
    description?: string;
    visibility?: B31ListVisibility;
  },
  options: B31RequestOptions = {}
): Promise<B31UserListRecord> {
  const body = validateB31CreateList(payload);
  const envelope = await v2Request<unknown, typeof body>('/lists', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB31UserListEnvelope(envelope);
}

// 读取单个用户列表的详情与成员信息
export async function v2B31GetUserList(
  listId: number,
  options: B31RequestOptions = {}
): Promise<B31UserListRecord> {
  if (!Number.isInteger(listId) || listId <= 0) {
    throw new Error('B31_INVALID_LIST_ID');
  }
  const envelope = await v2Request<unknown>(`/lists/${listId}`, {
    signal: options.signal
  });
  return parseB31UserListEnvelope(envelope);
}

// 修改自定义列表名称、简介或可见性
export async function v2B31UpdateUserList(
  listId: number,
  payload: {
    name?: string;
    description?: string;
    visibility?: B31ListVisibility;
  },
  options: B31RequestOptions = {}
): Promise<B31UserListRecord> {
  if (!Number.isInteger(listId) || listId <= 0) {
    throw new Error('B31_INVALID_LIST_ID');
  }
  const body = validateB31PatchList(payload);
  const envelope = await v2Request<unknown, typeof body>(`/lists/${listId}`, {
    method: 'PATCH',
    body,
    signal: options.signal
  });
  return parseB31UserListEnvelope(envelope);
}

// 删除自定义用户列表
export async function v2B31DeleteUserList(
  listId: number,
  options: B31RequestOptions = {}
): Promise<{ deleted: true; id: number }> {
  if (!Number.isInteger(listId) || listId <= 0) {
    throw new Error('B31_INVALID_LIST_ID');
  }
  const res = await v2Request<{ deleted: true; id: number }>(
    `/lists/${listId}`,
    { method: 'DELETE', signal: options.signal }
  );
  return res.data;
}

// 向指定列表添加成员用户
export async function v2B31AddUserListMember(
  listId: number,
  userId: number,
  options: B31RequestOptions = {}
): Promise<B31UserListRecord> {
  if (
    !Number.isInteger(listId) ||
    listId <= 0 ||
    !Number.isInteger(userId) ||
    userId <= 0
  ) {
    throw new Error('B31_INVALID_LIST_MEMBER');
  }
  const envelope = await v2Request<unknown>(
    `/lists/${listId}/members/${userId}`,
    { method: 'POST', signal: options.signal }
  );
  return parseB31UserListEnvelope(envelope);
}

// 从指定列表移除成员用户
export async function v2B31RemoveUserListMember(
  listId: number,
  userId: number,
  options: B31RequestOptions = {}
): Promise<B31UserListRecord> {
  if (
    !Number.isInteger(listId) ||
    listId <= 0 ||
    !Number.isInteger(userId) ||
    userId <= 0
  ) {
    throw new Error('B31_INVALID_LIST_MEMBER');
  }
  const envelope = await v2Request<unknown>(
    `/lists/${listId}/members/${userId}`,
    { method: 'DELETE', signal: options.signal }
  );
  return parseB31UserListEnvelope(envelope);
}

// 获取指定用户列表成员发布的聚合帖子时间线
export async function v2B31GetUserListTimeline(
  listId: number,
  options: B31RequestOptions = {}
): Promise<B31ThreadPostRecord[]> {
  if (!Number.isInteger(listId) || listId <= 0) {
    throw new Error('B31_INVALID_LIST_ID');
  }
  const envelope = await v2Request<unknown>(`/lists/${listId}/timeline`, {
    signal: options.signal
  });
  return parseB31ListTimelineEnvelope(envelope);
}

// --- 账号数据导出任务 ---

// 提交个人账号数据异步导出任务（支持指定导出格式）
export async function v2B31CreateAccountExport(
  format: B31ExportFormat,
  options: B31RequestOptions = {}
): Promise<B31ExportJobRecord> {
  const body = validateB31CreateExport(format);
  const envelope = await v2Request<unknown, typeof body>('/account/exports', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB31ExportJobEnvelope(envelope);
}

// 轮询指定导出任务的执行状态与就绪信息
export async function v2B31GetAccountExportStatus(
  id: string,
  options: B31RequestOptions = {}
): Promise<B31ExportJobRecord> {
  const trimmed = id.trim();
  if (!trimmed) throw new Error('B31_INVALID_EXPORT_ID');
  const envelope = await v2Request<unknown>(
    `/account/exports/${encodeURIComponent(trimmed)}`,
    { signal: options.signal }
  );
  return parseB31ExportJobEnvelope(envelope);
}

// 下载已完成的账号导出归档：直接通过 apiFetch 以 Blob 形式读取并禁用浏览器缓存，防止敏感个人数据落入 HTTP 缓存
export async function v2B31DownloadAccountExport(
  id: string,
  options: B31RequestOptions = {}
): Promise<Blob> {
  const trimmed = id.trim();
  if (!trimmed) throw new Error('B31_INVALID_EXPORT_ID');
  return await apiFetch<Blob, 'blob'>(
    `/account/exports/${encodeURIComponent(trimmed)}/download`,
    {
      method: 'GET',
      responseType: 'blob',
      cache: 'no-store',
      signal: options.signal
    }
  );
}
