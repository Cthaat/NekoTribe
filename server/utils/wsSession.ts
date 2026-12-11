// server/utils/wsSession.ts
// ======================================
// WebSocket 会话管理器
// ======================================
// 本文件管理所有 WebSocket 连接的会话状态，包括：
// 1. 会话的创建和销毁
// 2. 用户加入/离开房间的管理
// 3. 会话活动时间的跟踪
// 4. 房间成员的查询功能
//
// 注意：业务房间依赖 v2 登录态，匿名连接不进入会话池

// 导入 crossws 库的 Peer 类型
import type { Peer } from 'crossws';
import { createHash } from 'node:crypto';
import { parseChatRealtimeDetail, typingTtlMs } from './chat-realtime-details';
import { isCallServerEvent, parseCallEvent, type CallEventData, type CallServerEventType } from './webrtc-signaling';

export const WS_SERVER_ID = `ws_server_${Date.now()}_${Math.random().toString(36).slice(2)}`;

// =====================================
// 类型定义
// =====================================

export interface WSSessionAuthPayload {
  userId: number;
  userName?: string;
  sessionId?: string;
  jti?: string;
  type: 'access' | 'refresh';
  iat?: number;
  exp?: number;
}

/**
 * WebSocket 会话信息接口
 *
 * 每个 WebSocket 连接都对应一个会话对象
 * 该对象保存了连接的所有状态信息
 */
export interface WSSession {
  id: string;
  peer: Peer; // WebSocket 连接对象，用于发送消息
  auth: WSSessionAuthPayload; // 已认证的 v2 用户信息
  joinedRooms: Set<string>; // 用户已加入的房间集合（使用 Set 避免重复）
  lastActivity: number; // 最后活动时间戳，用于清理不活跃的连接
  authorize: () => Promise<boolean>;
  chatAccess?: {
    authorize: (channel: number) => Promise<boolean>;
    leave: (channel: number) => void;
    projectChannel?: (channel: number, message: number | null, deleted: boolean) => Promise<boolean | Record<string, unknown>>;
    authorizeDirect?: (conversation: number, message: number, deleted: boolean) => Promise<boolean>;
    authorizeDirectTyping?: (conversation: number, actor: number) => Promise<boolean>;
    authorizeDirectRead?: (conversation: number, reader: number, message: number) => Promise<boolean>;
    authorizeCall?: (type: CallServerEventType, data: CallEventData) => Promise<boolean>;
  };
  notificationTail: Promise<void>;
  pendingNotifications: number;
  closing: boolean;
  dispose: () => void;
  localEchoes: Map<string, number>;
}

// =====================================
// 会话管理器类
// =====================================

/**
 * WebSocket 会话管理器类
 *
 * 单例模式的会话管理器，负责管理所有活跃的 WebSocket 连接
 * 提供会话的增删改查、房间管理等功能
 */
class WSSessionManager {
  // 私有属性：存储所有会话的 Map
  // key: sessionId（会话ID）, value: WSSession（会话对象）
  private sessions = new Map<string, WSSession>();

  metrics() {
    const rooms = new Set<string>();
    for (const session of this.sessions.values()) {
      for (const room of session.joinedRooms) rooms.add(room);
    }
    return { connections: this.sessions.size, channels: rooms.size };
  }

  hasCapacity(): boolean {
    return this.sessions.size < 1024;
  }

