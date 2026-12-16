/**
 * 站内通知中心前端视图模型与操作契约定义。
 * 涵盖单条通知展示、分页筛选、单条/批量已读状态变更及软删除恢复结果，由通知服务层与通知 Store 消费。
 */
import type { V2Json, V2NotificationTypeFilter } from './v2';
import type { PageViewModel } from './posts';

/** 触发通知的动作发起者轻量摘要（系统通知场景下可不存在）。 */
export interface NotificationActorVM {
  id: number;
  username: string;
  name: string;
  avatarUrl: string;
}

/** 单条通知视图模型，通过 `resourceType` 与 `resourceId` 关联可跳转的业务实体。 */
export interface NotificationVM {
  id: number;
  type: string;
  title: string;
  message: string;
  resourceType: string | null;
  resourceId: number | null;
  priority: string;
  read: boolean;
  readAt: string | null;
  /** 非空时表示该通知已被用户软删除，可在回收视图中恢复。 */
  deletedAt: string | null;
  actor: NotificationActorVM | null;
  /** 随通知附带的动态 JSON 扩展上下文（如帖子摘要、群组 ID 等）。 */
  metadata: V2Json | null;
  createdAt: string;
}

/** 通知列表分页及过滤条件（支持按类型、仅未读、包含已删除筛选）。 */
export interface NotificationListRequestVM {
  page?: number;
  pageSize?: number;
  type?: V2NotificationTypeFilter | string;
  unreadOnly?: boolean;
  showDeleted?: boolean;
}

/** 设置单条通知已读/未读状态的表单载荷。 */
export interface SetNotificationReadStatusFormVM {
  read: boolean;
}

/** 批量设置通知已读/未读状态的表单载荷；未传 `notificationIds` 时表示作用于全部符合条件的通知。 */
export interface BatchSetNotificationReadStatusFormVM {
  notificationIds?: number[];
  read: boolean;
}

/** 单条通知已读状态变更后的回执。 */
export interface NotificationReadStatusVM {
  id: number;
  read: boolean;
  readAt: string | null;
}

/** 批量变更已读状态后返回的实际影响条数。 */
export interface NotificationBatchReadStatusVM {
  updatedCount: number;
}

/** 恢复已软删除通知后的回执（`deletedAt` 固定重置为 null）。 */
export interface RestoredNotificationVM {
  id: number;
  deletedAt: null;
}

/** 通知列表分页结果别名。 */
export type NotificationPageVM = PageViewModel<NotificationVM>;
