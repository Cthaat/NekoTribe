// 站内通知核心服务：负责通知持久化（支持独立自动提交与两阶段事务后投递）、实时 WebSocket/Redis 跨实例推送、
// 未读计数提示刷新，以及通知列表分页、单条/批量已读、软删除与回收站恢复接口。
// 上游供帖子/群组/互动等业务服务与 `/api/v2/notifications/*` 路由调用，下游协作 `wsSession`、`redis` 与 `unread-hints`。
import { hintUser } from './unread-hints';
import type { H3Event } from 'h3';
import type oracledb from 'oracledb';
import type { WSMessage } from '~/server/utils/redis';
import {
  REDIS_CHANNELS,
  publishMessage
} from '~/server/utils/redis';
import {
  WS_SERVER_ID,
  sendWsNotificationToUser
} from '~/server/utils/wsSession';
import {
  v2Auth,
  v2BadRequest,
  v2Body,
  v2Boolean,
  v2DateString,
  v2Execute,
  v2JsonValue,
  v2NextId,
  v2NotFound,
  v2Null,
  v2Number,
  v2Ok,
  v2One,
  v2Page,
  v2PageMeta,
  v2QueryString,
  v2RequiredNumber,
  v2Rows,
  v2String
} from '~/server/utils/v2';
import {
  v2GetPublicUser,
  v2MapNotification
} from '~/server/models/v2';

// 通知优先级枚举、创建通知入参与用户投递偏好结果结构。
type V2NotificationPriority = 'low' | 'normal' | 'high' | 'urgent';

interface V2CreateNotificationInput {
  userId: number;
  actorId?: number | null;
  type: string;
  title: string;
  message: string;
  resourceType?: string | null;
  resourceId?: number | null;
  priority?: V2NotificationPriority;
  metadata?: V2Json | null;
}

interface V2NotificationDelivery {
  canStore: boolean;
  canPush: boolean;
}

// 生成指定用户的 Redis Pub/Sub 通道名，用于集群多节点间转发实时通知事件。
function notificationRedisChannel(userId: number): string {
  return `${REDIS_CHANNELS.USER_MESSAGE}${userId}`;
}

// 查询接收用户的通知投递偏好：同时校验用户处于激活状态、按通知类型的入库开关与全局实时推送开关。
async function v2NotificationDelivery(
  connection: oracledb.Connection,
  userId: number,
  type: string
): Promise<V2NotificationDelivery> {
  const row = await v2One(
    connection,
    `
    SELECT
      NVL(us.push_notification_enabled, 1) AS push_notification_enabled,
      NVL(np.is_enabled, 1) AS type_enabled
    FROM n_users u
    LEFT JOIN n_user_settings us ON us.user_id = u.user_id
    LEFT JOIN n_notification_preferences np
      ON np.user_id = u.user_id
     AND np.notification_type = :notification_type
    WHERE u.user_id = :user_id
      AND u.is_active = 1
    `,
    {
      user_id: userId,
      notification_type: type
    }
  );

  // 用户不存在或已停用时直接拒绝落库与推送。
  if (!row) {
    return {
      canStore: false,
      canPush: false
    };
  }

  return {
    canStore: v2Boolean(row.TYPE_ENABLED ?? 1),
    canPush: v2Boolean(row.PUSH_NOTIFICATION_ENABLED ?? 1)
  };
}

// 按通知 ID 回读完整记录（截取 CLOB metadata_json 前 4000 字符）并补齐触发者公开资料。
async function v2MapNotificationById(
  connection: oracledb.Connection,
  viewerId: number,
  notificationId: number
): Promise<V2Notification | null> {
  const row = await v2One(
    connection,
    `
    SELECT
      notification_id,
      actor_id,
      type,
      title,
      message,
      resource_type,
      resource_id,
      priority,
      is_read,
      read_at,
      deleted_at,
      DBMS_LOB.SUBSTR(metadata_json, 4000, 1) AS metadata_json,
      created_at
    FROM n_notifications
    WHERE notification_id = :notification_id
    `,
    { notification_id: notificationId }
  );
  if (!row) return null;

  return await v2MapNotification(
    row,
    row.ACTOR_ID
      ? await v2GetPublicUser(
          connection,
          viewerId,
          v2Number(row.ACTOR_ID)
        )
      : null
  );
}