  /**
   * 添加新的 WebSocket 会话
   * @param sessionId 唯一的会话标识符
   * @param peer WebSocket 连接对象
   *
   * 当有新的客户端连接时调用此方法
   */
  addSession(
    sessionId: string,
    peer: Peer,
    auth: WSSessionAuthPayload,
    authorize: () => Promise<boolean>,
    dispose: () => void = () => {},
    chatAccess?: WSSession['chatAccess']
  ): boolean {
    if (!this.hasCapacity() || this.sessions.has(sessionId) ||
        !Number.isSafeInteger(auth.userId) || auth.userId <= 0 || auth.type !== 'access') return false;
    // 创建新的会话对象
    const session: WSSession = {
      id: sessionId,
      peer, // 保存 WebSocket 连接对象
      auth,
      joinedRooms: new Set(), // 初始化空的房间集合
      lastActivity: Date.now(), // 记录当前时间为最后活动时间
      authorize,
      chatAccess,
      notificationTail: Promise.resolve(),
      pendingNotifications: 0,
      closing: false,
      dispose,
      localEchoes: new Map()
    };

    // 将会话添加到会话管理器中
    this.sessions.set(sessionId, session);
    console.log(`会话 ${sessionId} 已添加`);
    return true;
  }

  /**
   * 移除指定的 WebSocket 会话
   * @param sessionId 要移除的会话ID
   *
   * 当客户端断开连接时调用此方法
   * 会自动清理相关资源
   */
  removeSession(sessionId: string): WSSession | null {
    // 获取要删除的会话
    const session = this.sessions.get(sessionId);
    if (!session) return null; // 如果会话不存在，直接返回

    // 从会话管理器中删除该会话
    this.sessions.delete(sessionId);
    session.closing = true;
    session.localEchoes.clear();
    try { session.dispose(); } catch { /* Disposing one source must not retain the slot. */ }
    console.log(`会话 ${sessionId} 已移除`);
    return session;
  }

  /**
   * 根据会话ID获取会话对象
   * @param sessionId 会话ID
   * @returns 会话对象或 undefined（如果不存在）
   */
  getSession(sessionId: string): WSSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * 将指定会话加入房间
   * @param sessionId 会话ID
   * @param roomId 房间ID
   * @returns boolean - true 表示成功，false 表示失败（会话不存在）
   *
   * 房间是一个逻辑概念，用于将用户分组
   * 同一房间的用户可以互相发送消息
   */
  joinRoom(sessionId: string, roomId: string): boolean {
    // 获取指定的会话
    const session = this.sessions.get(sessionId);
    if (!session) return false; // 如果会话不存在，返回失败

    if (!session.joinedRooms.has(roomId) && session.joinedRooms.size >= 64) return false;

    // 将房间ID添加到用户的已加入房间集合中
    // Set.add() 方法会自动去重，所以重复加入同一房间不会有问题
    session.joinedRooms.add(roomId);
    // 记录日志
    console.log(`会话 ${sessionId} 加入房间: ${roomId}`);
    return true; // 返回成功
  }

  /**
   * 将指定会话从房间中移除
   * @param sessionId 会话ID
   * @param roomId 房间ID
   * @returns boolean - true 表示成功，false 表示失败（会话不存在）
   */
  leaveRoom(sessionId: string, roomId: string): boolean {
    // 获取指定的会话
    const session = this.sessions.get(sessionId);
    if (!session) return false; // 如果会话不存在，返回失败

    // 从用户的已加入房间集合中移除指定房间
    // Set.delete() 方法会删除指定元素，如果元素不存在也不会报错
    session.joinedRooms.delete(roomId);

    // 记录日志
    console.log(`会话 ${sessionId} 离开房间: ${roomId}`);
    return true; // 返回成功
  }

  /**
   * 获取指定房间内的所有会话
   * @param roomId 房间ID
   * @returns WSSession[] - 房间内所有会话的数组
   *
   * 这个方法遍历所有会话，找出加入了指定房间的会话
   * 用于向房间内所有用户发送消息
   */
  getRoomSessions(roomId: string): WSSession[] {
    const sessions: WSSession[] = [];

    // 遍历所有会话
    for (const session of this.sessions.values()) {
      // 检查会话是否加入了指定房间
      if (session.joinedRooms.has(roomId)) {
        sessions.push(session); // 添加到结果数组中
      }
    }

    return sessions; // 返回房间内所有会话的数组
  }

