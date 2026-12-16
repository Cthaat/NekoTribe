// 本文件负责用户在线状态（Presence）的计算、认证会话活跃续期以及实时状态广播。
// 核心流程：通过 n_auth_sessions.last_accessed_at 与 n_user_settings.show_online_status 综合判定 online/offline/hidden，
// 并在状态变更后通过本机 WebSocket 与 Redis Pub/Sub 双通道向所有实例尽力推送 presence_update 事件。

import type oracledb from 'oracledb';
import { ACTIVE_SESSION_ACCOUNT_SQL } from '../../utils/auth-session';
import type { WSMessage } from '~/server/utils/redis';
import {
  REDIS_CHANNELS,
  publishMessage
} from '~/server/utils/redis';
import {
  WS_SERVER_ID,
  sendWsToAll,
  sessionManager
} from '~/server/utils/wsSession';
import {
  v2Boolean,
  v2DateString,
  v2Execute,
  v2One,
  v2ServerError
} from '~/server/utils/v2';

// 用户对外可见的在线状态：在线、离线或隐私隐藏
export type V2OnlineStatus = 'online' | 'offline' | 'hidden';

// 用户在线状态快照载体
export interface V2PresenceState {
  user_id: number;
  online_status: V2OnlineStatus;
  last_seen_at: string | null;
}

// 判定会话仍处于在线状态的活跃时间窗口（秒）
const ONLINE_WINDOW_SECONDS = 90;

/**
 * 续期指定认证会话的 `last_accessed_at` 时间戳，仅对未吊销且账号仍处于有效状态的会话生效。
 */
export async function v2TouchAuthSession(
  connection: oracledb.Connection,
  sessionId: string
): Promise<void> {
  await v2Execute(
    connection,
    `
    UPDATE n_auth_sessions
    SET last_accessed_at = CURRENT_TIMESTAMP
    WHERE session_id = :session_id
      AND revoked_at IS NULL
      AND ${ACTIVE_SESSION_ACCOUNT_SQL}
    `,
    { session_id: sessionId }
  );
}

/**
 * 查询指定用户的当前在线状态与最近活跃时间。
 * 当用户关闭“显示在线状态”隐私开关时，强制返回 `hidden` 并置空 `last_seen_at`；
 * 否则在 90 秒内存在未吊销活跃会话时返回 `online`，其余返回 `offline`。
 */
export async function v2GetUserPresence(
  connection: oracledb.Connection,
  userId: number
): Promise<V2PresenceState> {
  const row = await v2One(
    connection,
    `
    SELECT
      NVL(us.show_online_status, 1) AS show_online_status,
      (
        SELECT MAX(s.last_accessed_at)
        FROM n_auth_sessions s
        WHERE s.user_id = u.user_id
          AND s.revoked_at IS NULL
      ) AS last_seen_at,
      CASE
        WHEN NVL(us.show_online_status, 1) <> 1 THEN 'hidden'
        WHEN EXISTS (
          SELECT 1
          FROM n_auth_sessions s
          WHERE s.user_id = u.user_id
            AND s.revoked_at IS NULL
            AND s.last_accessed_at >=
              CURRENT_TIMESTAMP - NUMTODSINTERVAL(:online_window_seconds, 'SECOND')
        ) THEN 'online'
        ELSE 'offline'
      END AS online_status
    FROM n_users u
    LEFT JOIN n_user_settings us ON us.user_id = u.user_id
    WHERE u.user_id = :user_id
    `,
    {
      user_id: userId,
      online_window_seconds: ONLINE_WINDOW_SECONDS
    }
  );

  // 用户不存在时返回安全的离线兜底态
  if (!row) {
    return {
      user_id: userId,
      online_status: 'offline',
      last_seen_at: null
    };
  }

  const showOnlineStatus = v2Boolean(row.SHOW_ONLINE_STATUS);
  const status = row.ONLINE_STATUS;
  if (status !== 'online' && status !== 'offline' && status !== 'hidden') v2ServerError();
  // 应用层再次按隐私开关兜底，确保 hidden 状态下绝不泄露 last_seen_at
  return {
    user_id: userId,
    online_status: showOnlineStatus ? status : 'hidden',
    last_seen_at: showOnlineStatus && status !== 'hidden'
      ? v2DateString(row.LAST_SEEN_AT)
      : null
  };
}

/**
 * 构造并校验 `presence_update` WebSocket 广播消息，附带源节点 `server_id` 防止跨实例回环。
 */
export function v2PresenceMessage(
  presence: V2PresenceState,
  serverId: string,
  timestamp: number
): WSMessage {
  if (!presence || !Number.isSafeInteger(presence.user_id) || presence.user_id <= 0 ||
      !['online', 'offline', 'hidden'].includes(presence.online_status) ||
      typeof serverId !== 'string' || serverId.length === 0 ||
      !Number.isSafeInteger(timestamp) || timestamp < 0 ||
      (presence.online_status !== 'hidden' && presence.last_seen_at !== null && typeof presence.last_seen_at !== 'string')) {
    throw new Error('Invalid presence event');
  }
  return {
    type: 'presence_update',
    data: {
      user_id: presence.user_id,
      online_status: presence.online_status,
      // 隐藏状态下强制擦除最后在线时间
      last_seen_at: presence.online_status === 'hidden' ? null : presence.last_seen_at,
      server_id: serverId
    },
    timestamp
  };
}

/**
 * 读取并向本机 WS 客户端及 Redis `PRESENCE` 频道广播用户在线状态变更。
 * 若用户设置为 `hidden`，`overrideStatus` 不会覆盖隐私隐藏状态；广播阶段对各通道独立容错。
 */
export async function v2PublishUserPresence(
  connection: oracledb.Connection,
  userId: number,
  overrideStatus?: Exclude<V2OnlineStatus, 'hidden'>
): Promise<V2PresenceState> {
  const current = await v2GetUserPresence(connection, userId);
  // 隐私隐藏优先级最高：仅当未隐藏且显式指定覆写状态（如连接建立/断开瞬间）时替换 online_status
  const presence: V2PresenceState =
    current.online_status === 'hidden' || !overrideStatus
      ? current
      : {
          ...current,
          online_status: overrideStatus
        };
  let message: WSMessage;
  try {
    message = v2PresenceMessage(presence, WS_SERVER_ID, Date.now());
  } catch {
    console.warn('presence delivery unavailable');
    return presence;
  }
  // The settings transaction is already committed. Each transport is best
  // effort; one failure must not suppress the other or replay the mutation.
  try {
    sendWsToAll(message);
  } catch {
    console.warn('presence delivery unavailable');
  }
  try {
    await publishMessage(REDIS_CHANNELS.PRESENCE, message);
  } catch {
    console.warn('presence delivery unavailable');
  }
  return presence;
}

/** 检查指定用户在当前服务节点的 WebSocket 会话管理器中是否存在活跃连接。 */
export function v2IsUserOnlineInCurrentServer(userId: number): boolean {
  return sessionManager.isUserOnline(userId);
}