// 向目标用户发布实时通知事件：按需检查推送偏好后，附带本节点 server_id 同时推送本地 WS 会话与 Redis 频道（供其他节点转发并去重）。
export async function v2PublishNotificationEvent(
  connection: oracledb.Connection,
  userId: number,
  type: WSMessage['type'],
  data: Record<string, unknown>,
  respectPushSetting = false
): Promise<void> {
  if (respectPushSetting) {
    // 兼容顶层 notification_type 与嵌套 notification.type 两种载荷格式以解析通知类型。
    const notificationType = v2String(
      data.notification_type ??
        (data.notification &&
        typeof data.notification === 'object' &&
        !Array.isArray(data.notification)
          ? (data.notification as Record<string, unknown>).type
          : '')
    );
    const delivery = await v2NotificationDelivery(
      connection,
      userId,
      notificationType
    );
    if (!delivery.canPush) return;
  }

  const message: WSMessage = {
    type,
    data: {
      ...data,
      server_id: WS_SERVER_ID
    },
    timestamp: Date.now()
  };

  // 先本地直推降低延迟，再广播至 Redis 同步其他服务实例上的在线连接。
  await sendWsNotificationToUser(userId, message);
  await publishMessage(notificationRedisChannel(userId), message);
}

// 一步式创建并推送通知：自动提交落库后立即触发未读提示与实时推送，适用于非外层事务包裹场景。
export async function v2CreateNotification(
  connection: oracledb.Connection,
  input: V2CreateNotificationInput
): Promise<V2Notification | null> {
  const stored = await v2StoreNotification(connection, input, true);
  if (!stored) return null;
  await v2DeliverStoredNotification(connection, stored);
  return stored.notification;
}

// 两阶段通知的中间态句柄，用于在业务事务提交后补发未读提示与实时推送。
interface StoredNotification {
  userId: number;
  notificationType: string;
  notification: V2Notification | null;
  canPush: boolean;
  pendingHint: boolean;
}

// 两阶段通知的第二阶段：在数据库事务提交后执行，补发延迟的未读提示并按用户推送开关广播新通知事件。
export async function v2DeliverStoredNotification(
  connection: oracledb.Connection,
  stored: StoredNotification
): Promise<void> {
  if (stored.pendingHint) hintUser(stored.userId);
  if (!stored.notification || !stored.canPush) return;
  await v2PublishNotificationEvent(connection, stored.userId, 'notification_created', {
    notification: stored.notification,
    notification_type: stored.notificationType
  });
}

// 两阶段通知的第一阶段：过滤非法接收者与自触发通知，校验偏好后写入 n_notifications；
// autoCommit=false 时挂入外层事务并延迟 hintUser（由 pendingHint 标记），防止事务回滚导致提前推送脏提示。
export async function v2StoreNotification(
  connection: oracledb.Connection,
  input: V2CreateNotificationInput,
  autoCommit: boolean
): Promise<StoredNotification | null> {
  // 忽略无效用户 ID 及自己触发给自己的通知。
  if (input.userId <= 0) return null;
  if (input.actorId && input.actorId === input.userId) {
    return null;
  }

  const delivery = await v2NotificationDelivery(
    connection,
    input.userId,
    input.type
  );
  if (!delivery.canStore) return null;

  const notificationId = await v2NextId(
    connection,
    'seq_notification_id'
  );
  await v2Execute(
    connection,
    `
    INSERT INTO n_notifications (
      notification_id,
      user_id,
      actor_id,
      type,
      title,
      message,
      resource_type,
      resource_id,
      priority,
      metadata_json
    ) VALUES (
      :notification_id,
      :user_id,
      :actor_id,
      :type,
      :title,
      :message,
      :resource_type,
      :resource_id,
      :priority,
      :metadata_json
    )
    `,
    {
      notification_id: notificationId,
      user_id: input.userId,
      actor_id: input.actorId ?? null,
      type: input.type,
      title: input.title,
      message: input.message,
      resource_type: input.resourceType ?? null,
      resource_id: input.resourceId ?? null,
      priority: input.priority ?? 'normal',
      metadata_json: input.metadata
        ? JSON.stringify(input.metadata)
        : null
    },
    autoCommit
  );
  if (autoCommit) hintUser(input.userId);

  const notification = await v2MapNotificationById(
    connection,
    input.userId,
    notificationId
  );
  return {userId: input.userId, notificationType: input.type, notification, canPush: delivery.canPush, pendingHint: !autoCommit};
}

