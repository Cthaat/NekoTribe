/**
 * 站内通知中心前端服务层。
 *
 * 职责与核心流程：
 * - 封装通知分页拉取、单条/批量已读状态切换、软删除与已删恢复等 v2 API；
 * - 统一将后端整型 `is_read`（0/1）、蛇形字段和触发者（actor）头像地址映射为前端 `NotificationVM` 体系。
 */
import {
  v2BatchSetNotificationReadStatus as apiBatchSetNotificationReadStatus,
  v2DeleteNotification,
  v2ListNotifications as apiListNotifications,
  v2RestoreNotification as apiRestoreNotification,
  v2SetNotificationReadStatus as apiSetNotificationReadStatus
} from '@/api/v2/notifications';
import type {
  V2ApiMeta,
  V2Notification,
  V2NotificationBatchReadData,
  V2NotificationBatchReadPayload,
  V2NotificationReadData,
  V2NotificationReadPayload,
  V2PagedResult
} from '@/types/v2';
import type { PageViewModel } from '@/types/posts';
import type {
  BatchSetNotificationReadStatusFormVM,
  NotificationActorVM,
  NotificationBatchReadStatusVM,
  NotificationListRequestVM,
  NotificationPageVM,
  NotificationReadStatusVM,
  NotificationVM,
  RestoredNotificationVM,
  SetNotificationReadStatusFormVM
} from '@/types/notifications';
import { normalizeAvatarUrl } from '@/utils/assets';

// 直接透传通知软删除接口
export { v2DeleteNotification };

/** 将 v2 分页结果与已映射的通知项组装为通用 `PageViewModel`。 */
function mapPageMeta<TDto, TViewModel>(
  result: V2PagedResult<TDto>,
  items: TViewModel[]
): PageViewModel<TViewModel> {
  const meta: V2ApiMeta | null = result.meta;
  return {
    items,
    total: meta?.total ?? items.length,
    page: meta?.page ?? 1,
    pageSize: meta?.page_size ?? items.length,
    hasNext: meta?.has_next ?? false
  };
}

/** 映射通知触发者简要信息；系统类通知无触发者时返回 `null`。 */
function mapNotificationActor(
  actor: V2Notification['actor']
): NotificationActorVM | null {
  if (!actor) return null;

  return {
    id: actor.user_id,
    username: actor.username,
    name: actor.display_name,
    avatarUrl: normalizeAvatarUrl(actor.avatar_url)
  };
}

/** 将单条通知 DTO 映射为前端通知视图模型（`is_read === 1` 转为布尔 `read`）。 */
function mapNotification(dto: V2Notification): NotificationVM {
  return {
    id: dto.notification_id,
    type: dto.type,
    title: dto.title,
    message: dto.message,
    resourceType: dto.resource_type,
    resourceId: dto.resource_id,
    priority: dto.priority,
    read: dto.is_read === 1,
    readAt: dto.read_at,
    deletedAt: dto.deleted_at,
    actor: mapNotificationActor(dto.actor),
    metadata: dto.metadata,
    createdAt: dto.created_at
  };
}

/** 将前端通知筛选条件（分页、类型、仅未读、含已删）映射为查询参数。 */
function mapListRequest(
  request: NotificationListRequestVM
): {
  page?: number;
  page_size?: number;
  type?: string;
  unread_only?: boolean;
  show_deleted?: boolean;
} {
  return {
    page: request.page,
    page_size: request.pageSize,
    type: request.type,
    unread_only: request.unreadOnly,
    show_deleted: request.showDeleted
  };
}

/** 将单条已读状态更新表单映射为请求载荷。 */
function mapReadForm(
  form: SetNotificationReadStatusFormVM
): V2NotificationReadPayload {
  return {
    is_read: form.read
  };
}

/** 将批量已读状态更新表单映射为请求载荷。 */
function mapBatchReadForm(
  form: BatchSetNotificationReadStatusFormVM
): V2NotificationBatchReadPayload {
  return {
    notification_ids: form.notificationIds,
    is_read: form.read
  };
}

/** 映射单条已读状态修改后的服务端回执。 */
function mapReadResult(
  dto: V2NotificationReadData
): NotificationReadStatusVM {
  return {
    id: dto.notification_id,
    read: dto.is_read === 1,
    readAt: dto.read_at
  };
}

/** 映射批量已读操作影响的通知条数回执。 */
function mapBatchReadResult(
  dto: V2NotificationBatchReadData
): NotificationBatchReadStatusVM {
  return {
    updatedCount: dto.updated_count
  };
}

/** 分页获取当前用户的站内通知列表。 */
export async function v2ListNotifications(
  request: NotificationListRequestVM = {}
): Promise<NotificationPageVM> {
  const result = await apiListNotifications(mapListRequest(request));
  return mapPageMeta(result, result.items.map(mapNotification));
}

/** 切换单条通知的已读/未读状态并返回更新后的状态快照。 */
export async function v2SetNotificationReadStatus(
  notificationId: number,
  form: SetNotificationReadStatusFormVM
): Promise<NotificationReadStatusVM> {
  return mapReadResult(
    await apiSetNotificationReadStatus(
      notificationId,
      mapReadForm(form)
    )
  );
}

/** 批量标记一组通知为已读或未读，返回实际更新条数。 */
export async function v2BatchSetNotificationReadStatus(
  form: BatchSetNotificationReadStatusFormVM
): Promise<NotificationBatchReadStatusVM> {
  return mapBatchReadResult(
    await apiBatchSetNotificationReadStatus(
      mapBatchReadForm(form)
    )
  );
}

/** 恢复一条处于软删除（回收站）状态的通知。 */
export async function v2RestoreNotification(
  notificationId: number
): Promise<RestoredNotificationVM> {
  const result = await apiRestoreNotification(notificationId);
  return {
    id: result.notification_id,
    deletedAt: result.deleted_at
  };
}