  getUserSessions(userId: number): WSSession[] {
    const sessions: WSSession[] = [];

    for (const session of this.sessions.values()) {
      if (session.auth.userId === userId) {
        sessions.push(session);
      }
    }

    return sessions;
  }

  getUserSessionCount(userId: number): number {
    return this.getUserSessions(userId).length;
  }

  isUserOnline(userId: number): boolean {
    return this.getUserSessionCount(userId) > 0;
  }

  /**
   * 更新指定会话的最后活动时间
   * @param sessionId 会话ID
   *
   * 每当收到客户端消息时，都应该调用此方法更新活动时间
   * 这用于实现会话超时清理功能
   */
  updateActivity(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      // 更新为当前时间戳
      session.lastActivity = Date.now();
    }
  }

  /**
   * 获取所有活跃的会话
   * @returns WSSession[] - 所有会话的数组
   *
   * 用于广播消息，向所有连接的用户发送消息
   */
  getAllSessions(): WSSession[] {
    // 将 Map 的 values 转换为数组并返回
    return Array.from(this.sessions.values());
  }

  /**
   * 清理超时的会话连接
   * @param timeoutMs 超时时间（毫秒），默认30分钟
   *
   * 定期调用此方法可以清理长时间不活跃的连接
   * 避免内存泄漏和资源浪费
   */
  cleanupInactiveSessions(
    timeoutMs: number = 30 * 60 * 1000
  ): void {
    const now = Date.now(); // 当前时间戳
    const expiredSessions: string[] = []; // 存储过期会话ID的数组

    // 遍历所有会话，找出超时的会话
    for (const [sessionId, session] of this.sessions) {
      // 如果最后活动时间距离现在超过了超时时间，则认为会话过期
      if (now - session.lastActivity > timeoutMs) {
        expiredSessions.push(sessionId);
      }
    }

    // 移除所有过期的会话
    for (const sessionId of expiredSessions) {
      const session = this.sessions.get(sessionId);
      if (session) closeWsSession(session);
      this.removeSession(sessionId);
    }

    // 如果清理了会话，记录日志
    if (expiredSessions.length > 0) {
      console.log(
        `清理了 ${expiredSessions.length} 个超时会话`
      );
    }
  }
}

// =====================================
// 导出会话管理器实例
// =====================================

/**
 * 导出会话管理器的单例实例
 *
 * 使用单例模式确保整个应用只有一个会话管理器实例
 * 这样可以在不同模块间共享会话状态
 */
export const sessionManager = new WSSessionManager();

export function sendWsToRoom(
  roomId: string,
  message: unknown
): Promise<void> {
  return sendWsToTargets(sessionManager.getRoomSessions(roomId), message);
}

export function sendWsToUser(
  userId: number,
  message: unknown
): Promise<void> {
  return sendWsToTargets(sessionManager.getUserSessions(userId), message);
}

function closeWsSession(session: WSSession, hard = false): void {
  if (session.closing) return;
  session.closing = true;
  if (sessionManager.getSession(session.id) === session) sessionManager.removeSession(session.id);
  try {
    if (hard && typeof session.peer.terminate === 'function') session.peer.terminate();
    else session.peer.close();
  } catch { /* The peer may already be closed. */ }
}

export function disconnectWsSession(sessionId: string): void {
  const session = sessionManager.getSession(sessionId);
  if (session) closeWsSession(session);
}

async function authorizeNotification(session: WSSession): Promise<boolean> {
  return authorizeWithTimeout(session.authorize);
}

async function authorizeWithTimeout<T>(authorize: () => Promise<T>): Promise<T | false> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      authorize(),
      new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), 1_500);
      })
    ]);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Re-check the access token and database session without a cached result. */
export async function revalidateWsSession(sessionId: string): Promise<boolean> {
  const session = sessionManager.getSession(sessionId);
  if (!session || session.closing) return false;
  const authorized = await authorizeNotification(session);
  if (sessionManager.getSession(sessionId) !== session || session.closing) return false;
  if (!authorized) closeWsSession(session);
  return authorized;
}