// 分页查询当前用户的通知列表，支持按类型、仅未读与回收站（show_deleted）筛选，单次 SQL 同时返回分页数据与总条数。
export async function v2ListNotifications(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2Notification[]>> {
  const auth = v2Auth(event);
  const page = v2Page(event);
  const type = v2QueryString(event, 'type', 'all');
  const unreadOnly =
    v2QueryString(event, 'unread_only', 'false') === 'true';
  const showDeleted =
    v2QueryString(event, 'show_deleted', 'false') ===
    'true';
  const filters = [
    'user_id = :user_id',
    showDeleted
      ? 'deleted_at IS NOT NULL'
      : 'deleted_at IS NULL'
  ];
  const binds: Record<string, string | number> = {
    user_id: auth.userId
  };
  if (type && type !== 'all') {
    filters.push('type = :type');
    binds.type = type;
  }
  if (unreadOnly) {
    filters.push('is_read = 0');
  }
  const whereClause = filters.join('\n      AND ');
  const rows = await v2Rows(
    connection,
    `
    WITH ranked AS (
      SELECT notification_id,
        ROW_NUMBER() OVER (ORDER BY created_at DESC, notification_id DESC) AS rn
      FROM n_notifications
      WHERE ${whereClause}
    )
    SELECT n.notification_id, n.actor_id, n.type, n.title, n.message,
      n.resource_type, n.resource_id, n.priority, n.is_read, n.read_at, n.deleted_at,
      DBMS_LOB.SUBSTR(n.metadata_json, 4000, 1) AS metadata_json, n.created_at, totals.total
    FROM (SELECT COUNT(*) AS total FROM ranked) totals
    LEFT JOIN ranked page_rows ON page_rows.rn BETWEEN :start_row AND :end_row
    LEFT JOIN n_notifications n ON n.notification_id = page_rows.notification_id
    ORDER BY page_rows.rn
    `,
    {
      ...binds,
      start_row: page.start,
      end_row: page.end
    }
  );
  // 过滤总计 LEFT JOIN 产生的空行（当总数存在但当前页越界或无数据时），再并发补齐触发者资料。
  const total = v2Number(rows[0]?.TOTAL);
  const notifications = await Promise.all(
    rows.filter(row => row.NOTIFICATION_ID != null).map(async row =>
      v2MapNotification(
        row,
        row.ACTOR_ID
          ? await v2GetPublicUser(
              connection,
              auth.userId,
              v2Number(row.ACTOR_ID)
            )
          : null
      )
    )
  );
  return v2Ok(
    notifications,
    'success',
    v2PageMeta(page.page, page.page_size, total)
  );
}

// 更新单条通知的已读/未读状态并维护 read_at，校验归属权后刷新未读提示并广播实时同步事件。
export async function v2SetNotificationReadStatus(
  event: H3Event,
  connection: oracledb.Connection,
  notificationId: number
): Promise<V2Response<V2NotificationReadData>> {
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const payload: V2NotificationReadPayload = {
    is_read: v2Boolean(body.is_read)
  };
  const updated = await v2Execute(
    connection,
    `
    UPDATE n_notifications
    SET is_read = :is_read,
        read_at = CASE WHEN :is_read = 1 THEN CURRENT_TIMESTAMP ELSE NULL END
    WHERE notification_id = :notification_id
      AND user_id = :user_id
    `,
    {
      is_read: payload.is_read ? 1 : 0,
      notification_id: notificationId,
      user_id: auth.userId
    }
  );
  if (updated === 0) v2NotFound('通知不存在');
  hintUser(auth.userId);
  const row = await v2One(
    connection,
    `
    SELECT notification_id, is_read, read_at
    FROM n_notifications
    WHERE notification_id = :notification_id
      AND user_id = :user_id
    `,
    { notification_id: notificationId, user_id: auth.userId }
  );
  if (!row) v2NotFound('通知不存在');
  const data = {
    notification_id: v2Number(row.NOTIFICATION_ID),
    is_read: v2Number(row.IS_READ),
    read_at: v2DateString(row.READ_AT)
  };
  await v2PublishNotificationEvent(
    connection,
    auth.userId,
    'notification_read_status_updated',
    data
  );
  return v2Ok(data);
}

// 批量更新通知已读/未读状态：未传 notification_ids 或为空数组时更新全部未删通知，否则限定最多 1000 条正整数 ID 逐条更新。
export async function v2BatchSetNotificationReadStatus(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2NotificationBatchReadData>> {
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const ids = body.notification_ids;
  if (ids !== undefined && (
    !Array.isArray(ids) || ids.length > 1000 ||
    ids.some(id => typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
  )) v2BadRequest('notification_ids 参数错误');
  const payload: V2NotificationBatchReadPayload = {
    notification_ids: ids as number[] | undefined,
    is_read: v2Boolean(body.is_read)
  };
  const isRead = payload.is_read ? 1 : 0;
  // 全量标记分支：一次性更新当前用户所有未删除通知并广播 all=true 事件。
  if (
    !payload.notification_ids ||
    payload.notification_ids.length === 0
  ) {
    const updated = await v2Execute(
      connection,
      `
      UPDATE n_notifications
      SET is_read = :is_read,
          read_at = CASE WHEN :is_read = 1 THEN CURRENT_TIMESTAMP ELSE NULL END
      WHERE user_id = :user_id
        AND deleted_at IS NULL
      `,
      { is_read: isRead, user_id: auth.userId }
    );
    if (updated) hintUser(auth.userId);
    await v2PublishNotificationEvent(
      connection,
      auth.userId,
      'notifications_read_status_updated',
      {
        all: true,
        is_read: isRead,
        updated_count: updated
      }
    );
    return v2Ok({ updated_count: updated });
  }

  // 指定 ID 列表分支：按归属用户逐条更新，仅在确实发生行变更时刷新未读提示。
  let updated = 0;
  for (const notificationId of payload.notification_ids) {
    const affected = await v2Execute(
      connection,
      `
      UPDATE n_notifications
      SET is_read = :is_read,
          read_at = CASE WHEN :is_read = 1 THEN CURRENT_TIMESTAMP ELSE NULL END
      WHERE notification_id = :notification_id
        AND user_id = :user_id
      `,
      {
        is_read: isRead,
        notification_id: notificationId,
        user_id: auth.userId
      }
    );
    updated += affected;
    if (affected) hintUser(auth.userId);
  }
  await v2PublishNotificationEvent(
    connection,
    auth.userId,
    'notifications_read_status_updated',
    {
      notification_ids: payload.notification_ids,
      is_read: isRead,
      updated_count: updated
    }
  );
  return v2Ok({ updated_count: updated });
}

// 软删除当前用户的单条未删通知（写入 deleted_at），并广播删除事件同步多端状态。
export async function v2DeleteNotification(
  event: H3Event,
  connection: oracledb.Connection,
  notificationId: number
): Promise<V2Response<null>> {
  const auth = v2Auth(event);
  const updated = await v2Execute(
    connection,
    `
    UPDATE n_notifications
    SET deleted_at = CURRENT_TIMESTAMP
    WHERE notification_id = :notification_id
      AND user_id = :user_id
      AND deleted_at IS NULL
    `,
    {
      notification_id: notificationId,
      user_id: auth.userId
    }
  );
  if (updated === 0) v2NotFound('通知不存在');
  hintUser(auth.userId);
  const row = await v2One(
    connection,
    `
    SELECT deleted_at
    FROM n_notifications
    WHERE notification_id = :notification_id
      AND user_id = :user_id
    `,
    { notification_id: notificationId, user_id: auth.userId }
  );
  await v2PublishNotificationEvent(
    connection,
    auth.userId,
    'notification_deleted',
    {
      notification_id: notificationId,
      deleted_at: v2DateString(row?.DELETED_AT)
    }
  );
  return v2Null('notification deleted');
}

// 从回收站恢复当前用户的单条已软删通知（清空 deleted_at），刷新未读提示并广播恢复事件。
export async function v2RestoreNotification(
  event: H3Event,
  connection: oracledb.Connection,
  notificationId: number
): Promise<
  V2Response<{
    notification_id: number;
    deleted_at: null;
  }>
> {
  const auth = v2Auth(event);
  const updated = await v2Execute(
    connection,
    `
    UPDATE n_notifications
    SET deleted_at = NULL
    WHERE notification_id = :notification_id
      AND user_id = :user_id
    `,
    {
      notification_id: notificationId,
      user_id: auth.userId
    }
  );
  if (updated === 0) v2NotFound('通知不存在');
  hintUser(auth.userId);
  const data = {
    notification_id: notificationId,
    deleted_at: null
  };
  await v2PublishNotificationEvent(
    connection,
    auth.userId,
    'notification_restored',
    data
  );
  return v2Ok(data);
}

// 通知路由参数与辅助字段解析工具函数，供路由层复用。
export function v2NotificationId(value: string): number {
  return v2RequiredNumber(value, 'notification_id');
}

export function v2NotificationMetadata(
  value: unknown
): V2Json | null {
  return v2JsonValue(value);
}

export function v2NotificationType(value: unknown): string {
  return v2String(value);
}
