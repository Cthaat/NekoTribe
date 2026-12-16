// V2 聊天核心服务：同时承载群组聊天频道（频道 CRUD、成员在线状态、消息/话题读写、编辑/删除/置顶/表情回应、
// 免打扰、已读游标及 WebSocket 投递投影）与一对一私聊（会话创建、消息收发/删除、附件/回复/表情扩展、已读回执与通知）。
// 上游由 server/api/v2/chat/** 路由及 WebSocket 网关鉴权层调用；下游依赖 Oracle 事务锁、Redis Pub/Sub 与未读提示机制。
// 关键不变量：
// 1. 群组写路径统一按“n_groups -> n_group_members -> 消息/话题 -> 升序媒体 ID”顺序加行锁，杜绝死锁；
// 2. 所有实时事件广播（WS/Redis）与未读提示（hintUser/hintAudience）均严格在数据库 commit 之后触发；
// 3. 私聊会话以 (min(u1, u2), max(u1, u2)) 规范化双人主键，纯附件私信以单空格占位规避 Oracle 空串等同 NULL 限制。

import { hintUser, hintAudience } from './unread-hints';
import { requirePublishAccess } from './moderation-publish-policy';
import { requireFeatureSchema } from '~/server/database/readiness';
import directRealtimeAccess from '../../../specifications/requirements/direct-realtime-access.json';
import directDelete from '../../../specifications/requirements/direct-message-delete.json';
import chatRealtimeDetails from '../../../specifications/requirements/chat-realtime-details.json';
import type { H3Event } from 'h3';
import { getQuery, readRawBody, setResponseHeader } from 'h3';
import type oracledb from 'oracledb';
import type {
  V2ApiResponse as V2Response,
  V2ChatChannel,
  V2ChatChannelLastMessage,
  V2ChatChannelMuteData,
  V2ChatChannelType,
  V2ChatGroup,
  V2ChatMember,
  V2ChatMessage,
  V2ChatReactionSummary,
  V2ChatReadStatusData,
  V2CreateChatChannelPayload,
  V2CreateDirectConversationPayload,
  V2DirectConversation,
  V2DirectLastMessage,
  V2DirectMessage,
  V2DirectReadStatus,
  V2GroupRole,
  V2MediaAsset
} from '../../../app/types/v2';
import { normalizeStoragePublicUrl } from '~/server/storage';
import type { WSMessage } from '~/server/utils/redis';
import {
  REDIS_CHANNELS,
  publishMessage
} from '~/server/utils/redis';
import {
  WS_SERVER_ID,
  sendWsToRoom,
  sendWsToUser
} from '~/server/utils/wsSession';
import type { V2DbRecord } from '~/server/utils/v2';
import {
  v2Auth,
  v2BadRequest,
  v2Body,
  v2BoolNumber,
  v2Boolean,
  v2Count,
  v2Conflict,
  v2DateString,
  v2Execute,
  v2Forbidden,
  v2NextId,
  v2NotFound,
  v2Null,
  v2Number,
  v2Ok,
  v2One,
  v2Page,
  v2PageMeta,
  v2RequiredString,
  v2RouterParam,
  v2Rows,
  v2ServerError,
  v2String
} from '~/server/utils/v2';
import { v2MapMedia, v2MapPublicUser } from '~/server/models/v2';
import { v2DeliverStoredNotification, v2StoreNotification } from './notifications';
import { canBindMedia } from './private-media-binding';
import { chatMessageSearch } from './chat-message-search';
import { readActiveSession, type AccessSessionClaims } from '../../utils/auth-session';
import { channelReadVisibility, storedThreadRootGuard, type ChannelReadVisibility } from './chat-thread-visibility';
import {
  assertChannelThreadReferences, lockChannelThreadReferences, parseChannelMessageBody, threadRootFromBody
} from './chat-thread-write';
import { requireRecordedChatThreads } from './chat-discovery-read';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { channelManagementRoles, channelMemberEligibility, channelMemberFrom } from './chat-channel-visibility';
import { attachDirectMessageExtras, directMessageEmoji, directMessageExtras, directMessageIds, directMessageInput,
  hydrateDirectMessageExtras, lockDirectAttachments } from './direct-message-extras';

/** 已鉴权的群组成员身份上下文（`canManage` 对应 owner/admin/moderator）。 */
interface ChatMembership {
  groupId: number;
  role: V2GroupRole;
  status: string;
  canManage: boolean;
}

/** 已鉴权的群组频道访问上下文，在成员身份基础上附带频道类型与私密属性。 */
interface ChatChannelAccess extends ChatMembership {
  channelId: number;
  channelType: V2ChatChannelType;
  isPrivate: boolean;
}

/** 校验并规范化频道类型枚举，非法值抛出 400。 */
function v2NormalizeChatChannelType(
  value: string
): V2ChatChannelType {
  if (
    value === 'text' ||
    value === 'announcement' ||
    value === 'voice' ||
    value === 'video'
  ) {
    return value;
  }
  v2BadRequest('type 参数错误');
}

/** 生成群聊频道在本地 WebSocket 会话管理中的房间标识。 */
function v2ChatRoomId(channelId: number): string {
  return `chat:channel:${channelId}`;
}

/** 生成群聊频道对应的 Redis Pub/Sub 跨实例广播通道名。 */
function v2ChatRedisChannel(channelId: number): string {
  return `${REDIS_CHANNELS.CHAT_CHANNEL}${channelId}`;
}

/** 将频道最新一条消息的数据库列映射为 `V2ChatChannelLastMessage` 摘要，无消息时返回 null。 */
function v2ChatLastMessage(
  row: V2DbRecord
): V2ChatChannelLastMessage | null {
  const messageId = v2Number(row.LAST_MESSAGE_ID);
  if (!messageId) return null;
  return {
    message_id: messageId,
    content: v2String(row.LAST_MESSAGE_CONTENT),
    author_name: v2String(row.LAST_MESSAGE_AUTHOR),
    created_at: v2DateString(row.LAST_MESSAGE_AT) || ''
  };
}

/** 将频道查询行映射为对外返回的 `V2ChatChannel` 对象。 */
function v2MapChatChannel(
  row: V2DbRecord,
  canManage: boolean
): V2ChatChannel {
  return {
    channel_id: v2Number(row.CHANNEL_ID),
    group_id: v2Number(row.GROUP_ID),
    name: v2String(row.NAME),
    type: v2NormalizeChatChannelType(v2String(row.CHANNEL_TYPE)),
    category: v2String(row.CATEGORY, '文字频道'),
    position: v2Number(row.POSITION),
    is_private: v2Boolean(row.IS_PRIVATE),
    is_muted_by_me: v2Boolean(row.IS_MUTED_BY_ME),
    unread_count: v2Number(row.UNREAD_COUNT),
    last_message: v2ChatLastMessage(row),
    created_at: v2DateString(row.CREATED_AT) || '',
    updated_at: v2DateString(row.UPDATED_AT) || '',
    can_manage: canManage
  };
}

/**
 * 将群聊成员行映射为 `V2ChatMember`。
 * 若用户选择隐藏在线状态（`hidden`），强制将 `last_seen_at` 置空以保护隐私。
 */
function v2MapChatMember(row: V2DbRecord): V2ChatMember {
  const status = v2String(row.STATUS);
  const onlineStatus = (() => {
    const value = v2String(row.ONLINE_STATUS);
    if (value === 'online' || value === 'hidden') return value;
    return 'offline';
  })();
  const avatar = v2String(row.AVATAR_URL);
  return {
    user_id: v2Number(row.USER_ID),
    username: v2String(row.USERNAME),
    display_name: v2String(row.DISPLAY_NAME),
    avatar_url: avatar ? normalizeStoragePublicUrl(avatar) : null,
    role: v2String(row.ROLE, 'member') as V2GroupRole,
    status,
    online_status: onlineStatus,
    last_seen_at:
      onlineStatus === 'hidden'
        ? null
        : v2DateString(row.LAST_SEEN_AT)
  };
}

/** 为数字数组构造安全命名绑定占位符列表（`:prefix_0, :prefix_1, ...`）并写入 `binds` 对象。 */
function v2InPlaceholders(
  prefix: string,
  values: number[],
  binds: Record<string, number | string>
): string {
  return values
    .map((value, index) => {
      const key = `${prefix}_${index}`;
      binds[key] = value;
      return `:${key}`;
    })
    .join(', ');
}

/**
 * 校验用户是否为目标活跃群组的有效成员（active 或 muted），非成员直接抛出 403。
 * 当 `lock=true` 时锁定 `n_group_members.role` 行，防止事务期间角色变更或被移出群组。
 */
async function v2ChatMembership(
  connection: oracledb.Connection,
  userId: number,
  groupId: number,
  lock = false
): Promise<ChatMembership> {
  const row = await v2One(
    connection,
    `
    SELECT
      gm.group_id,
      gm.role,
      gm.status,
      CASE
        WHEN gm.role IN ('owner', 'admin', 'moderator') THEN 1
        ELSE 0
      END AS can_manage
    FROM n_group_members gm
    JOIN n_groups g ON g.group_id = gm.group_id
    WHERE gm.user_id = :user_id
      AND gm.group_id = :group_id
      AND gm.status IN ('active', 'muted')
      AND g.is_active = 1
      AND g.is_deleted = 0
    ${lock ? 'FOR UPDATE OF gm.role' : ''}
    `,
    { user_id: userId, group_id: groupId }
  );
  if (!row) v2Forbidden('无权访问该群组聊天');

  return {
    groupId,
    role: v2String(row.ROLE, 'member') as V2GroupRole,
    status: v2String(row.STATUS),
    canManage: v2Boolean(row.CAN_MANAGE)
  };
}

/**
 * 懒初始化群组默认频道（“公告板”与“综合讨论”）。
 * 采用双重检查锁定：先无锁计数快速返回；若为 0 则锁定 `n_groups FOR UPDATE` 后再次计数，
 * 避免多个成员同时打开新群聊时并发重复创建默认频道。
 */