/** Limit concurrent checks so a large number of connections cannot exhaust the database pool. */
export async function revalidateWsSessions(): Promise<void> {
  const sessions = sessionManager.getAllSessions();
  let next = 0;
  const workers = Array.from({ length: Math.min(sessions.length, 16) }, async () => {
    while (next < sessions.length) {
      const session = sessions[next++];
      if (session && sessionManager.getSession(session.id) === session) {
        await revalidateWsSession(session.id);
      }
    }
  });
  await Promise.all(workers);
}

/** Deliver notifications only after a fresh check of this specific connection. */
export async function sendWsNotificationToUser(
  userId: number,
  message: unknown
): Promise<void> {
  await sendWsToTargets(sessionManager.getUserSessions(userId), message);
}

export function sendWsToAll(message: unknown): Promise<void> {
  return sendWsToTargets(sessionManager.getAllSessions(), message);
}

const MAX_WS_FRAME_BYTES = 262144;
const MAX_WS_BUFFERED_BYTES = 16 * MAX_WS_FRAME_BYTES;

function validWire(raw: string): boolean {
  return raw.length <= MAX_WS_FRAME_BYTES && new TextEncoder().encode(raw).byteLength <= MAX_WS_FRAME_BYTES;
}

type ChatDelivery = {channel: number; typingUser?: number; channelMessage?: number; channelDeleted?: boolean; channelRefresh?: true} |
  {conversation: number; message: number; deleted: boolean} |
  {typingConversation: number; typingUser: number} |
  {readConversation: number; reader: number; message: number} |
  {call: CallEventData; type: CallServerEventType};

function chatDelivery(raw: string): ChatDelivery | null | undefined {
  let frame: { type?: string; room?: string; timestamp?: number; data?: {
    channel_id?: number; conversation_id?: number; message_id?: number; server_id?: string;
    message?: {channel_id?: number; message_id?: number}; direct_message?: {conversation_id?: number; message_id?: number};
  } };
  try { frame = JSON.parse(raw); } catch { return undefined; }
  if (typeof frame?.type === 'string' && isCallServerEvent(frame.type)) {
    const call = parseCallEvent(frame.type,frame.data);
    return call && Object.keys(frame).length === 3 && typeof frame.timestamp === 'number' &&
      Number.isSafeInteger(frame.timestamp) && frame.timestamp >= 0 ? {call,type:frame.type} : null;
  }
  const detail = parseChatRealtimeDetail(frame?.type, frame?.data);
  if (detail === null) return null;
  if (detail && 'read' in detail) {
    return {readConversation:detail.read.conversation_id,reader:detail.read.reader_id,message:detail.read.last_read_message_id};
  }
  if (detail && 'typing' in detail) {
    if (typeof frame.timestamp !== 'number' || Date.now() - frame.timestamp >= typingTtlMs) return null;
    return 'channel_id' in detail.typing
      ? {channel:detail.typing.channel_id,typingUser:detail.typing.user_id}
      : {typingConversation:detail.typing.conversation_id,typingUser:detail.typing.user_id};
  }
  if (frame?.type === 'direct_message' || frame?.type === 'direct_message_deleted' || frame?.type === 'direct_message_updated') {
    const deleted = frame.type === 'direct_message_deleted';
    const idOnly = frame.type !== 'direct_message';
    const conversation = frame.data?.conversation_id;
    const message = idOnly ? frame.data?.message_id : frame.data?.direct_message?.message_id;
    if (typeof conversation !== 'number' || !Number.isSafeInteger(conversation) || conversation <= 0 ||
        (!idOnly && frame.data?.direct_message?.conversation_id !== conversation) ||
        typeof message !== 'number' || !Number.isSafeInteger(message) || message <= 0) return null;
    const serverId = frame.data?.server_id;
    if (idOnly && (!Object.keys(frame.data ?? {}).every(key => ['conversation_id', 'message_id', 'server_id'].includes(key)) ||
        serverId !== undefined && (typeof serverId !== 'string' || serverId.length === 0))) return null;
    return {conversation, message, deleted};
  }
  if (frame?.type === 'room_message') return null;
  if (!frame || !['chat_message', 'chat_message_updated', 'chat_message_deleted', 'chat_reaction_updated',
    'chat_channel_updated'].includes(frame.type ?? '')) return undefined;
  const channel = frame.data?.channel_id;
  if (typeof channel !== 'number' || !Number.isSafeInteger(channel) || channel <= 0 ||
      (frame.room != null && frame.room !== `chat:channel:${channel}`)) return null;
  if (frame.type === 'chat_channel_updated') {
    return typeof frame.timestamp === 'number' && Number.isSafeInteger(frame.timestamp) && frame.timestamp >= 0
      ? { channel, channelRefresh: true } : null;
  }
  const message = frame.data?.message_id ?? frame.data?.message?.message_id;
  if (typeof message !== 'number' || !Number.isSafeInteger(message) || message <= 0 ||
      (frame.data?.message && frame.data.message.channel_id !== channel)) return null;
  return { channel, channelMessage: message, channelDeleted: frame.type === 'chat_message_deleted' };
}

