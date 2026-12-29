import { allowsCommunityAlert, isCommunityAlert } from '../b31/notification-preferences';
import { b31DraftEnabled } from '~/server/utils/b31-draft';
import { logWarn } from '~/server/utils/logging';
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

function notificationRedisChannel(userId: number): string {
  return `${REDIS_CHANNELS.USER_MESSAGE}${userId}`;
}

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

  if (!row) {
    return {
      canStore: false,
      canPush: false
    };
  }

  const canStore = v2Boolean(row.TYPE_ENABLED ?? 1);
  const canPush = canStore && v2Boolean(row.PUSH_NOTIFICATION_ENABLED ?? 1);
  return { canStore, canPush };
}

async function communityPushAllowed(connection: oracledb.Connection, userId: number, type: string) {
  try {
    const prefs = await v2One(
      connection,
      `SELECT user_id, mentions, replies, likes, follows, direct_messages, group_events,
              push_enabled, quiet_hours_enabled, quiet_start, quiet_end, timezone
         FROM n_user_notif_prefs WHERE user_id = :user_id`,
      { user_id: userId }
    );
    return !prefs || (Number(prefs.USER_ID) === userId && allowsCommunityAlert(type, prefs));
  } catch {
    // A missing table or corrupt window must not break inbox writes or bypass a mute.
    return false;
  }
}

async function enqueueCommunityPush(connection: oracledb.Connection, notificationId: number, userId: number) {
  try {
    // One statement gives Oracle statement-level rollback. The caller owns the
    // transaction, including when the inbox write is part of a direct message.
    await v2Execute(connection, `INSERT /*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_delivery_outbox, uq_push_delivery_target) */
      INTO n_push_delivery_outbox (notification_id, user_id, subscription_id, expires_at)
      SELECT n.notification_id, s.user_id, s.subscription_id, SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '1' DAY
      FROM n_notifications n
      JOIN n_users u ON u.user_id=n.user_id AND u.is_active=1 AND u.status='active'
      JOIN n_push_subscriptions s ON s.user_id=n.user_id
      LEFT JOIN n_user_settings us ON us.user_id = s.user_id
      LEFT JOIN n_notification_preferences np ON np.user_id=n.user_id AND np.notification_type=n.type
      WHERE n.notification_id=:notification_id AND n.user_id=:user_id AND n.deleted_at IS NULL AND n.is_read=0
        AND NVL(us.push_notification_enabled, 1) = 1 AND NVL(np.is_enabled, 1) = 1
        AND s.platform IN ('web_push','fcm','apns')`, { notification_id: notificationId, user_id: userId }, false);
  } catch {
    // A delivery failure must not roll back the inbox or suppress its WS event.
    logWarn('notification:push-outbox-unavailable', {});
  }
}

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

export async function v2PublishNotificationEvent(
  connection: oracledb.Connection,
  userId: number,
  type: WSMessage['type'],
  data: Record<string, unknown>,
  respectPushSetting = false
): Promise<void> {
  if (respectPushSetting) {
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
    if (!delivery.canPush || (isCommunityAlert(notificationType) &&
        !await communityPushAllowed(connection, userId, notificationType))) return;
  }

  const message: WSMessage = {
    type,
    data: {
      ...data,
      server_id: WS_SERVER_ID
    },
    timestamp: Date.now()
  };

  await sendWsNotificationToUser(userId, message);
  await publishMessage(notificationRedisChannel(userId), message);
}

export async function v2CreateNotification(
  connection: oracledb.Connection,
  input: V2CreateNotificationInput
): Promise<V2Notification | null> {
  const stored = await v2StoreNotification(connection, input, true);
  if (!stored) return null;
  await v2DeliverStoredNotification(connection, stored);
  return stored.notification;
}

interface StoredNotification {
  userId: number;
  notificationType: string;
  notification: V2Notification | null;
  canPush: boolean;
  pendingHint: boolean;
}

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

export async function v2StoreNotification(
  connection: oracledb.Connection,
  input: V2CreateNotificationInput,
  autoCommit: boolean
): Promise<StoredNotification | null> {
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
  const community = delivery.canPush && isCommunityAlert(input.type);
  const enqueue = community && process.env.NEKO_PUSH_ENQUEUE === '1' && b31DraftEnabled();
  const inserted = await v2Execute(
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
    autoCommit && !enqueue
  );
  if (inserted !== 1) throw new Error('Notification insert failed');
  if (community) {
    delivery.canPush = await communityPushAllowed(connection, input.userId, input.type);
    if (delivery.canPush && enqueue) await enqueueCommunityPush(connection, notificationId, input.userId);
    if (autoCommit && enqueue) await connection.commit();
  }
  if (autoCommit) hintUser(input.userId);

  const notification = await v2MapNotificationById(
    connection,
    input.userId,
    notificationId
  );
  return {userId: input.userId, notificationType: input.type, notification, canPush: delivery.canPush, pendingHint: !autoCommit};
}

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