async function v2EnsureDefaultChatChannels(
  connection: oracledb.Connection,
  groupId: number,
  userId: number
): Promise<void> {
  // 快速路径：已有未删除频道时直接跳过加锁
  const count = await v2Count(
    connection,
    `
    SELECT COUNT(*) AS total
    FROM n_chat_channels
    WHERE group_id = :group_id
      AND is_deleted = 0
    `,
    { group_id: groupId }
  );
  if (count > 0) return;

  // 慢路径：锁定群组主行串行化默认频道初始化
  const group = await v2One(
    connection,
    `
    SELECT owner_id
    FROM n_groups
    WHERE group_id = :group_id
      AND is_active = 1
      AND is_deleted = 0
    FOR UPDATE
    `,
    { group_id: groupId }
  );
  if (!group) v2NotFound('群组不存在');

  // 获锁后二次复检：若并发请求已完成创建则回滚释放行锁
  const latestCount = await v2Count(
    connection,
    'SELECT COUNT(*) AS total FROM n_chat_channels WHERE group_id = :group_id AND is_deleted = 0',
    { group_id: groupId }
  );
  if (latestCount > 0) {
    await connection.rollback();
    return;
  }

  const ownerId = v2Number(group.OWNER_ID);
  const defaults: Array<{
    name: string;
    type: V2ChatChannelType;
    category: string;
    position: number;
  }> = [
    {
      name: '公告板',
      type: 'announcement',
      category: '公告',
      position: 10
    },
    {
      name: '综合讨论',
      type: 'text',
      category: '文字频道',
      position: 20
    }
  ];

  try {
    await v2ChatMembership(connection, userId, groupId);
    for (const item of defaults) {
    const channelId = await v2NextId(
      connection,
      'seq_chat_channel_id'
    );
    await v2Execute(
      connection,
      `
      INSERT INTO n_chat_channels (
        channel_id,
        group_id,
        name,
        channel_type,
        category,
        position,
        created_by
      ) VALUES (
        :channel_id,
        :group_id,
        :name,
        :channel_type,
        :category,
        :position,
        :created_by
      )
      `,
      {
        channel_id: channelId,
        group_id: groupId,
        name: item.name,
        channel_type: item.type,
        category: item.category,
        position: item.position,
        created_by: ownerId
      },
      false
    );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

/**
 * 校验用户对指定群聊频道的访问权限（群组活跃、成员资格有效、私密频道仅管理员可访问）。
 * - `lockMembership=true` 时锁定成员角色行；
 * - `forThread=true` 时额外查出成员 `joined_at`（用于话题可见性判定），且无权或私密拒绝统一伪装为 404 “话题不存在”。
 */
async function v2RequireChatChannelAccess(
  connection: oracledb.Connection,
  userId: number,
  channelId: number,
  lockMembership = false,
  forThread = false
): Promise<ChatChannelAccess & { joinedAt?: string }> {
  const row = await v2One(
    connection,
    `
    SELECT
      c.channel_id,
      c.group_id,
      c.channel_type,
      c.is_private,
      gm.role,
      gm.status,${forThread ? "\n      TO_CHAR(gm.joined_at, 'YYYY-MM-DD HH24:MI:SS.FF6') AS joined_at," : ''}
      CASE
        WHEN gm.role IN (${channelManagementRoles}) THEN 1
        ELSE 0
      END AS can_manage${channelMemberFrom}
    WHERE c.channel_id = :channel_id
      AND ${channelMemberEligibility}
    ${lockMembership ? 'FOR UPDATE OF gm.role' : ''}
    `,
    { user_id: userId, channel_id: channelId }
  );
  if (!row) {
    if (forThread) v2NotFound('话题不存在');
    v2Forbidden('无权访问该聊天频道');
  }

  const role = v2String(row.ROLE, 'member') as V2GroupRole;
  const canManage = v2Boolean(row.CAN_MANAGE);
  const isPrivate = v2Boolean(row.IS_PRIVATE);
  if (isPrivate && !canManage) {
    if (forThread) v2NotFound('话题不存在');
    v2Forbidden('无权访问私密频道');
  }

  return {
    channelId,
    groupId: v2Number(row.GROUP_ID),
    role,
    status: v2String(row.STATUS),
    canManage,
    channelType: v2NormalizeChatChannelType(
      v2String(row.CHANNEL_TYPE)
    ),
    isPrivate,
    ...(forThread ? { joinedAt: v2String(row.JOINED_AT) } : {})
  };
}

/** 供话题子服务使用的频道鉴权入口，保证返回非空 `joinedAt` 时间字符串。 */
export async function v2ChatThreadAccess(connection: oracledb.Connection, userId: number, channelId: number) {
  const access = await v2RequireChatChannelAccess(connection, userId, channelId, false, true);
  if (!access.joinedAt) v2ServerError();
  return { ...access, joinedAt: access.joinedAt };
}

/** 断言当前成员具备群组管理权限（owner / admin / moderator）。 */
function v2AssertCanManage(access: ChatMembership): void {
  if (!access.canManage) v2Forbidden('需要群组管理权限');
}

/**
 * 断言当前成员可在目标频道发送文字消息：
 * 禁言成员不可发消息、公告频道仅管理员可发消息、语音/视频频道暂不支持文字消息。
 */
function v2AssertCanSend(access: ChatChannelAccess): void {
  if (access.status !== 'active' || (access.channelType === 'announcement' && !access.canManage)) {
    v2Forbidden('当前群组状态不允许发送消息');
  }
  if (
    access.channelType !== 'text' &&
    access.channelType !== 'announcement'
  ) {
    v2BadRequest('该频道类型暂不支持文字消息');
  }
}

/**
 * 向群聊频道广播实时事件：先直推本机 WebSocket 房间内连接，再发布到 Redis 通道供其他节点转发。
 * 负载中附带 `WS_SERVER_ID` 供订阅端去重，防止本节点重复投递。
 */
async function v2PublishChatEvent(
  channelId: number,
  type: WSMessage['type'],
  data: Record<string, unknown>
): Promise<void> {
  const message: WSMessage = {
    type,
    room: v2ChatRoomId(channelId),
    data: {
      ...data,
      channel_id: channelId,
      server_id: WS_SERVER_ID
    },
    timestamp: Date.now()
  };

  sendWsToRoom(v2ChatRoomId(channelId), message);
  await publishMessage(v2ChatRedisChannel(channelId), message);
}

/** 已鉴权的私聊会话参与者上下文（含规范化的低/高用户 ID 及对方 ID）。 */
interface DirectConversationAccess {
  conversationId: number;
  participantUserId: number;
  userLowId: number;
  userHighId: number;
}

/** 生成指定用户在 Redis Pub/Sub 中的私信个人推送通道名。 */
function v2DirectRedisChannel(userId: number): string {
  return `${REDIS_CHANNELS.USER_MESSAGE}${userId}`;
}

/** 查询用户展示名称（优先 display_name，回退 username 或兜底“有人”），用于生成私信通知标题。 */
async function v2UserDisplayName(
  connection: oracledb.Connection,
  userId: number
): Promise<string> {
  const row = await v2One(
    connection,
    `
    SELECT COALESCE(display_name, username) AS name
    FROM n_users
    WHERE user_id = :user_id
    `,
    { user_id: userId }
  );
  return v2String(row?.NAME, '有人');
}

/** 折叠连续空白并截断至 80 字符生成私信通知预览正文。 */
function v2NotificationPreview(content: string): string {
  const normalized = content.replace(/\s+/g, ' ').trim();
  if (normalized.length <= 80) return normalized;
  return `${normalized.slice(0, 80)}...`;
}

/** 映射私聊会话最新消息摘要，去除 Oracle 纯附件占位空格。 */
function v2DirectLastMessage(
  row: V2DbRecord
): V2DirectLastMessage | null {
  const messageId = v2Number(row.LAST_MESSAGE_ID);
  if (!messageId) return null;
  return {
    message_id: messageId,
    content: v2String(row.LAST_MESSAGE_CONTENT).trim(),
    author_name: v2String(row.LAST_MESSAGE_AUTHOR),
    created_at: v2DateString(row.LAST_MESSAGE_AT) || ''
  };
}

/** 将私聊会话联表行映射为对外返回的 `V2DirectConversation`。 */
function v2MapDirectConversation(
  row: V2DbRecord
): V2DirectConversation {
  return {
    conversation_id: v2Number(row.CONVERSATION_ID),
    participant: v2MapPublicUser(row),
    unread_count: v2Number(row.UNREAD_COUNT),
    last_message: v2DirectLastMessage(row),
    created_at: v2DateString(row.CREATED_AT) || '',
    updated_at: v2DateString(row.UPDATED_AT) || ''
  };
}

/**
 * 将私聊消息行映射为 `V2DirectMessage`。
 * 若落库正文为单个空格 `' '`（纯附件私信为绕过 Oracle NOT NULL 空串限制的占位值），还原为空字符串 `''`。
 */
function v2MapDirectMessage(
  row: V2DbRecord,
  viewerId: number
): V2DirectMessage {
  const authorId = v2Number(row.USER_ID);
  return {
    message_id: v2Number(row.MESSAGE_ID),
    conversation_id: v2Number(row.CONVERSATION_ID),
    content: row.CONTENT === ' ' ? '' : v2String(row.CONTENT),
    author: v2MapPublicUser(row),
    is_deleted: v2Boolean(row.IS_DELETED),
    can_delete: authorId === viewerId,
    created_at: v2DateString(row.CREATED_AT) || '',
    updated_at: v2DateString(row.UPDATED_AT) || '',
    edited_at: v2DateString(row.EDITED_AT),
    deleted_at: v2DateString(row.DELETED_AT)
  };
}

/**
 * 向去重后的目标用户列表广播私聊实时事件（同时本地直推 WS 与发布 Redis 个人通道）。
 */
async function v2PublishDirectEvent(
  userIds: number[],
  type: WSMessage['type'],
  data: Record<string, unknown>
): Promise<void> {
  const message: WSMessage = {
    type,
    data: {
      ...data,
      server_id: WS_SERVER_ID
    },
    timestamp: Date.now()
  };

  await Promise.all(
    Array.from(new Set(userIds)).map(async userId => {
      sendWsToUser(userId, message);
      await publishMessage(v2DirectRedisChannel(userId), message);
    })
  );
}

/**
 * 校验发送者是否有权向目标用户发起或发送私信：
 * 1. 禁止给自己发私信；目标账号必须存在且处于活跃状态；
 * 2. 双方存在任一方向拉黑关系（`blocking`/`blocked_by`）时拒绝；
 * 3. 若对方关闭了“允许陌生人私信”，则仅在互关/被对方关注或双方共处至少一个有效群组时放行。
 */
async function v2AssertDirectTargetCanReceive(
  connection: oracledb.Connection,
  senderId: number,
  targetUserId: number
): Promise<void> {
  if (senderId === targetUserId) v2BadRequest('不能给自己发送私信');

  const row = await v2One(
    connection,
    `
    SELECT
      u.user_id,
      NVL(us.allow_dm_from_strangers, 0) AS allow_dm_from_strangers,
      fn_get_user_relationship(:sender_id, u.user_id) AS relation,
      (
        SELECT COUNT(*)
        FROM n_group_members gm_sender
        JOIN n_group_members gm_target
          ON gm_target.group_id = gm_sender.group_id
        JOIN n_groups g
          ON g.group_id = gm_sender.group_id
        WHERE gm_sender.user_id = :sender_id
          AND gm_target.user_id = u.user_id
          AND gm_sender.status IN ('active', 'muted')
          AND gm_target.status IN ('active', 'muted')
          AND g.is_active = 1
          AND g.is_deleted = 0
      ) AS shared_group_count
    FROM n_users u
    LEFT JOIN n_user_settings us ON us.user_id = u.user_id
    WHERE u.user_id = :target_user_id
      AND u.is_active = 1
    `,
    {
      sender_id: senderId,
      target_user_id: targetUserId
    }
  );
  if (!row) v2NotFound('用户不存在');

  const relation = v2String(row.RELATION, 'none');
  if (['blocking', 'blocked_by'].includes(relation)) {
    v2Forbidden('无法向该用户发送私信');
  }

  const acceptsStrangers = v2Boolean(
    row.ALLOW_DM_FROM_STRANGERS
  );
  const isTrusted =
    ['mutual_follow', 'followed_by'].includes(relation) ||
    v2Number(row.SHARED_GROUP_COUNT) > 0;
  if (!acceptsStrangers && !isTrusted) {
    v2Forbidden('对方不接收陌生人私信');
  }
}

/**
 * 软删除当前用户发送的一条私信。
 * 事务内按“会话行 -> 消息行”加锁：仅允许发送者本人删除；已删除消息幂等回滚返回成功；
 * 删除后同步重算会话 `last_message` 并脱敏关联站内通知，提交后再推送未读提示与 `direct_message_deleted` 事件。
 */
export async function v2DeleteDirectMessage(
  event: H3Event, connection: oracledb.Connection, conversationId: number, messageId: number
) {
  const userId = v2Auth(event).userId;
  const conversation = {conversation_id: conversationId};
  const message = {...conversation, message_id: messageId};
  const actor = {user_id: userId};
  let recipient: number;
  try {
    const member = await v2One(connection, directDelete.lockConversation, {...conversation, ...actor});
    if (!member) {
      v2Forbidden('无权访问该私聊会话');
    }
    recipient = v2Number(member.RECIPIENT);
    if (!Number.isSafeInteger(recipient) || recipient <= 0 || recipient === userId) throw new Error('Invalid direct message recipient');
    const row = await v2One(connection, directDelete.lockMessage, message);
    if (!row) v2NotFound('私信不存在');
    if (v2Number(row.SENDER_ID) !== userId) v2Forbidden('无权删除该私信');
    // 幂等处理：消息已处于软删除态时直接释放锁并返回成功
    if (v2Number(row.IS_DELETED) === 1) {
      await connection.rollback();
      return v2Ok(null, 'direct message deleted');
    }
    if (await v2Execute(connection, directDelete.deleteMessage, {...message, ...actor}, false) !== 1 ||
        await v2Execute(connection, directDelete.refreshConversation, conversation, false) !== 1) {
      throw new Error('Direct message delete affected an unexpected number of rows');
    }
    // 同步清理已落库的私信通知正文，防止已撤回内容继续在通知中心可见
    await v2Execute(connection, directDelete.redactNotification, {message_id: messageId, ...actor}, false);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
  // 仅在提交成功后通知对端刷新未读数与实时视图，广播失败不回滚已提交删除
  hintUser(recipient);
  try { await v2PublishDirectEvent([userId, recipient], 'direct_message_deleted', message); }
  catch { console.warn('[chat] direct deletion delivery unavailable'); }
  return v2Ok(null, 'direct message deleted');
}

/**
 * WebSocket 投递前鉴权回调：确认目标用户仍为该私聊会话参与者且消息的删除状态与待推送事件一致。
 */
export async function v2CanDeliverDirectMessage(
  connection: oracledb.Connection, userId: number, conversationId: number, messageId: number, deleted: boolean
): Promise<boolean> {
  return !!await v2One(connection, directRealtimeAccess.messageAccessSQL, {
    conversation_id: conversationId, message_id: messageId, user_id: userId, is_deleted: deleted ? 1 : 0
  });
}

/**
 * 校验用户为目标私聊会话的参与者并返回规范化会话信息（含对方 `participantUserId`）；
 * `lock=true` 时锁定 `n_direct_conversations` 行串行化消息写入、删除与已读推进。
 */
async function v2RequireDirectConversationAccess(
  connection: oracledb.Connection,
  userId: number,
  conversationId: number,
  lock = false
): Promise<DirectConversationAccess> {
  const row = await v2One(
    connection,
    `
    SELECT conversation_id, user_low_id, user_high_id
    FROM n_direct_conversations
    WHERE conversation_id = :conversation_id
      AND is_deleted = 0
      AND (user_low_id = :user_id OR user_high_id = :user_id)
    ${lock ? 'FOR UPDATE' : ''}
    `,
    {
      conversation_id: conversationId,
      user_id: userId
    }
  );
  if (!row) v2Forbidden('无权访问该私聊会话');

  const userLowId = v2Number(row.USER_LOW_ID);
  const userHighId = v2Number(row.USER_HIGH_ID);
  return {
    conversationId,
    participantUserId: userLowId === userId ? userHighId : userLowId,
    userLowId,
    userHighId
  };
}

/** 查询单个私聊会话详情（含对方公开资料、最新未删除消息及当前用户的未读条数）。 */
async function v2GetDirectConversation(
  connection: oracledb.Connection,
  viewerId: number,
  conversationId: number
): Promise<V2DirectConversation> {
  const row = await v2One(
    connection,
    `
    SELECT
      c.conversation_id,
      c.created_at,
      c.updated_at,
      p.user_id,
      p.username,
      p.avatar_url,
      p.display_name,
      p.bio,
      p.location,
      p.website,
      p.is_verified,
      p.followers_count,
      p.following_count,
      p.posts_count,
      p.likes_count,
      fn_get_user_relationship(:viewer_id, p.user_id) AS relation,
      lm.message_id AS last_message_id,
      lm.content AS last_message_content,
      COALESCE(lu.display_name, lu.username) AS last_message_author,
      lm.created_at AS last_message_at,
      (
        SELECT COUNT(*)
        FROM n_direct_messages dm
        LEFT JOIN n_direct_conversation_reads r
          ON r.conversation_id = dm.conversation_id
         AND r.user_id = :viewer_id
        WHERE dm.conversation_id = c.conversation_id
          AND dm.sender_id <> :viewer_id
          AND dm.is_deleted = 0
          AND dm.message_id > NVL(r.last_read_message_id, 0)
      ) AS unread_count
    FROM n_direct_conversations c
    JOIN v_user_profile_public p
      ON p.user_id = CASE
        WHEN c.user_low_id = :viewer_id THEN c.user_high_id
        ELSE c.user_low_id
      END
    LEFT JOIN n_direct_messages lm
      ON lm.message_id = c.last_message_id
     AND lm.is_deleted = 0
    LEFT JOIN n_users lu ON lu.user_id = lm.sender_id
    WHERE c.conversation_id = :conversation_id
      AND c.is_deleted = 0
      AND (c.user_low_id = :viewer_id OR c.user_high_id = :viewer_id)
    `,
    {
      viewer_id: viewerId,
      conversation_id: conversationId
    }
  );
  if (!row) v2NotFound('私聊会话不存在');
  return v2MapDirectConversation(row);
}

/**
 * 单调递增推进当前用户在私聊会话中的已读游标（不回退），仅在实际发生推进时返回 `true`。
 */
async function v2MarkDirectConversationRead(
  connection: oracledb.Connection,
  userId: number,
  conversationId: number,
  lastReadMessageId: number
): Promise<boolean> {
  const affected = await v2Execute(
    connection,
    chatRealtimeDetails.sql.advance_read,
    {
      conversation_id: conversationId,
      user_id: userId,
      last_read_message_id: lastReadMessageId
    },
    false
  );
  if (affected > 1) v2ServerError();
  return affected === 1;
}

/** 严格解析私聊已读接口路由参数 `conversation_id`（无前导零正安全整数）。 */
function directReadConversationId(event: H3Event): number {
  const raw = v2RouterParam(event, 'conversation_id');
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('conversation_id 参数错误');
  return id;
}

/** 查询双方在私聊会话中的已读水位与当前用户未读数。 */
async function queryDirectReadStatus(connection: oracledb.Connection, userId: number, conversationId: number): Promise<V2DirectReadStatus> {
  const row = await v2One(connection, chatRealtimeDetails.sql.read_status, { user_id: userId, conversation_id: conversationId });
  if (!row) v2Forbidden('无权访问该私聊会话');
  return {
    conversation_id: conversationId,
    last_read_message_id: v2Number(row.LAST_READ_MESSAGE_ID) || null,
    participant_last_read_message_id: v2Number(row.PARTICIPANT_LAST_READ_MESSAGE_ID) || null,
    unread_count: v2Number(row.UNREAD_COUNT),
  };
}

/** 已读游标提交后触发阅读者未读计数失效，并向会话双方广播 `direct_read_updated` 实时回执。 */
async function publishDirectRead(conversationId: number, readerId: number, peerId: number, messageId: number) {
  hintUser(readerId);
  try {
    await v2PublishDirectEvent([readerId, peerId], 'direct_read_updated', {
      conversation_id: conversationId, reader_id: readerId, last_read_message_id: messageId,
    });
  } catch { console.warn('[chat] direct read delivery unavailable'); }
}

/** WebSocket 投递前校验：确认目标用户有权接收指定会话的 `direct_read_updated` 回执事件。 */
export async function v2CanDeliverDirectRead(connection: oracledb.Connection, userId: number, conversationId: number, readerId: number, messageId: number): Promise<boolean> {
  return !!await v2One(connection, chatRealtimeDetails.sql.direct_read_delivery, {
    user_id: userId, conversation_id: conversationId, reader_id: readerId, last_read_message_id: messageId,
  });
}

/** 查询私聊输入状态（typing）应转发的对端用户 ID；若无权访问该会话返回 null。 */
export async function v2DirectTypingPeer(connection: oracledb.Connection, userId: number, conversationId: number): Promise<number | null> {
  const row = await v2One(connection, chatRealtimeDetails.sql.direct_typing_peer, { user_id: userId, conversation_id: conversationId });
  return v2Number(row?.OTHER_USER_ID) || null;
}

/** 读取当前用户在指定私聊会话中的双端已读状态与未读计数（响应禁用缓存）。 */
export async function v2ReadDirectChatStatus(event: H3Event, connection: oracledb.Connection) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2Ok(await queryDirectReadStatus(connection, v2Auth(event).userId, directReadConversationId(event)));
}

/**
 * 显式上报私聊已读游标：
 * 锁定会话并确认目标 `last_read_message_id` 属于该会话后单调推进已读水位；
 * 仅当游标确实前移时在提交后向双方推送实时已读回执。
 */
export async function v2SetDirectChatStatus(event: H3Event, connection: oracledb.Connection) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const {userId} = v2Auth(event);
  const conversationId = directReadConversationId(event);
  const body = await v2ChatChannelBody(event);
  const messageId = body.last_read_message_id;
  if (Object.keys(body).length !== 1 || typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || messageId <= 0) {
    v2BadRequest('last_read_message_id 参数错误');
  }
  let status: V2DirectReadStatus;
  let updated: boolean;
  let peer: number;
  try {
    const access = await v2RequireDirectConversationAccess(connection, userId, conversationId, true);
    peer = access.participantUserId;
    if (!await v2One(connection, directMessageExtras.sql.query_message, { conversation_id: conversationId, message_id: messageId })) {
      v2BadRequest('last_read_message_id 参数错误');
    }
    updated = await v2MarkDirectConversationRead(connection, userId, conversationId, messageId);
    status = await queryDirectReadStatus(connection, userId, conversationId);
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
  if (updated) await publishDirectRead(conversationId, userId, peer, messageId);
  return v2Ok(status, 'direct read status updated');
}

/** 读取单条未删除私聊消息，并通过 `hydrateDirectMessageExtras` 装配其附件、引用回复与表情回应。 */
async function v2GetDirectMessage(
  connection: oracledb.Connection,
  viewerId: number,
  conversationId: number,
  messageId: number,
  allowLegacy = false,
): Promise<V2DirectMessage> {
  const row = await v2One(
    connection,
    `
    SELECT
      dm.message_id,
      dm.conversation_id,
      dm.sender_id AS user_id,
      dm.content,
      dm.is_deleted,
      dm.created_at,
      dm.updated_at,
      dm.edited_at,
      dm.deleted_at,
      u.username,
      u.avatar_url,
      u.display_name,
      u.bio,
      u.location,
      u.website,
      u.is_verified,
      u.followers_count,
      u.following_count,
      u.posts_count,
      u.likes_count,
      fn_get_user_relationship(:viewer_id, u.user_id) AS relation
    FROM n_direct_messages dm
    JOIN v_user_profile_public u ON u.user_id = dm.sender_id
    JOIN n_direct_conversations c
      ON c.conversation_id = dm.conversation_id
    WHERE dm.message_id = :message_id
      AND dm.conversation_id = :conversation_id
      AND dm.is_deleted = 0
      AND c.is_deleted = 0
      AND (c.user_low_id = :viewer_id OR c.user_high_id = :viewer_id)
    `,
    {
      viewer_id: viewerId,
      message_id: messageId,
      conversation_id: conversationId
    }
  );
  if (!row) v2NotFound('私聊消息不存在');
  const message = v2MapDirectMessage(row, viewerId);
  await hydrateDirectMessageExtras(connection,viewerId,[message],allowLegacy);
  return message;
}

/** 批量查询群聊消息关联的有序媒体附件，按 `message_id` 分组返回以避免 N+1 查询。 */
async function v2ChatMessageMediaMap(
  connection: oracledb.Connection,
  messageIds: number[]
): Promise<Map<number, V2MediaAsset[]>> {
  const result = new Map<number, V2MediaAsset[]>();
  if (messageIds.length === 0) return result;

  const binds: Record<string, number | string> = {};
  const placeholders = v2InPlaceholders(
    'message_id',
    messageIds,
    binds
  );
  const rows = await v2Rows(
    connection,
    `
    SELECT cmm.message_id, ma.*
    FROM n_chat_message_media cmm
    JOIN n_media_assets ma ON ma.media_id = cmm.media_id
    WHERE cmm.message_id IN (${placeholders})
    ORDER BY cmm.message_id, cmm.position ASC, cmm.chat_message_media_id ASC
    `,
    binds
  );

  for (const row of rows) {
    const messageId = v2Number(row.MESSAGE_ID);
    const media = v2MapMedia(row);
    const existing = result.get(messageId) ?? [];
    existing.push(media);
    result.set(messageId, existing);
  }
  return result;
}

/** 批量聚合群聊消息的表情回应统计及当前查看者是否已表态（`reacted_by_me`）。 */
async function v2ChatReactionMap(
  connection: oracledb.Connection,
  viewerId: number,
  messageIds: number[]
): Promise<Map<number, V2ChatReactionSummary[]>> {
  const result = new Map<number, V2ChatReactionSummary[]>();
  if (messageIds.length === 0) return result;

  const binds: Record<string, number | string> = {
    viewer_id: viewerId
  };
  const placeholders = v2InPlaceholders(
    'message_id',
    messageIds,
    binds
  );
  const rows = await v2Rows(
    connection,
    `
    SELECT
      message_id,
      emoji,
      COUNT(*) AS reaction_count,
      MAX(CASE WHEN user_id = :viewer_id THEN 1 ELSE 0 END) AS reacted_by_me
    FROM n_chat_message_reactions
    WHERE message_id IN (${placeholders})
    GROUP BY message_id, emoji
    ORDER BY message_id, reaction_count DESC, emoji ASC
    `,
    binds
  );

  for (const row of rows) {
    const messageId = v2Number(row.MESSAGE_ID);
    const existing = result.get(messageId) ?? [];
    existing.push({
      emoji: v2String(row.EMOJI),
      count: v2Number(row.REACTION_COUNT),
      reacted_by_me: v2Boolean(row.REACTED_BY_ME)
    });
    result.set(messageId, existing);
  }
  return result;
}

/**
 * 将群聊消息原始查询行批量装配为 `V2ChatMessage[]`（补充媒体、表情统计、操作权限标记及可选话题回复计数）。
 */
async function v2MapChatMessages(
  connection: oracledb.Connection,
  viewerId: number,
  rows: V2DbRecord[],
  accessByChannel = new Map<number, ChatChannelAccess>()
): Promise<V2ChatMessage[]> {
  const messageIds = rows.map(row => v2Number(row.MESSAGE_ID));
  const mediaByMessage = await v2ChatMessageMediaMap(
    connection,
    messageIds
  );
  const reactionsByMessage = await v2ChatReactionMap(
    connection,
    viewerId,
    messageIds
  );

  return rows.map(row => {
    const channelId = v2Number(row.CHANNEL_ID);
    const canManage =
      accessByChannel.get(channelId)?.canManage ??
      v2Boolean(row.CAN_MANAGE);
    const authorId = v2Number(row.USER_ID);
    const replyId = v2Number(row.REPLY_TO_MESSAGE_ID);

    return {
      message_id: v2Number(row.MESSAGE_ID),
      channel_id: channelId,
      group_id: v2Number(row.GROUP_ID),
      message_type: v2String(row.MESSAGE_TYPE, 'text') as
        | 'text'
        | 'system',
      content: v2String(row.CONTENT),
      author: v2MapPublicUser(row),
      reply_to: replyId
        ? {
            message_id: replyId,
            content: v2String(row.REPLY_CONTENT),
            author_name: v2String(row.REPLY_AUTHOR_NAME)
          }
        : null,
      media: mediaByMessage.get(v2Number(row.MESSAGE_ID)) ?? [],
      reactions:
        reactionsByMessage.get(v2Number(row.MESSAGE_ID)) ?? [],
      is_pinned: v2Boolean(row.IS_PINNED),
      is_deleted: v2Boolean(row.IS_DELETED),
      can_delete: canManage || authorId === viewerId,
      can_pin: canManage,
      created_at: v2DateString(row.CREATED_AT) || '',
      updated_at: v2DateString(row.UPDATED_AT) || '',
      edited_at: v2DateString(row.EDITED_AT),
      deleted_at: v2DateString(row.DELETED_AT),
      ...(typeof row.THREAD_REPLY_COUNT === 'number' ? {
        thread_root_id: v2Number(row.THREAD_ROOT_ID) || null,
        thread_reply_count: row.THREAD_REPLY_COUNT
      } : {})
    };
  });
}

/**
 * 群聊消息公共行查询构造器。
 * 统一关联作者公开资料、同频道未删除被引用消息，并在启用话题可见性时注入主行/引用行过滤谓词与话题投影列。
 */
async function v2GetChatMessageRows(
  connection: oracledb.Connection,
  viewerId: number,
  whereClause: string,
  binds: Record<string, number | string | null>,
  allowedQuoteClause = '',
  visibility?: ChannelReadVisibility | null
): Promise<V2DbRecord[]> {
  return await v2Rows(
    connection,
    `
    SELECT
      m.message_id,
      m.channel_id,
      m.group_id,
      m.author_id AS user_id,
      m.message_type,
      m.content,
      rm.message_id AS reply_to_message_id,
      m.is_pinned,
      m.is_deleted,
      m.created_at,
      m.updated_at,
      m.edited_at,
      m.deleted_at,
      u.username,
      u.avatar_url,
      u.display_name,
      u.bio,
      u.location,
      u.website,
      u.is_verified,
      u.followers_count,
      u.following_count,
      u.posts_count,
      u.likes_count,
      fn_get_user_relationship(:viewer_id, u.user_id) AS relation,
      rm.content AS reply_content,
      COALESCE(ru.display_name, ru.username) AS reply_author_name ${visibility?.project('m') ?? ''}
    FROM n_chat_messages m
    JOIN v_user_profile_public u ON u.user_id = m.author_id
    LEFT JOIN n_chat_messages rm
      ON rm.message_id = m.reply_to_message_id
     AND rm.channel_id = m.channel_id AND rm.is_deleted = 0 ${visibility?.quotePredicate('rm') ?? ''}${allowedQuoteClause ? "\n     " + allowedQuoteClause : ''}
    LEFT JOIN n_users ru ON ru.user_id = rm.author_id
    WHERE ${whereClause} ${visibility?.predicate('m') ?? ''}
    ORDER BY m.created_at ASC, m.message_id ASC
    `,
    {
      ...binds,
      ...visibility?.binds,
      viewer_id: viewerId
    }
  );
}

/**
 * 供话题详情服务批量回填指定消息集合，并仅展开 `quoteIds` 白名单内的引用摘要（防止越出当前话题边界暴露引用）。
 */
export async function v2HydrateChatThreadMessages(
  connection: oracledb.Connection, viewerId: number, access: ChatChannelAccess,
  messageIds: number[], quoteIds: number[]
): Promise<Map<number, V2ChatMessage>> {
  const binds: Record<string, number | string> = { channel_id: access.channelId };
  const messages = v2InPlaceholders('thread_message', messageIds, binds);
  const allowedQuotes = quoteIds.length
    ? `AND rm.message_id IN (${v2InPlaceholders('thread_quote', quoteIds, binds)})`
    : 'AND 1 = 0';
  const rows = await v2GetChatMessageRows(connection, viewerId,
    `m.channel_id = :channel_id AND m.message_id IN (${messages})`, binds, allowedQuotes);
  const mapped = await v2MapChatMessages(connection, viewerId, rows, new Map([[access.channelId, access]]));
  return new Map(mapped.map(message => [message.message_id, message]));
}

/** 按消息 ID 查询并装配单条可见群聊消息，不存在或不可见时抛出 404。 */
async function v2GetChatMessage(
  connection: oracledb.Connection,
  viewerId: number,
  messageId: number,
  access?: ChatChannelAccess,
  visibility?: ChannelReadVisibility | null
): Promise<V2ChatMessage> {
  const rows = await v2GetChatMessageRows(
    connection,
    viewerId,
    'm.message_id = :message_id',
    { message_id: messageId }, '', visibility
  );
  const row = rows[0];
  if (!row) v2NotFound('聊天消息不存在');

  const channelId = v2Number(row.CHANNEL_ID);
  const accessMap = new Map<number, ChatChannelAccess>();
  if (access) accessMap.set(channelId, access);
  const messages = await v2MapChatMessages(
    connection,
    viewerId,
    [row],
    accessMap
  );
  const message = messages[0];
  if (!message) v2NotFound('聊天消息不存在');
  return message;
}

/**
 * 推进用户在群聊频道中的已读游标并提交事务。
 * - 若调用方未显式传入 `lastReadMessageId`，自动定位到频道内最新一条当前可见消息；
 * - 使用 `MERGE` 保证已读水位单调不减，随后基于可见性重新计算返回 `last_read_message_id` 与剩余 `unread_count`；
 * - 提交后调用 `hintUser` 刷新用户全局未读计数缓存。
 */
async function v2MarkChannelRead(
  connection: oracledb.Connection,
  userId: number,
  channelId: number,
  lastReadMessageId: number | null,
  alreadyLocked = false,
  knownVisibility?: ChannelReadVisibility | null
): Promise<V2ChatReadStatusData> {
  if (!alreadyLocked) await v2LockChatChannelStatus(connection, userId, channelId);
  const visibility = knownVisibility === undefined ? await channelReadVisibility(connection, userId) : knownVisibility;
  let targetMessageId: number | null = null;
  if (lastReadMessageId !== null) {
    const row = await v2One(
      connection,
      `
      SELECT message_id
      FROM n_chat_messages m
      WHERE m.channel_id = :channel_id
        AND m.message_id = :message_id
        AND m.is_deleted = 0 ${visibility?.predicate('m') ?? ''}
      `,
      {
        channel_id: channelId,
        message_id: lastReadMessageId,
        ...visibility?.binds
      }
    );
    if (!row) {
      v2BadRequest('已读消息不存在或不属于该频道');
    }
    targetMessageId = v2Number(row.MESSAGE_ID);
  } else {
    const row = await v2One(
      connection,
      `
      SELECT MAX(message_id) AS message_id
      FROM n_chat_messages m
      WHERE m.channel_id = :channel_id
        AND m.is_deleted = 0 ${visibility?.predicate('m') ?? ''}
      `,
      { channel_id: channelId, ...visibility?.binds }
    );
    targetMessageId = v2Number(row?.MESSAGE_ID) || null;
  }

  await v2Execute(
    connection,
    `
    MERGE INTO n_chat_channel_reads r
    USING (
      SELECT
        :channel_id AS channel_id,
        :user_id AS user_id,
        :last_read_message_id AS last_read_message_id
      FROM dual
    ) src
    ON (
      r.channel_id = src.channel_id
      AND r.user_id = src.user_id
    )
    WHEN MATCHED THEN
      UPDATE SET
        r.last_read_message_id = CASE
          WHEN NVL(src.last_read_message_id, 0) > NVL(r.last_read_message_id, 0)
          THEN src.last_read_message_id ELSE r.last_read_message_id END,
        r.last_read_at = CURRENT_TIMESTAMP
    WHEN NOT MATCHED THEN
      INSERT (
        channel_id,
        user_id,
        last_read_message_id,
        last_read_at
      ) VALUES (
        src.channel_id,
        src.user_id,
        src.last_read_message_id,
        CURRENT_TIMESTAMP
      )
    `,
    {
      channel_id: channelId,
      user_id: userId,
      last_read_message_id: targetMessageId
    },
    false
  );

  const row = await v2One(
    connection,
    `
    SELECT ${visibility ? `(SELECT marker.message_id FROM n_chat_messages marker
      WHERE marker.message_id=r.last_read_message_id AND marker.channel_id=r.channel_id
      AND marker.is_deleted=0 ${visibility.predicate('marker')})` : 'r.last_read_message_id'} AS last_read_message_id,
      (SELECT COUNT(*) FROM n_chat_messages m
       WHERE m.channel_id = r.channel_id AND m.is_deleted = 0 ${visibility?.predicate('m') ?? ''}
         AND m.message_id > NVL(r.last_read_message_id, 0)) AS unread_count
    FROM n_chat_channel_reads r
    WHERE r.channel_id = :channel_id AND r.user_id = :user_id
    `,
    {
      channel_id: channelId,
      user_id: userId,
      ...visibility?.binds
    }
  );
  if (!row) v2ServerError();
  await connection.commit();
  hintUser(userId);

  return {
    channel_id: channelId,
    last_read_message_id: v2Number(row.LAST_READ_MESSAGE_ID) || null,
    unread_count: v2Number(row.UNREAD_COUNT)
  };
}

/** 布尔版频道访问鉴权（供 WebSocket 订阅与房间加入鉴权使用），无权限或异常时收敛为 false。 */
export async function v2CanAccessChatChannel(
  connection: oracledb.Connection,
  userId: number,
  channelId: number
): Promise<boolean> {
  try {
    await v2RequireChatChannelAccess(
      connection,
      userId,
      channelId
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * 分页列出当前用户加入的活跃群聊群组列表，附带各群可见频道数与按话题可见性过滤后的未读消息总数。
 * 利用 `total` 单行表与分页 CTE 左连接，保证即使请求页超出范围仍可准确返回 `total`。
 */
export async function v2ListChatGroups(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2ChatGroup[]>> {
  const auth = v2Auth(event);
  const page = v2Page(event);
  const visibility = await channelReadVisibility(connection, auth.userId);
  const rows = await v2Rows(
    connection,
    `
    WITH ranked AS (
      SELECT
        g.group_id,
        g.name,
        g.avatar_url,
        g.member_count,
        gm.role,
        gm.status,
        gm.joined_at,
        ROW_NUMBER() OVER (
          ORDER BY g.member_count DESC, g.created_at DESC, g.group_id DESC
        ) AS rn
      FROM n_group_members gm
      JOIN n_groups g ON g.group_id = gm.group_id
      WHERE gm.user_id = :user_id
        AND gm.status IN ('active', 'muted')
        AND g.is_active = 1
        AND g.is_deleted = 0
    )
    SELECT r.*, t.total,
        CASE
          WHEN r.role IN ('owner', 'admin', 'moderator') THEN 1
          ELSE 0
        END AS can_manage,
        (
          SELECT COUNT(*)
          FROM n_chat_channels c
          WHERE c.group_id = r.group_id
            AND c.is_deleted = 0
            AND (c.is_private = 0 OR r.role IN ('owner', 'admin', 'moderator'))
        ) AS channel_count,
        (
          SELECT COUNT(*)
          FROM n_chat_messages m
          JOIN n_chat_channels c ON c.channel_id = m.channel_id
          LEFT JOIN n_chat_channel_reads cr
            ON cr.channel_id = c.channel_id
           AND cr.user_id = :user_id
          WHERE c.group_id = r.group_id
            AND c.is_deleted = 0
            AND (c.is_private = 0 OR r.role IN ('owner', 'admin', 'moderator'))
            AND m.is_deleted = 0 ${visibility?.predicate('m') ?? ''}
            AND m.message_id > NVL(cr.last_read_message_id, 0)
        ) AS unread_count
    FROM (SELECT COUNT(*) AS total FROM ranked) t
    LEFT JOIN ranked r ON r.rn BETWEEN :start_row AND :end_row
    ORDER BY r.rn
    `,
    {
      user_id: auth.userId,
      start_row: page.start,
      end_row: page.end,
      ...visibility?.binds
    }
  );

  const groupsData: V2ChatGroup[] = rows.filter(row => row.GROUP_ID != null).map(row => ({
    group_id: v2Number(row.GROUP_ID),
    name: v2String(row.NAME),
    avatar_url: v2String(row.AVATAR_URL) || null,
    member_count: v2Number(row.MEMBER_COUNT),
    channel_count: v2Number(row.CHANNEL_COUNT),
    unread_count: v2Number(row.UNREAD_COUNT),
    membership: {
      is_member: true,
      role: v2String(row.ROLE) as V2GroupRole,
      status: v2String(row.STATUS),
      joined_at: v2DateString(row.JOINED_AT),
      can_manage: v2Boolean(row.CAN_MANAGE)
    }
  }));

  return v2Ok(
    groupsData,
    'success',
    v2PageMeta(page.page, page.page_size, v2Number(rows[0]?.TOTAL))
  );
}

/**
 * 查询指定群组内当前用户可访问的频道列表（或单个频道），包含免打扰状态、未读数与最后一条可见消息。
 * 启用话题可见性时，通过 `KEEP (DENSE_RANK LAST ...)` 动态选取最新可见消息而非直接取 `c.last_message_id`，
 * 防止将仅存在于受限话题内的消息泄露到频道摘要中。
 */
async function v2ReadChatChannels(
  connection: oracledb.Connection,
  userId: number,
  groupId: number,
  channelId?: number,
  knownVisibility?: ChannelReadVisibility | null
): Promise<V2ChatChannel[]> {
  const visibility = knownVisibility === undefined ? await channelReadVisibility(connection, userId) : knownVisibility;
  const rows = await v2Rows(
    connection,
    `
    SELECT
      c.channel_id,
      c.group_id,
      c.name,
      c.channel_type,
      c.category,
      c.position,
      c.is_private,
      c.created_at,
      c.updated_at,
      CASE WHEN gm.role IN ('owner', 'admin', 'moderator') THEN 1 ELSE 0 END AS can_manage,
      CASE WHEN cm.user_id IS NULL THEN 0 ELSE 1 END AS is_muted_by_me,
      (
        SELECT COUNT(*)
        FROM n_chat_messages m
        LEFT JOIN n_chat_channel_reads r
          ON r.channel_id = c.channel_id
         AND r.user_id = :user_id
        WHERE m.channel_id = c.channel_id
          AND m.is_deleted = 0 ${visibility?.predicate('m') ?? ''}
          AND m.message_id > NVL(r.last_read_message_id, 0)
      ) AS unread_count,
      lm.message_id AS last_message_id,
      lm.content AS last_message_content,
      lm.created_at AS last_message_at,
      COALESCE(lu.display_name, lu.username) AS last_message_author
    FROM n_chat_channels c
    JOIN n_groups g ON g.group_id = c.group_id AND g.is_active = 1 AND g.is_deleted = 0
    JOIN n_group_members gm
      ON gm.group_id = c.group_id AND gm.user_id = :user_id
     AND gm.status IN ('active', 'muted')
    LEFT JOIN n_chat_channel_mutes cm
      ON cm.channel_id = c.channel_id
     AND cm.user_id = :user_id
    LEFT JOIN n_chat_messages lm
      ON lm.message_id = ${visibility ? `(SELECT MAX(s.message_id) KEEP (DENSE_RANK LAST ORDER BY s.created_at, s.message_id)
        FROM n_chat_messages s WHERE s.channel_id=c.channel_id AND s.group_id=c.group_id
          AND s.is_deleted=0 ${visibility.predicate('s')})` : 'c.last_message_id'}
     AND lm.channel_id = c.channel_id
     AND lm.is_deleted = 0
    LEFT JOIN n_users lu ON lu.user_id = lm.author_id
    WHERE c.group_id = :group_id
      AND c.is_deleted = 0
      AND (
        c.is_private = 0
        OR gm.role IN ('owner', 'admin', 'moderator')
      )
    ${channelId === undefined
      ? 'ORDER BY c.category ASC, c.position ASC, c.created_at ASC, c.channel_id ASC'
      : 'AND c.channel_id = :channel_id'}
    `,
    {
      user_id: userId,
      group_id: groupId,
      ...(channelId === undefined ? {} : { channel_id: channelId }),
      ...visibility?.binds
    }
  );

  return rows.map(row => v2MapChatChannel(row, v2Boolean(row.CAN_MANAGE)));
}

/**
 * 列出群组内对当前成员可见的所有聊天频道（首次访问空群时自动初始化默认频道）。
 * 若读取结果为空，再次复核成员资格以区分“确实无频道”与“并发退群/被踢出/群已解散”。
 */
export async function v2ListChatChannels(
  event: H3Event,
  connection: oracledb.Connection,
  groupId: number
): Promise<V2Response<V2ChatChannel[]>> {
  const { userId } = v2Auth(event);
  await v2ChatMembership(connection, userId, groupId);
  const visibility = await channelReadVisibility(connection, userId);
  await v2EnsureDefaultChatChannels(connection, groupId, userId);
  const channels = await v2ReadChatChannels(connection, userId, groupId, undefined, visibility);
  if (channels.length === 0) await v2ChatMembership(connection, userId, groupId);
  return v2Ok(channels);
}

/**
 * 频道管理写操作（创建/更新/删除）的统一加锁入口：
 * 先锁 `n_groups` 再锁调用者 `n_group_members` 行并校验管理权限，与默认频道初始化及成员变更保持一致锁序。
 */
async function v2LockChatChannelManagement(
  connection: oracledb.Connection,
  userId: number,
  groupId: number
): Promise<void> {
  // Share the group lock with default-channel initialization and other channel writes.
  const group = await v2One(
    connection,
    `SELECT group_id FROM n_groups WHERE group_id = :group_id
     AND is_active = 1 AND is_deleted = 0 FOR UPDATE`,
    { group_id: groupId }
  );
  if (!group) v2Forbidden('无权访问该群组聊天');
  v2AssertCanManage(await v2ChatMembership(connection, userId, groupId, true));
}

async function v2ChatChannelBody(
  event: H3Event, optional = false, parse: (raw: string) => unknown = JSON.parse
): Promise<Record<string, unknown>> {
  const raw = await readRawBody(event);
  if (raw && Buffer.byteLength(raw, 'utf8') > 1024 * 1024) v2BadRequest('请求体格式错误');
  if (optional && !raw?.trim()) return {};
  if (!raw) v2BadRequest('请求体格式错误');
  let body: unknown;
  try { body = parse(raw); }
  catch { v2BadRequest('请求体格式错误'); }
  if (optional && body === null) return {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) v2BadRequest('请求体格式错误');
  return body as Record<string, unknown>;
}

function v2ChatChannelName(value: unknown): string {
  const name = v2String(value).trim();
  if (!name || Buffer.byteLength(name, 'utf8') > 100) v2BadRequest('name 参数错误');
  return name;
}

function v2ChatChannelCategory(value: unknown): string {
  const category = v2String(value, '文字频道') || '文字频道';
  if (Buffer.byteLength(category, 'utf8') > 50) v2BadRequest('category 参数错误');
  return category;
}

async function v2CommitChatChannel(
  connection: oracledb.Connection,
  userId: number,
  groupId: number,
  channelId: number
): Promise<V2ChatChannel> {
  const [channel] = await v2ReadChatChannels(connection, userId, groupId, channelId);
  if (!channel) v2ServerError();
  await connection.commit();
  return channel;
}

export async function v2CreateChatChannel(
  event: H3Event,
  connection: oracledb.Connection,
  groupId: number
): Promise<V2Response<V2ChatChannel>> {
  const { userId } = v2Auth(event);
  const body = await v2ChatChannelBody(event);
  const payload: V2CreateChatChannelPayload = {
    name: v2ChatChannelName(body.name),
    type: v2NormalizeChatChannelType(v2String(body.type, 'text')),
    category: v2ChatChannelCategory(body.category),
    is_private: v2Boolean(body.is_private)
  };

  await v2LockChatChannelManagement(connection, userId, groupId);
  const channelId = await v2NextId(connection, 'seq_chat_channel_id');
  if (!Number.isSafeInteger(channelId) || channelId <= 0) v2ServerError();
  const written = await v2Execute(
    connection,
    `INSERT INTO n_chat_channels (
      channel_id, group_id, name, channel_type, category, position, is_private, created_by
    ) VALUES (
      :channel_id, :group_id, :name, :channel_type, :category,
      (SELECT NVL(MAX(position), 0) + 10 FROM n_chat_channels WHERE group_id = :group_id),
      :is_private, :created_by
    )`,
    {
      channel_id: channelId,
      group_id: groupId,
      name: payload.name,
      channel_type: payload.type,
      category: payload.category || '文字频道',
      is_private: v2BoolNumber(payload.is_private),
      created_by: userId
    },
    false
  );
  if (written !== 1) v2ServerError();
  return v2Ok(await v2CommitChatChannel(connection, userId, groupId, channelId), 'chat channel created');
}

async function v2LockExistingChatChannel(
  connection: oracledb.Connection,
  userId: number,
  channelId: number
): Promise<ChatChannelAccess> {
  const access = await v2RequireChatChannelAccess(connection, userId, channelId);
  v2AssertCanManage(access);
  await v2LockChatChannelManagement(connection, userId, access.groupId);
  return v2RequireChatChannelAccess(connection, userId, channelId);
}

export async function v2UpdateChatChannel(
  event: H3Event,
  connection: oracledb.Connection,
  channelId: number
): Promise<V2Response<V2ChatChannel>> {
  const { userId } = v2Auth(event);
  const body = await v2ChatChannelBody(event);
  const clauses: string[] = [];
  const binds: Record<string, string | number> = { channel_id: channelId };

  if (Object.hasOwn(body, 'name')) {
    clauses.push('name = :name');
    binds.name = v2ChatChannelName(body.name);
  }
  if (Object.hasOwn(body, 'category')) {
    clauses.push('category = :category');
    binds.category = v2ChatChannelCategory(body.category);
  }
  if (Object.hasOwn(body, 'is_private')) {
    clauses.push('is_private = :is_private');
    binds.is_private = v2BoolNumber(body.is_private);
  }
  const access = await v2LockExistingChatChannel(connection, userId, channelId);
  if (clauses.length) {
    const written = await v2Execute(
      connection,
      `UPDATE n_chat_channels
      SET ${clauses.join(', ')}, updated_at = CURRENT_TIMESTAMP
      WHERE channel_id = :channel_id AND is_deleted = 0`,
      binds,
      false
    );
    if (written !== 1) v2ServerError();
  }
  const updated = await v2CommitChatChannel(connection, userId, access.groupId, channelId);
  if (Object.hasOwn(body, 'is_private') && Boolean(binds.is_private) !== access.isPrivate)
    hintAudience('channelTransition', channelId);
  return v2Ok(updated, 'chat channel updated');
}

export async function v2DeleteChatChannel(
  event: H3Event,
  connection: oracledb.Connection,
  channelId: number
): Promise<V2Response<null>> {
  const { userId } = v2Auth(event);
  await v2LockExistingChatChannel(connection, userId, channelId);
  const written = await v2Execute(
    connection,
    `UPDATE n_chat_channels SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP
    WHERE channel_id = :channel_id AND is_deleted = 0`,
    { channel_id: channelId },
    false
  );
  if (written !== 1) v2ServerError();
  await connection.commit();
  hintAudience('channel', channelId);
  return v2Null('chat channel deleted');
}

export async function v2ListChatMembers(
  event: H3Event,
  connection: oracledb.Connection,
  groupId: number
): Promise<V2Response<V2ChatMember[]>> {
  const { userId } = v2Auth(event);
  const rows = await v2Rows(connection, `SELECT gm.user_id,gm.username,COALESCE(gm.nickname,gm.display_name,gm.username) AS display_name,
gm.avatar_url,gm.role,gm.status,
CASE WHEN NVL(us.show_online_status,1)=0 THEN 'hidden'
 WHEN EXISTS (SELECT 1 FROM n_auth_sessions s WHERE s.user_id=gm.user_id
 AND s.revoked_at IS NULL AND s.last_accessed_at>=CURRENT_TIMESTAMP-NUMTODSINTERVAL(90,'SECOND')) THEN 'online'
 ELSE 'offline' END AS online_status,
CASE WHEN NVL(us.show_online_status,1)=0 THEN NULL ELSE
 (SELECT MAX(s.last_accessed_at) FROM n_auth_sessions s WHERE s.user_id=gm.user_id AND s.revoked_at IS NULL)
 END AS last_seen_at
FROM n_group_members viewer
JOIN n_groups g ON g.group_id=viewer.group_id AND g.is_active=1 AND g.is_deleted=0
LEFT JOIN v_group_member_details gm ON gm.group_id=g.group_id AND gm.status IN ('active','muted')
LEFT JOIN n_user_settings us ON us.user_id=gm.user_id
WHERE viewer.group_id=:group_id AND viewer.user_id=:user_id AND viewer.status IN ('active','muted')
ORDER BY CASE gm.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'moderator' THEN 3 ELSE 4 END,
gm.joined_at ASC,gm.user_id ASC`, { group_id: groupId, user_id: userId });
  if (rows.length === 0) v2Forbidden('无权访问该群组聊天');
  return v2Ok(rows.filter(row => row.USER_ID != null).map(v2MapChatMember));
}

export async function v2ListChatMessages(
  event: H3Event,
  connection: oracledb.Connection,
  channelId: number
): Promise<V2Response<V2ChatMessage[]>> {
  const { userId } = v2Auth(event);
  const search = chatMessageSearch(getQuery(event), 'channel');
  if (!search.active) return listChannelMessages(event, connection, channelId, userId, search);

  await connection.execute('SET TRANSACTION READ ONLY');
  try {
    return await listChannelMessages(event, connection, channelId, userId, search);
  } catch (error) {
    try { await connection.rollback(); } catch { /* Preserve the read failure. */ }
    throw error;
  }
}

async function listChannelMessages(
  event: H3Event, connection: oracledb.Connection, channelId: number, userId: number,
  search: ReturnType<typeof chatMessageSearch>
): Promise<V2Response<V2ChatMessage[]>> {
  const access = search.active
    ? await v2RequireChatChannelAccess(connection, userId, channelId)
    : await v2LockChatChannelStatus(connection, userId, channelId);
  const page = v2Page(event);
  const visibility = await channelReadVisibility(connection, userId);
  const binds = { channel_id: channelId, ...search.binds, ...visibility?.binds };

  const total = await v2Count(
    connection,
    `
    SELECT COUNT(*) AS total
    FROM n_chat_messages m
    JOIN v_user_profile_public u ON u.user_id = m.author_id
    WHERE m.channel_id = :channel_id
      AND m.is_deleted = 0 ${visibility?.predicate('m') ?? ''}
      ${search.where}
    `,
    binds
  );

  const rows = await v2Rows(
    connection,
    `
    SELECT *
    FROM (
      SELECT
        inner_rows.*,
        ROW_NUMBER() OVER (
          ORDER BY inner_rows.created_at DESC, inner_rows.message_id DESC
        ) AS rn
      FROM (
        SELECT
          m.message_id,
          m.channel_id,
          m.group_id,
          m.author_id AS user_id,
          m.message_type,
          m.content,
          rm.message_id AS reply_to_message_id,
          m.is_pinned,
          m.is_deleted,
          m.created_at,
          m.updated_at,
          m.edited_at,
          m.deleted_at,
          u.username,
          u.avatar_url,
          u.display_name,
          u.bio,
          u.location,
          u.website,
          u.is_verified,
          u.followers_count,
          u.following_count,
          u.posts_count,
          u.likes_count,
          fn_get_user_relationship(:viewer_id, u.user_id) AS relation,
          rm.content AS reply_content,
          COALESCE(ru.display_name, ru.username) AS reply_author_name ${visibility?.project('m') ?? ''}
        FROM n_chat_messages m
        JOIN v_user_profile_public u ON u.user_id = m.author_id
        LEFT JOIN n_chat_messages rm
          ON rm.message_id = m.reply_to_message_id
         AND rm.channel_id = m.channel_id AND rm.is_deleted = 0 ${visibility?.quotePredicate('rm') ?? ''}
        LEFT JOIN n_users ru ON ru.user_id = rm.author_id
        WHERE m.channel_id = :channel_id
          AND m.is_deleted = 0 ${visibility?.predicate('m') ?? ''}
          ${search.where}
      ) inner_rows
    )
    WHERE rn BETWEEN :start_row AND :end_row
    ORDER BY created_at ASC, message_id ASC
    `,
    {
      ...binds,
      viewer_id: userId,
      start_row: page.start,
      end_row: page.end
    }
  );
  const accessMap = new Map<number, ChatChannelAccess>([
    [channelId, access]
  ]);
  const messages = await v2MapChatMessages(
    connection,
    userId,
    rows,
    accessMap
  );

  if (!search.active && page.page === 1 && messages.length > 0) {
    await v2MarkChannelRead(
      connection,
      userId,
      channelId,
      messages[messages.length - 1]?.message_id ?? null,
      true, visibility
    );
  } else {
    await connection.commit();
  }

  return v2Ok(
    messages,
    'success',
    v2PageMeta(page.page, page.page_size, total)
  );
}

export async function v2CreateChatMessage(
  event: H3Event,
  connection: oracledb.Connection,
  channelId: number
): Promise<V2Response<V2ChatMessage>> {
  const auth = v2Auth(event);
  const body = await v2ChatChannelBody(event, false, parseChannelMessageBody);
  const threadRootId = threadRootFromBody(body);
  if (body.content != null && typeof body.content !== 'string') v2BadRequest('content 参数错误');
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  if (Buffer.byteLength(content, 'utf8') > 4000) v2BadRequest('content 超过最大长度');
  const isId = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  const mediaIds = body.media_ids === undefined ? [] : body.media_ids;
  if (!Array.isArray(mediaIds) || mediaIds.length > 32 ||
      !mediaIds.every(isId) || new Set(mediaIds).size !== mediaIds.length) {
    v2BadRequest('media_ids 参数错误');
  }
  if (!content && mediaIds.length === 0) v2BadRequest('消息内容或附件不能为空');

  const replyToMessageId = body.reply_to_message_id ?? null;
  if (replyToMessageId !== null && !isId(replyToMessageId)) v2BadRequest('reply_to_message_id 参数错误');
  let messageId: number;
  let message: V2ChatMessage;
  let visibility: ChannelReadVisibility | null = null;
  try {
    const access = await v2LockChatChannelStatus(connection, auth.userId, channelId, threadRootId !== null);
    v2AssertCanSend(access);
    visibility = await channelReadVisibility(connection, auth.userId);
    if (threadRootId !== null) {
      if (!visibility?.grantProven) v2ServiceUnavailable();
      await requireRecordedChatThreads(connection).catch(() => v2ServiceUnavailable());
    }
    await requirePublishAccess(connection, auth.userId);
    if (visibility) {
      await lockChannelThreadReferences(connection, channelId, access.groupId, threadRootId, replyToMessageId);
      await assertChannelThreadReferences(connection, channelId, access.groupId, threadRootId, replyToMessageId, visibility);
    } else if (replyToMessageId !== null) {
      const reply = await v2One(
        connection,
        `
        SELECT m.message_id
        FROM n_chat_messages m
        WHERE m.message_id = :message_id
          AND m.channel_id = :channel_id
          AND m.is_deleted = 0
        FOR UPDATE OF m.is_deleted
        `,
        {
          message_id: replyToMessageId,
          channel_id: channelId
        }
      );
      if (!reply) v2BadRequest('回复消息不存在');
    }

    for (const mediaId of [...mediaIds].sort((left, right) => left - right)) {
      const asset = await v2One(
        connection,
        `SELECT media_id, storage_key FROM n_media_assets WHERE media_id = :media_id
         AND owner_user_id = :owner_user_id AND status = 'ready'
         FOR UPDATE`,
        { media_id: mediaId, owner_user_id: auth.userId }
      );
      if (!asset || !await canBindMedia(connection, mediaId, asset.STORAGE_KEY, { scope: 'chat' })) {
        v2BadRequest('附件不存在或无权使用');
      }
    }

    if (visibility) {
      await assertChannelThreadReferences(connection, channelId, access.groupId, threadRootId, replyToMessageId, visibility);
    }
    messageId = await v2NextId(
      connection,
      'seq_chat_message_id'
    );
    if (!isId(messageId)) v2ServerError();
    const inserted = await v2Execute(
      connection,
      `
      INSERT INTO n_chat_messages (
        message_id,
        channel_id,
        group_id,
        author_id,
        message_type,
        content,
        reply_to_message_id${threadRootId !== null ? ', thread_root_id' : ''}
      ) VALUES (
        :message_id,
        :channel_id,
        :group_id,
        :author_id,
        'text',
        :content,
        :reply_to_message_id${threadRootId !== null ? ', :thread_root_id' : ''}
      )
      `,
      {
        message_id: messageId,
        channel_id: channelId,
        group_id: access.groupId,
        author_id: auth.userId,
        content,
        reply_to_message_id: replyToMessageId,
        ...(threadRootId !== null ? { thread_root_id: threadRootId } : {})
      },
      false
    );
    if (inserted !== 1) v2ServerError();

    for (const [index, mediaId] of mediaIds.entries()) {
      const linkId = await v2NextId(
        connection,
        'seq_chat_message_media_id'
      );
      const linked = await v2Execute(
        connection,
        `
        INSERT INTO n_chat_message_media (
          chat_message_media_id,
          message_id,
          media_id,
          position
        ) VALUES (
          :chat_message_media_id,
          :message_id,
          :media_id,
          :position
        )
        `,
        {
          chat_message_media_id: linkId,
          message_id: messageId,
          media_id: mediaId,
          position: index + 1
        },
        false
      );
      if (linked !== 1) v2ServerError();
    }

    const updated = await v2Execute(
      connection,
      `
      UPDATE n_chat_channels
      SET last_message_id = :message_id,
          last_message_at = CURRENT_TIMESTAMP,
          message_count = message_count + 1,
          updated_at = CURRENT_TIMESTAMP
      WHERE channel_id = :channel_id AND is_deleted = 0
      `,
      {
        message_id: messageId,
        channel_id: channelId
      },
      false
    );
    if (updated !== 1) v2ServerError();
    message = await v2GetChatMessage(connection, auth.userId, messageId, access, visibility);
    if (visibility) {
      await assertChannelThreadReferences(connection, channelId, access.groupId, threadRootId, replyToMessageId, visibility);
      if ((message.reply_to?.message_id ?? null) !== replyToMessageId) v2NotFound('聊天消息不存在');
    }
    await connection.commit();
  } catch (error) {
    try { await connection.rollback(); } catch { /* Preserve the rejection. */ }
    throw error;
  }

  hintAudience('channel', channelId);
  await v2PublishMessageMutation(channelId, 'chat_message', messageId, message, !!visibility);
  return v2Ok(message, 'chat message created');
}

type ChatMessageChange =
  | { kind: 'edit'; content: string }
  | { kind: 'delete' }
  | { kind: 'pin'; pinned: boolean }
  | { kind: 'reaction'; emoji: string; add: boolean };

function neutralChannelMessage(message: V2ChatMessage) {
  return {
    viewer_neutral: true,
    message: {
      ...message, can_delete: false, can_pin: false,
      reactions: message.reactions.map(reaction => ({ ...reaction, reacted_by_me: false })),
      author: {
        ...message.author,
        relationship: { relation: 'none', is_self: false, is_following: false, is_blocked: false, is_blocking: false }
      }
    }
  };
}

export async function v2ProjectChannelMessageEvent(
  connection: oracledb.Connection, claims: AccessSessionClaims, channelId: number,
  messageId: number | null, deleted: boolean
): Promise<false | Record<string, unknown>> {
  try {
    await connection.execute('SET TRANSACTION READ ONLY');
    const { userId } = claims;
    if (!await readActiveSession(connection, claims) || !await v2CanAccessChatChannel(connection, userId, channelId)) {
      await connection.commit();
      return false;
    }
    const visibility = await channelReadVisibility(connection, userId);
    let projection: false | Record<string, unknown> = messageId === null ? {} : false;
    if (messageId !== null) {
      if (deleted) {
        const row = await v2One(connection, `
          SELECT 1 FROM n_chat_messages m WHERE m.channel_id=:channel_id AND m.message_id=:message_id
            AND m.is_deleted=1 ${visibility?.predicate('m') ?? ''}
        `, { channel_id: channelId, message_id: messageId, ...visibility?.binds });
        if (row) projection = { message_id: messageId };
      } else {
        const rows = await v2GetChatMessageRows(connection, userId,
          'm.channel_id=:channel_id AND m.message_id=:message_id AND m.is_deleted=0',
          { channel_id: channelId, message_id: messageId }, '', visibility);
        if (rows.length) {
          const [message] = await v2MapChatMessages(connection, userId, rows);
          if (message) projection = neutralChannelMessage(message);
        }
      }
    }
    await connection.commit();
    return projection;
  } catch {
    try { await connection.rollback(); } catch { /* Caller discards the frame. */ }
    return false;
  }
}

async function v2PublishMessageMutation(
  channelId: number,
  type: 'chat_message' | 'chat_message_updated' | 'chat_message_deleted' | 'chat_reaction_updated',
  messageId: number,
  message: V2ChatMessage | null,
  projectOnDelivery = false
): Promise<void> {
  try {
    await v2PublishChatEvent(channelId, type, message && !projectOnDelivery
      ? neutralChannelMessage(message) : { message_id: messageId });
  } catch {
    console.warn('chat message delivery unavailable');
  }
}

async function v2MutateChatMessage(
  connection: oracledb.Connection,
  userId: number,
  messageId: number,
  change: ChatMessageChange
): Promise<V2ChatMessage | null> {
  const row = await v2One(
    connection,
    'SELECT channel_id FROM n_chat_messages WHERE message_id = :message_id AND is_deleted = 0',
    { message_id: messageId }
  );
  if (!row) v2NotFound('聊天消息不存在');
  const channelId = v2Number(row.CHANNEL_ID);
  try {
    const access = await v2LockChatChannelStatus(connection, userId, channelId);
    const visibility = await channelReadVisibility(connection, userId);
    const target = await v2One(
      connection,
      `SELECT m.author_id, m.message_type FROM n_chat_messages m WHERE m.message_id=:message_id
       AND m.channel_id=:channel_id AND m.is_deleted=0 ${visibility?.predicate('m') ?? ''} FOR UPDATE OF m.is_deleted`,
      { message_id: messageId, channel_id: channelId, ...visibility?.binds }
    );
    if (!target) v2NotFound('聊天消息不存在');
    if (change.kind === 'reaction') {
      await v2Execute(
        connection,
        change.add ? `MERGE INTO n_chat_message_reactions r
USING (SELECT :message_id AS message_id,:user_id AS user_id,:emoji AS emoji FROM dual) src
ON (r.message_id=src.message_id AND r.user_id=src.user_id AND r.emoji=src.emoji)
WHEN NOT MATCHED THEN INSERT (message_id,user_id,emoji) VALUES (src.message_id,src.user_id,src.emoji)`
          : `DELETE FROM n_chat_message_reactions WHERE message_id=:message_id AND user_id=:user_id AND emoji=:emoji`,
        { message_id: messageId, user_id: userId, emoji: change.emoji },
        false
      );
      const message = await v2GetChatMessage(connection, userId, messageId, access, visibility);
      await connection.commit();
      await v2PublishMessageMutation(channelId, 'chat_reaction_updated', messageId, message, !!visibility);
      return message;
    }
    const authorId = v2Number(target.AUTHOR_ID);
    const binds: Record<string, string | number> = { message_id: messageId };
    let fields: string;
    switch (change.kind) {
      case 'edit':
        if (target.MESSAGE_TYPE !== 'text') v2NotFound('聊天消息不存在');
        if (authorId !== userId || access.status !== 'active') v2Forbidden('无权操作该聊天消息');
        await requirePublishAccess(connection, userId);
        fields = 'content = :content, edited_at = CURRENT_TIMESTAMP';
        binds.content = change.content;
        break;
      case 'delete':
        if (authorId !== userId && !access.canManage) v2Forbidden('无权操作该聊天消息');
        fields = 'is_deleted = 1, deleted_by = :user_id, deleted_at = CURRENT_TIMESTAMP';
        binds.user_id = userId;
        break;
      case 'pin':
        if (!access.canManage) v2Forbidden('无权操作该聊天消息');
        fields = 'is_pinned = :is_pinned';
        binds.is_pinned = v2BoolNumber(change.pinned);
        break;
    }
    const affected = await v2Execute(
      connection,
      `UPDATE n_chat_messages SET ${fields}, updated_at = CURRENT_TIMESTAMP
       WHERE message_id = :message_id AND is_deleted = 0`,
      binds,
      false
    );
    if (affected !== 1) v2ServerError();

    let message: V2ChatMessage | null = null;
    if (change.kind === 'delete') {
      const structuralGuard = storedThreadRootGuard('m');
      const updated = await v2Execute(
        connection,
        visibility ? `UPDATE n_chat_channels c SET
          message_count=(SELECT COUNT(*) FROM n_chat_messages m WHERE m.channel_id=c.channel_id
            AND m.group_id=c.group_id AND m.is_deleted=0 ${structuralGuard}),
          (last_message_id,last_message_at)=(SELECT
            MAX(m.message_id) KEEP (DENSE_RANK LAST ORDER BY m.created_at,m.message_id),MAX(m.created_at)
            FROM n_chat_messages m WHERE m.channel_id=c.channel_id AND m.group_id=c.group_id
              AND m.is_deleted=0 ${structuralGuard}),
          updated_at=CURRENT_TIMESTAMP WHERE c.channel_id=:channel_id AND c.is_deleted=0` :
        `UPDATE n_chat_channels c
         SET message_count = GREATEST(c.message_count - 1, 0),
             last_message_id = CASE WHEN c.last_message_id = :message_id THEN
               (SELECT MAX(m.message_id) FROM n_chat_messages m WHERE m.channel_id = c.channel_id AND m.is_deleted = 0)
               ELSE c.last_message_id END,
             last_message_at = CASE WHEN c.last_message_id = :message_id THEN
               (SELECT MAX(m.created_at) KEEP (DENSE_RANK LAST ORDER BY m.message_id)
                FROM n_chat_messages m WHERE m.channel_id = c.channel_id AND m.is_deleted = 0)
               ELSE c.last_message_at END,
             updated_at = CURRENT_TIMESTAMP
         WHERE c.channel_id = :channel_id AND c.is_deleted = 0`,
        visibility ? { channel_id: channelId } : { message_id: messageId, channel_id: channelId },
        false
      );
      if (updated !== 1) v2ServerError();
    } else {
      message = await v2GetChatMessage(connection, userId, messageId, access, visibility);
    }
    await connection.commit();
    if (change.kind === 'delete') hintAudience('channel', channelId);
    await v2PublishMessageMutation(channelId, change.kind === 'delete'
      ? 'chat_message_deleted' : 'chat_message_updated', messageId, message, !!visibility);
    return message;
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

export async function v2UpdateChatMessage(
  event: H3Event, connection: oracledb.Connection, messageId: number
): Promise<V2Response<V2ChatMessage>> {
  const { userId } = v2Auth(event);
  const body = await v2ChatChannelBody(event);
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  if (!content || Buffer.byteLength(content, 'utf8') > 4000) v2BadRequest('content 参数错误');
  const message = await v2MutateChatMessage(connection, userId, messageId, { kind: 'edit', content });
  if (!message) v2ServerError();
  return v2Ok(message, 'chat message updated');
}

export async function v2DeleteChatMessage(
  event: H3Event, connection: oracledb.Connection, messageId: number
): Promise<V2Response<null>> {
  const { userId } = v2Auth(event);
  await v2MutateChatMessage(connection, userId, messageId, { kind: 'delete' });
  return v2Null('chat message deleted');
}

export async function v2SetChatMessagePinStatus(
  event: H3Event, connection: oracledb.Connection, messageId: number
): Promise<V2Response<V2ChatMessage>> {
  const { userId } = v2Auth(event);
  const body = await v2ChatChannelBody(event);
  const message = await v2MutateChatMessage(connection, userId, messageId, { kind: 'pin', pinned: v2Boolean(body.is_pinned) });
  if (!message) v2ServerError();
  return v2Ok(message, 'chat message pin status updated');
}

async function v2SetChatReaction(
  event: H3Event, connection: oracledb.Connection, messageId: number, add: boolean
): Promise<V2Response<V2ChatMessage>> {
  const { userId } = v2Auth(event);
  const body = await v2ChatChannelBody(event);
  const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';
  if (!emoji || emoji.length > 16 || Buffer.byteLength(emoji, 'utf8') > 32) v2BadRequest('emoji 参数错误');
  const message = await v2MutateChatMessage(connection, userId, messageId, { kind: 'reaction', emoji, add });
  if (!message) v2ServerError();
  return v2Ok(message, add ? 'chat reaction created' : 'chat reaction deleted');
}

export function v2CreateChatReaction(event: H3Event, connection: oracledb.Connection, messageId: number) {
  return v2SetChatReaction(event, connection, messageId, true);
}

export function v2DeleteChatReaction(event: H3Event, connection: oracledb.Connection, messageId: number) {
  return v2SetChatReaction(event, connection, messageId, false);
}

export async function v2SetChatReadStatus(
  event: H3Event,
  connection: oracledb.Connection,
  channelId: number
): Promise<V2Response<V2ChatReadStatusData>> {
  const auth = v2Auth(event);
  const body = await v2ChatChannelBody(event, true);
  const lastReadMessageId = body.last_read_message_id ?? null;
  if (lastReadMessageId !== null &&
      (typeof lastReadMessageId !== 'number' || !Number.isSafeInteger(lastReadMessageId) || lastReadMessageId <= 0)) {
    v2BadRequest('last_read_message_id 参数错误');
  }
  return v2Ok(
    await v2MarkChannelRead(
      connection,
      auth.userId,
      channelId,
      lastReadMessageId
    ),
    'chat read status updated'
  );
}

export async function v2SetChatChannelMuteStatus(
  event: H3Event,
  connection: oracledb.Connection,
  channelId: number
): Promise<V2Response<V2ChatChannelMuteData>> {
  const auth = v2Auth(event);
  const body = await v2ChatChannelBody(event);
  const muted = v2Boolean(body.is_muted);
  await v2LockChatChannelStatus(connection, auth.userId, channelId);

  if (muted) {
    await v2Execute(
      connection,
      `
      MERGE INTO n_chat_channel_mutes m
      USING (
        SELECT
          :channel_id AS channel_id,
          :user_id AS user_id
        FROM dual
      ) src
      ON (
        m.channel_id = src.channel_id
        AND m.user_id = src.user_id
      )
      WHEN NOT MATCHED THEN
        INSERT (channel_id, user_id)
        VALUES (src.channel_id, src.user_id)
      `,
      {
        channel_id: channelId,
        user_id: auth.userId
      },
      false
    );
  } else {
    await v2Execute(
      connection,
      `
      DELETE FROM n_chat_channel_mutes
      WHERE channel_id = :channel_id
        AND user_id = :user_id
      `,
      {
        channel_id: channelId,
        user_id: auth.userId
      },
      false
    );
  }

  await connection.commit();
  return v2Ok(
    {
      channel_id: channelId,
      is_muted: muted
    },
    'chat channel mute status updated'
  );
}

async function v2LockChatChannelStatus(
  connection: oracledb.Connection,
  userId: number,
  channelId: number,
  forThread = false
): Promise<ChatChannelAccess> {
  const { groupId } = await v2RequireChatChannelAccess(connection, userId, channelId, false, forThread);
  const group = await v2One(
    connection,
    `SELECT group_id FROM n_groups WHERE group_id = :group_id
     AND is_active = 1 AND is_deleted = 0 FOR UPDATE`,
    { group_id: groupId }
  );
  if (!group) {
    if (forThread) v2NotFound('话题不存在');
    v2Forbidden('无权访问该聊天频道');
  }
  const locked = await v2RequireChatChannelAccess(connection, userId, channelId, true, forThread);
  if (locked.groupId !== groupId) {
    if (forThread) v2NotFound('话题不存在');
    v2Forbidden('无权访问该聊天频道');
  }
  return locked;
}

export async function v2ListDirectConversations(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2DirectConversation[]>> {
  const auth = v2Auth(event);
  const page = v2Page(event);
  const raw = getQuery(event).conversation_id;
  const conversationId = raw === undefined ? 0 : typeof raw === 'string' &&
    /^[1-9][0-9]*$/.test(raw) && raw.trim() === raw ? Number(raw) : NaN;
  if (!Number.isSafeInteger(conversationId)) v2BadRequest('conversation_id 参数错误');

  const rows = await v2Rows(
    connection,
    `
    WITH ranked AS (
      SELECT
        inner_rows.*,
        ROW_NUMBER() OVER (
          ORDER BY NVL(inner_rows.last_message_at, inner_rows.updated_at) DESC,
                   inner_rows.conversation_id DESC
        ) AS rn
      FROM (
        SELECT
          c.conversation_id,
          c.created_at,
          c.updated_at,
          p.user_id,
          p.username,
          p.avatar_url,
          p.display_name,
          p.bio,
          p.location,
          p.website,
          p.is_verified,
          p.followers_count,
          p.following_count,
          p.posts_count,
          p.likes_count,
          fn_get_user_relationship(:viewer_id, p.user_id) AS relation,
          lm.message_id AS last_message_id,
          lm.content AS last_message_content,
          COALESCE(lu.display_name, lu.username) AS last_message_author,
          lm.created_at AS last_message_at,
          (
            SELECT COUNT(*)
            FROM n_direct_messages dm
            LEFT JOIN n_direct_conversation_reads r
              ON r.conversation_id = dm.conversation_id
             AND r.user_id = :viewer_id
            WHERE dm.conversation_id = c.conversation_id
              AND dm.sender_id <> :viewer_id
              AND dm.is_deleted = 0
              AND dm.message_id > NVL(r.last_read_message_id, 0)
          ) AS unread_count
        FROM n_direct_conversations c
        JOIN v_user_profile_public p
          ON p.user_id = CASE
            WHEN c.user_low_id = :viewer_id THEN c.user_high_id
            ELSE c.user_low_id
          END
        LEFT JOIN n_direct_messages lm
          ON lm.message_id = c.last_message_id
         AND lm.is_deleted = 0
        LEFT JOIN n_users lu ON lu.user_id = lm.sender_id
        WHERE c.is_deleted = 0
          AND (c.user_low_id = :viewer_id OR c.user_high_id = :viewer_id)
          AND (:conversation_id = 0 OR c.conversation_id = :conversation_id)
      ) inner_rows
    )
    SELECT r.*, t.total
    FROM (SELECT COUNT(*) AS total FROM ranked) t
    LEFT JOIN ranked r ON r.rn BETWEEN :start_row AND :end_row
    ORDER BY r.rn
    `,
    {
      viewer_id: auth.userId,
      conversation_id: conversationId,
      start_row: page.start,
      end_row: page.end
    }
  );

  return v2Ok(
    rows.filter(row => row.CONVERSATION_ID != null).map(v2MapDirectConversation),
    'success',
    v2PageMeta(page.page, page.page_size, v2Number(rows[0]?.TOTAL))
  );
}

export async function v2CreateDirectConversation(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2DirectConversation>> {
  const auth = v2Auth(event);
  const body =
    (await v2Body(event)) as Partial<V2CreateDirectConversationPayload>;
  const raw: unknown = body.target_user_id;
  const targetUserId = typeof raw === 'number' || (typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw))
    ? Number(raw) : 0;
  if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
    v2BadRequest('target_user_id 参数错误');
  }
  await v2AssertDirectTargetCanReceive(
    connection,
    auth.userId,
    targetUserId
  );

  const userLowId = Math.min(auth.userId, targetUserId);
  const userHighId = Math.max(auth.userId, targetUserId);
  const readPair = () => v2One(
    connection,
    `
    SELECT conversation_id, is_deleted
    FROM n_direct_conversations
    WHERE user_low_id = :user_low_id
      AND user_high_id = :user_high_id
    `,
    {
      user_low_id: userLowId,
      user_high_id: userHighId
    }
  );

  const existing = await readPair();
  if (existing && v2Boolean(existing.IS_DELETED)) v2Conflict('私聊会话已删除');
  let conversationId = v2Number(existing?.CONVERSATION_ID);
  if (!conversationId) {
    conversationId = await v2NextId(
      connection,
      'seq_direct_conversation_id'
    );
    try {
      await v2Execute(
      connection,
      `
      INSERT INTO n_direct_conversations (
        conversation_id,
        user_low_id,
        user_high_id,
        created_by
      ) VALUES (
        :conversation_id,
        :user_low_id,
        :user_high_id,
        :created_by
      )
      `,
      {
        conversation_id: conversationId,
        user_low_id: userLowId,
        user_high_id: userHighId,
        created_by: auth.userId
      }
      );
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('errorNum' in error) || error.errorNum !== 1) throw error;
      const winner = await readPair();
      if (!winner) throw error;
      if (v2Boolean(winner.IS_DELETED)) v2Conflict('私聊会话已删除');
      conversationId = v2Number(winner.CONVERSATION_ID);
    }
  }

  return v2Ok(
    await v2GetDirectConversation(
      connection,
      auth.userId,
      conversationId
    ),
    'direct conversation ready'
  );
}

export async function v2ListDirectMessages(
  event: H3Event,
  connection: oracledb.Connection,
  conversationId: number
): Promise<V2Response<V2DirectMessage[]>> {
  const auth = v2Auth(event);
  const query = getQuery(event);
  const search = chatMessageSearch(query, 'direct');
  const markRead = query.mark_read;
  if (markRead !== undefined && markRead !== 'true' && markRead !== 'false') v2BadRequest('mark_read 参数错误');
  const page = v2Page(event);
  const shouldMark = !search.active && page.page === 1 && markRead !== 'false';
  try {
    const access = await v2RequireDirectConversationAccess(
      connection,
      auth.userId,
      conversationId,
      shouldMark
    );

    const total = await v2Count(
      connection,
      `
      SELECT COUNT(*) AS total
      FROM n_direct_messages dm
      JOIN v_user_profile_public u ON u.user_id = dm.sender_id
      WHERE dm.conversation_id = :conversation_id
        AND dm.is_deleted = 0
        ${search.where}
      `,
      { conversation_id: conversationId, ...search.binds }
    );

    const rows = await v2Rows(
      connection,
      `
      SELECT *
      FROM (
        SELECT
          inner_rows.*,
          ROW_NUMBER() OVER (
            ORDER BY inner_rows.created_at DESC, inner_rows.message_id DESC
          ) AS rn
        FROM (
          SELECT
            dm.message_id,
            dm.conversation_id,
            dm.sender_id AS user_id,
            dm.content,
            dm.is_deleted,
            dm.created_at,
            dm.updated_at,
            dm.edited_at,
            dm.deleted_at,
            u.username,
            u.avatar_url,
            u.display_name,
            u.bio,
            u.location,
            u.website,
            u.is_verified,
            u.followers_count,
            u.following_count,
            u.posts_count,
            u.likes_count,
            fn_get_user_relationship(:viewer_id, u.user_id) AS relation
          FROM n_direct_messages dm
          JOIN v_user_profile_public u ON u.user_id = dm.sender_id
          WHERE dm.conversation_id = :conversation_id
            AND dm.is_deleted = 0
            ${search.where}
        ) inner_rows
      )
      WHERE rn BETWEEN :start_row AND :end_row
      ORDER BY created_at ASC, message_id ASC
      `,
      {
        viewer_id: auth.userId,
        conversation_id: conversationId,
        ...search.binds,
        start_row: page.start,
        end_row: page.end
      }
    );
    const messages = rows.map(row =>
      v2MapDirectMessage(row, auth.userId)
    );
    await hydrateDirectMessageExtras(connection,auth.userId,messages,true);

    const last = messages.at(-1);
    const advancedCursor = shouldMark && last &&
      await v2MarkDirectConversationRead(connection, auth.userId, conversationId, last.message_id) ? last.message_id : null;

    await connection.commit();
    if (advancedCursor !== null) await publishDirectRead(conversationId, auth.userId, access.participantUserId, advancedCursor);
    return v2Ok(
      messages,
      'success',
      v2PageMeta(page.page, page.page_size, total)
    );
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

export async function v2CreateDirectMessage(
  event: H3Event,
  connection: oracledb.Connection,
  conversationId: number
): Promise<V2Response<V2DirectMessage>> {
  const auth = v2Auth(event);
  const {content,mediaIds,replyId} = directMessageInput(await v2ChatChannelBody(event));
  const usesExtras = mediaIds.length > 0 || replyId !== null;
  if (usesExtras) await requireFeatureSchema(connection,'direct-message-extras');

  let access: DirectConversationAccess;
  let message: V2DirectMessage;
  let notification: Awaited<ReturnType<typeof v2StoreNotification>>;
  let readAdvanced: boolean;
  let committing = false;

  try {
    access = await v2RequireDirectConversationAccess(connection, auth.userId, conversationId, true);
    await v2AssertDirectTargetCanReceive(connection, auth.userId, access.participantUserId);
    await requirePublishAccess(connection, auth.userId);
    if (replyId !== null && !await v2One(connection,directMessageExtras.sql.query_message,{conversation_id:conversationId,message_id:replyId})) {
      v2BadRequest('回复消息不存在');
    }
    await lockDirectAttachments(connection,auth.userId,mediaIds);
    const messageId = await v2NextId(connection, 'seq_direct_message_id');
    const inserted = await v2Execute(
      connection,
      `
      INSERT INTO n_direct_messages (
        message_id,
        conversation_id,
        sender_id,
        content
      ) VALUES (
        :message_id,
        :conversation_id,
        :sender_id,
        :content
      )
      `,
      {
        message_id: messageId,
        conversation_id: conversationId,
        sender_id: auth.userId,
        content: content || ' '
      },
      false
    );
    if (inserted !== 1) v2ServerError();
    await attachDirectMessageExtras(connection,messageId,mediaIds,replyId);

    await v2Execute(
      connection,
      `
      UPDATE n_direct_conversations
      SET last_message_id = :message_id,
          last_message_at = CURRENT_TIMESTAMP,
          message_count = message_count + 1,
          updated_at = CURRENT_TIMESTAMP
      WHERE conversation_id = :conversation_id
      `,
      {
        message_id: messageId,
        conversation_id: conversationId
      },
      false
    );

    readAdvanced = await v2MarkDirectConversationRead(connection, auth.userId, conversationId, messageId);
    message = await v2GetDirectMessage(connection, auth.userId, conversationId, messageId, !usesExtras);
    const actorName = await v2UserDisplayName(connection, auth.userId);
    notification = await v2StoreNotification(connection, {
      userId: access.participantUserId,
      actorId: auth.userId,
      type: 'direct_message',
      title: `${actorName} 给你发来私信`,
      message: content ? v2NotificationPreview(content) : '[附件]',
      resourceType: 'direct_message',
      resourceId: messageId,
      metadata: { conversation_id: conversationId, event: 'direct_message_created' }
    }, false);
    committing = true;
    await connection.commit();
  } catch (error) {
    if (committing) v2ServerError();
    await connection.rollback();
    throw error;
  }

  hintUser(access.participantUserId);
  const delivery = await Promise.allSettled([
    v2PublishDirectEvent([auth.userId, access.participantUserId], 'direct_message', {
      conversation_id: conversationId, direct_message: message
    }),
    readAdvanced ? publishDirectRead(conversationId, auth.userId, access.participantUserId, message.message_id) : Promise.resolve(),
    notification ? v2DeliverStoredNotification(connection, notification) : Promise.resolve()
  ]);
  if (delivery.some(result => result.status === 'rejected')) {
    console.warn('[chat] direct message delivery unavailable');
  }
  return v2Ok(message, 'direct message created');
}

export async function v2ReadDirectMessage(event:H3Event,connection:oracledb.Connection) {
  const {userId} = v2Auth(event);
  const {conversationId,messageId} = directMessageIds(event);
  await v2RequireDirectConversationAccess(connection,userId,conversationId);
  await requireFeatureSchema(connection,'direct-message-extras');
  return v2Ok(await v2GetDirectMessage(connection,userId,conversationId,messageId));
}

export async function v2SetDirectReaction(event:H3Event,connection:oracledb.Connection,add:boolean) {
  const {userId} = v2Auth(event);
  const {conversationId,messageId} = directMessageIds(event);
  const body = await v2ChatChannelBody(event);
  if (Object.keys(body).length !== 1) v2BadRequest('emoji 参数错误');
  const emoji = directMessageEmoji(body.emoji);
  await requireFeatureSchema(connection,'direct-message-extras');
  let result: V2DirectMessage;
  let recipient: number;
  let affected: number;
  let committing = false;
  try {
    const access = await v2RequireDirectConversationAccess(connection,userId,conversationId,true);
    recipient = access.participantUserId;
    if (!await v2One(connection,directMessageExtras.sql.query_message,{conversation_id:conversationId,message_id:messageId})) {
      v2NotFound('私聊消息不存在');
    }
    affected = await v2Execute(connection,add ? directMessageExtras.sql.add_reaction : directMessageExtras.sql.remove_reaction,
      {message_id:messageId,user_id:userId,emoji},false);
    if (affected !== 0 && affected !== 1) v2ServerError();
    result = await v2GetDirectMessage(connection,userId,conversationId,messageId);
    committing = true;
    await connection.commit();
  } catch (error) {
    if (committing) v2ServerError();
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
  if (affected === 1) {
    try { await v2PublishDirectEvent([userId,recipient],'direct_message_updated',{conversation_id:conversationId,message_id:messageId}); }
    catch { console.warn('[chat] direct reaction delivery unavailable'); }
  }
  return v2Ok(result,add ? 'direct reaction created' : 'direct reaction deleted');
}