function echoKey(raw: string): string | null {
  let event: unknown;
  try { event = JSON.parse(raw) as unknown; } catch { return null; }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  const frame = event as Record<string, unknown>;
  if (frame.type === 'presence_update' || !frame.data || typeof frame.data !== 'object' || Array.isArray(frame.data)) return null;
  if ((frame.data as Record<string, unknown>).server_id !== WS_SERVER_ID) return null;
  return createHash('sha256').update(raw).digest('hex');
}

function pruneEchoes(session: WSSession): void {
  const oldest = Date.now() - 60_000;
  for (const [key, time] of session.localEchoes) if (time < oldest) session.localEchoes.delete(key);
}

function enqueueWs(session: WSSession, raw: string, local: boolean): Promise<void> {
  if (session.closing || sessionManager.getSession(session.id) !== session) return Promise.resolve();
  if (!validWire(raw)) { closeWsSession(session, true); return Promise.resolve(); }
  pruneEchoes(session);
  const fingerprint = echoKey(raw);
  if (!local && fingerprint && session.localEchoes.has(fingerprint)) return Promise.resolve();
  if (session.pendingNotifications >= 16) { closeWsSession(session, true); return Promise.resolve(); }
  if (local && fingerprint) {
    session.localEchoes.delete(fingerprint);
    session.localEchoes.set(fingerprint, Date.now());
    while (session.localEchoes.size > 128) {
      const key = session.localEchoes.keys().next().value;
      if (key !== undefined) session.localEchoes.delete(key);
    }
  }
  session.pendingNotifications++;
  const delivery = session.notificationTail.then(async () => {
    const active = () => !session.closing && sessionManager.getSession(session.id) === session;
    if (!active()) return;
    if (!await authorizeNotification(session)) { closeWsSession(session); return; }
    if (!active()) return;
    const chat = chatDelivery(raw);
    let outgoing = raw;
    if (chat === null) return;
    if (chat && 'call' in chat) {
      const authorize = session.chatAccess?.authorizeCall;
      if (!authorize || !await authorizeWithTimeout(() => authorize(chat.type,chat.call)) || !active()) return;
    } else if (chat && 'conversation' in chat) {
      const authorize = session.chatAccess?.authorizeDirect;
      if (!authorize || !await authorizeWithTimeout(() => authorize(chat.conversation, chat.message, chat.deleted)) || !active()) return;
    } else if (chat && 'typingConversation' in chat) {
      const authorize = session.chatAccess?.authorizeDirectTyping;
      if (chat.typingUser === session.auth.userId || !authorize ||
          !await authorizeWithTimeout(() => authorize(chat.typingConversation, chat.typingUser)) || !active()) return;
    } else if (chat && 'readConversation' in chat) {
      const authorize = session.chatAccess?.authorizeDirectRead;
      if (!authorize || !await authorizeWithTimeout(() => authorize(chat.readConversation, chat.reader, chat.message)) || !active()) return;
    } else if (chat) {
      const {channel} = chat;
      const room = `chat:channel:${channel}`;
      const access = session.chatAccess;
      if (!access || chat.typingUser === session.auth.userId || !session.joinedRooms.has(room)) return;
      const allowed = await authorizeWithTimeout(() => access.authorize(channel));
      if (!active() || !session.joinedRooms.has(room)) return;
      if (!allowed) {
        sessionManager.leaveRoom(session.id, room);
        access.leave(channel);
        return;
      }
      const project = access.projectChannel;
      if (chat.channelRefresh && !project) return;
      if (project && chat.typingUser === undefined) {
        const projection = await authorizeWithTimeout(() => project(channel, chat.channelMessage ?? null, !!chat.channelDeleted));
        if (!projection || !active() || !session.joinedRooms.has(room)) return;
        if (chat.channelRefresh) {
          const { timestamp } = JSON.parse(raw);
          outgoing = JSON.stringify({ type: 'chat_channel_updated', timestamp, room, data: { channel_id: channel } });
        } else if (projection !== true) {
          const { type, timestamp, data } = JSON.parse(raw);
          outgoing = JSON.stringify({ type, timestamp, room, data: {
            ...projection, channel_id: channel,
            ...(typeof data.server_id === 'string' ? { server_id: data.server_id } : {})
          } });
        }
      }
    }
    try {
      const socket = session.peer.websocket;
      if ((typeof socket?.readyState === 'number' && socket.readyState !== 1) ||
          (typeof socket?.bufferedAmount === 'number' && socket.bufferedAmount + new TextEncoder().encode(outgoing).byteLength > MAX_WS_BUFFERED_BYTES)) {
        closeWsSession(session, true); return;
      }
      session.peer.send(outgoing);
    } catch { closeWsSession(session); }
  }).finally(() => { session.pendingNotifications--; });
  session.notificationTail = delivery;
  return delivery;
}

