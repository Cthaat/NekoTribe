// 站内通知 V2 API 客户端：封装通知列表分页查询、单条/批量已读状态变更、软删除与回收站恢复，
// 并对单条变更回执中的标志位与时间戳联动关系做严格校验。
import {
  toV2PagedResult,
  v2Request,
  v2RequestData
} from './client';
import type {
  V2Notification,
  V2NotificationBatchReadData,
  V2NotificationBatchReadPayload,
  V2NotificationReadData,
  V2NotificationReadPayload,
  V2PagedResult
} from '@/types/v2';

// 分页查询当前用户通知列表：将布尔筛选显式序列化为 'true' | 'false' 字符串以匹配后端查询参数契约
export async function v2ListNotifications(query: {
  page?: number;
  page_size?: number;
  type?: string;
  unread_only?: boolean;
  show_deleted?: boolean;
} = {}): Promise<V2PagedResult<V2Notification>> {
  const response = await v2Request<
    V2Notification[],
    undefined,
    {
      page?: number;
      page_size?: number;
      type?: string;
      unread_only?: 'true' | 'false';
      show_deleted?: 'true' | 'false';
    }
  >('/api/v2/notifications', {
    method: 'GET',
    query: {
      page: query.page,
      page_size: query.page_size,
      type: query.type,
      unread_only:
        query.unread_only === undefined
          ? undefined
          : query.unread_only
            ? 'true'
            : 'false',
      show_deleted:
        query.show_deleted === undefined
          ? undefined
          : query.show_deleted
            ? 'true'
            : 'false'
    }
  });
  return toV2PagedResult(response);
}

// 切换单条通知的已读/未读状态：校验返回的 0/1 数值态及 read_at 在已读时为字符串、未读时为 null
export async function v2SetNotificationReadStatus(
  notificationId: number,
  payload: V2NotificationReadPayload
): Promise<V2NotificationReadData> {
  const result = await v2RequestData<
    V2NotificationReadData,
    V2NotificationReadPayload
  >(`/api/v2/notifications/${notificationId}/read-status`, {
    method: 'PUT',
    body: payload
  });
  if (!result || result.notification_id !== notificationId ||
      result.is_read !== (payload.is_read ? 1 : 0) ||
      (payload.is_read ? typeof result.read_at !== 'string' : result.read_at !== null)) {
    throw new Error('Invalid notification read response');
  }
  return result;
}

// 批量将多条或全部符合条件的通知置为已读/未读
export async function v2BatchSetNotificationReadStatus(
  payload: V2NotificationBatchReadPayload
): Promise<V2NotificationBatchReadData> {
  return await v2RequestData<
    V2NotificationBatchReadData,
    V2NotificationBatchReadPayload
  >('/api/v2/notifications/read-status', {
    method: 'PUT',
    body: payload
  });
}

// 软删除指定通知并严格断言删除回执信封的 code、message 与空 data/meta
export async function v2DeleteNotification(
  notificationId: number
): Promise<void> {
  const response = await v2Request<null>(`/api/v2/notifications/${notificationId}`, {
    method: 'DELETE'
  });
  if (!response || response.code !== 200 || response.message !== 'notification deleted' ||
      response.data !== null || response.meta !== null) {
    throw new Error('Invalid notification delete response');
  }
}

// 从回收站恢复被软删除的通知，并校验回执中的 notification_id 匹配且 deleted_at 已清零
export async function v2RestoreNotification(
  notificationId: number
): Promise<{
  notification_id: number;
  deleted_at: null;
}> {
  const result = await v2RequestData<{
    notification_id: number;
    deleted_at: null;
  }>(`/api/v2/notifications/${notificationId}/restore-status`, {
    method: 'PUT'
  });
  if (!result || result.notification_id !== notificationId || result.deleted_at !== null) {
    throw new Error('Invalid notification restore response');
  }
  return result;
}

