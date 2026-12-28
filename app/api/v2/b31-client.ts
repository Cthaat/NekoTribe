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
  type B31TimelinePage,
  type B31UserListRecord
} from '@/utils/b31-client';

export interface B31RequestOptions {
  signal?: AbortSignal;
}

export async function v2B31ListPushSubscriptions(
  options: B31RequestOptions = {}
): Promise<B31PushSubscriptionRecord[]> {
  const envelope = await v2Request<unknown>('/api/v2/push/subscriptions', {
    signal: options.signal
  });
  return parseB31PushSubscriptionsEnvelope(envelope);
}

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
  const envelope = await v2Request<unknown, typeof body>('/api/v2/push/subscriptions', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB31PushSubscriptionEnvelope(envelope);
}

export async function v2B31DeletePushSubscription(
  id: string,
  options: B31RequestOptions = {}
): Promise<{ deleted: true; id: string }> {
  const trimmed = id.trim();
  if (!trimmed) throw new Error('B31_INVALID_PUSH_ID');
  const res = await v2Request<{ deleted: true; id: string }>(
    `/api/v2/push/subscriptions/${encodeURIComponent(trimmed)}`,
    { method: 'DELETE', signal: options.signal }
  );
  return res.data;
}

export async function v2B31GetNotificationPreferences(
  options: B31RequestOptions = {}
): Promise<B31NotificationPreferences> {
  const envelope = await v2Request<unknown>('/api/v2/notifications/preferences', {
    signal: options.signal
  });
  return parseB31NotificationPreferencesEnvelope(envelope);
}

export async function v2B31UpdateNotificationPreferences(
  patch: B31NotificationPreferencesPatch,
  options: B31RequestOptions = {}
): Promise<B31NotificationPreferences> {
  const body = validateB31NotificationPreferencesPatch(patch);
  const envelope = await v2Request<unknown, typeof body>(
    '/api/v2/notifications/preferences',
    { method: 'PATCH', body, signal: options.signal }
  );
  return parseB31NotificationPreferencesEnvelope(envelope);
}

export async function v2B31CreatePostThread(
  payload: { items: string[]; visibility?: B31PostVisibility },
  options: B31RequestOptions = {}
): Promise<B31PostThreadResult> {
  const body = validateB31CreatePostThread(payload);
  const envelope = await v2Request<unknown, typeof body>('/api/v2/posts/threads', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB31PostThreadEnvelope(envelope);
}

export async function v2B31GetPostThread(
  postId: number,
  options: B31RequestOptions = {}
): Promise<B31PostThreadResult> {
  if (!Number.isInteger(postId) || postId <= 0) {
    throw new Error('B31_INVALID_POST_ID');
  }
  const envelope = await v2Request<unknown>(`/api/v2/posts/${postId}/thread`, {
    signal: options.signal
  });
  return parseB31PostThreadEnvelope(envelope);
}

export async function v2B31ListUserLists(
  options: B31RequestOptions = {}
): Promise<B31UserListRecord[]> {
  const envelope = await v2Request<unknown>('/api/v2/lists', {
    signal: options.signal
  });
  return parseB31UserListsEnvelope(envelope);
}

export async function v2B31CreateUserList(
  payload: {
    name: string;
    description?: string;
    visibility?: B31ListVisibility;
  },
  options: B31RequestOptions = {}
): Promise<B31UserListRecord> {
  const body = validateB31CreateList(payload);
  const envelope = await v2Request<unknown, typeof body>('/api/v2/lists', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB31UserListEnvelope(envelope);
}

export async function v2B31GetUserList(
  listId: number,
  options: B31RequestOptions = {}
): Promise<B31UserListRecord> {
  if (!Number.isInteger(listId) || listId <= 0) {
    throw new Error('B31_INVALID_LIST_ID');
  }
  const envelope = await v2Request<unknown>(`/api/v2/lists/${listId}`, {
    signal: options.signal
  });
  return parseB31UserListEnvelope(envelope);
}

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
  const envelope = await v2Request<unknown, typeof body>(`/api/v2/lists/${listId}`, {
    method: 'PATCH',
    body,
    signal: options.signal
  });
  return parseB31UserListEnvelope(envelope);
}

export async function v2B31DeleteUserList(
  listId: number,
  options: B31RequestOptions = {}
): Promise<{ deleted: true; id: number }> {
  if (!Number.isInteger(listId) || listId <= 0) {
    throw new Error('B31_INVALID_LIST_ID');
  }
  const res = await v2Request<{ deleted: true; id: number }>(
    `/api/v2/lists/${listId}`,
    { method: 'DELETE', signal: options.signal }
  );
  return res.data;
}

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
    `/api/v2/lists/${listId}/members/${userId}`,
    { method: 'POST', signal: options.signal }
  );
  return parseB31UserListEnvelope(envelope);
}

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
    `/api/v2/lists/${listId}/members/${userId}`,
    { method: 'DELETE', signal: options.signal }
  );
  return parseB31UserListEnvelope(envelope);
}

export async function v2B31GetUserListTimeline(
  listId: number,
  options: B31RequestOptions & { cursor?: string } = {}
): Promise<B31TimelinePage> {
  if (!Number.isInteger(listId) || listId <= 0) {
    throw new Error('B31_INVALID_LIST_ID');
  }
  const envelope = await v2Request<unknown, undefined, { pageMode: string; cursor?: string }>(
    `/api/v2/lists/${listId}/timeline`,
    { signal: options.signal, query: { pageMode: 'cursor', cursor: options.cursor } }
  );
  return parseB31ListTimelineEnvelope(envelope, listId, options.cursor);
}

export async function v2B31CreateAccountExport(
  format: B31ExportFormat,
  options: B31RequestOptions = {}
): Promise<B31ExportJobRecord> {
  const body = validateB31CreateExport(format);
  const envelope = await v2Request<unknown, typeof body>('/api/v2/account/exports', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB31ExportJobEnvelope(envelope);
}

export async function v2B31GetAccountExportStatus(
  id: string,
  options: B31RequestOptions = {}
): Promise<B31ExportJobRecord> {
  const trimmed = id.trim();
  if (!trimmed) throw new Error('B31_INVALID_EXPORT_ID');
  const envelope = await v2Request<unknown>(
    `/api/v2/account/exports/${encodeURIComponent(trimmed)}`,
    { signal: options.signal }
  );
  return parseB31ExportJobEnvelope(envelope);
}

export async function v2B31DownloadAccountExport(
  id: string,
  options: B31RequestOptions = {}
): Promise<Blob> {
  const trimmed = id.trim();
  if (!trimmed) throw new Error('B31_INVALID_EXPORT_ID');
  return await apiFetch<Blob, 'blob'>(
    `/api/v2/account/exports/${encodeURIComponent(trimmed)}/download`,
    {
      method: 'GET',
      responseType: 'blob',
      cache: 'no-store',
      signal: options.signal
    }
  );
}