function encodeMessage(message: unknown): string | undefined {
  try { return JSON.stringify(message); } catch { return undefined; }
}

async function sendWsToTargets(targets: WSSession[], message: unknown): Promise<void> {
  const raw = encodeMessage(message);
  if (typeof raw !== 'string') { targets.forEach(session => closeWsSession(session)); return; }
  await Promise.all(targets.map(session => enqueueWs(session, raw, true)));
}

export async function sendWsEventToSession(sessionId: string, message: unknown): Promise<void> {
  const session = sessionManager.getSession(sessionId);
  if (!session) return;
  const raw = encodeMessage(message);
  if (typeof raw !== 'string') { closeWsSession(session); return; }
  await enqueueWs(session, raw, false);
}

export async function sendWsRawToSession(sessionId: string, raw: string): Promise<void> {
  const session = sessionManager.getSession(sessionId);
  if (session) await enqueueWs(session, raw, false);
}

/**
 * 定期清理超时会话的定时器
 *
 * 每5分钟检查一次，自动清理30分钟内无活动的会话
 * 这有助于释放内存和清理僵尸连接
 */
setInterval(
  () => {
    sessionManager.cleanupInactiveSessions();
  },
  5 * 60 * 1000
).unref(); // 5分钟 = 5 * 60 * 1000 毫秒

let revalidationRunning = false;
setInterval(() => {
  if (revalidationRunning) return;
  revalidationRunning = true;
  void revalidateWsSessions().finally(() => { revalidationRunning = false; });
}, 30_000).unref();
