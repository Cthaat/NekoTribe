// Nitro / crossws 实时 WebSocket 网关处理器（端点 /_ws）。
// 职责：
// 1. 握手阶段（upgrade）：校验 Origin 白名单/同源规则、执行无缓存 Oracle 活跃会话认证与节点容量准入；
// 2. 建连阶段（open）：注册会话管理器、绑定频道/私信/输入态/已读/WebRTC 通话信令鉴权回调，建立 Redis 跨实例订阅并广播上线态；
// 3. 消息与断开阶段（message/close/error）：实施 64KB 帧长与 16 条背压限制的串行入站派发、输入态节流扇出、会话清理及 95 秒宽限离线广播。
import type { Peer } from 'crossws';
import { v2VerifyAccessToken } from '~/server/services/v2/auth';
import { v2CanAccessChatChannel, v2CanDeliverDirectMessage, v2CanDeliverDirectRead, v2DirectTypingPeer, v2ProjectChannelMessageEvent } from '~/server/services/v2/chat';
import {
  v2PublishUserPresence,
  v2TouchAuthSession
} from '~/server/services/v2/presence';
import { getOracleConnection } from '~/server/utils/oracle';
import { resolveCorsOrigin } from '~/server/utils/cors';
import { attachOracleQueryCacheWithSource } from '~/server/utils/oracle-query-cache';
import type { WSMessage } from '~/server/utils/redis';
import { getRedisClient, publishMessage, REDIS_CHANNELS } from '~/server/utils/redis';
import { createRedisRealtimeTransport } from '~/server/utils/realtime-redis';
import { createRealtimeSubscription } from '~/server/utils/realtime-subscription';
import type { RealtimeSubscription } from '~/server/utils/realtime-subscription';
import type { WSSessionAuthPayload } from '~/server/utils/wsSession';
import {
  WS_SERVER_ID,
  sendWsEventToSession,
  sendWsRawToSession,
  sendWsToRoom,
  sendWsToUser,
  disconnectWsSession,
  revalidateWsSession,
  sessionManager
} from '~/server/utils/wsSession';
import { touchActiveSession } from '~/server/utils/auth-session';
import { isTypingEvent, typingInput, typingMinIntervalMs, type TypingEvent } from '~/server/utils/chat-realtime-details';
import { isCallClientEvent } from '~/server/utils/webrtc-signaling';
import { createWebRtcSocket } from '~/server/services/v2/webrtc-socket';
import { correlationId, observeHttp } from '~/server/utils/observability';
import { logInfo } from '~/server/utils/logging';

// 在 crossws Peer 对象上附加的生命周期状态、串行入站队列、节流时间戳及实时/通话句柄。
type ExtendedPeer = Peer & {
  sessionId?: string;
  connectionClosed?: boolean;
  opening?: boolean;
  failed?: boolean;
  ready?: boolean;
  sessionAuth?: WSSessionAuthPayload;
  realtime?: RealtimeSubscription;
  inboundTail?: Promise<void>;
  pendingInbound?: number;
  lastTyping?: Partial<Record<TypingEvent, number>>;
  call?: ReturnType<typeof createWebRtcSocket>;
};

// 兼容 Fetch Headers 与 Node IncomingHttpHeaders 的握手请求抽象。
interface WsPeerRequest {
  url?: string;
  headers?: Headers | Record<string, string | string[] | undefined>;
}

// 解析后的客户端入站控制帧结构。
interface ClientMessage {
  type: string;
  data?: unknown;
}

// 生成单节点内唯一的 WebSocket 会话标识。
function generateSessionId(): string {
  return `ws_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

// 将数字聊天频道 ID 格式化为本地会话管理器使用的房间键。
function chatRoomId(channelId: number): string {
  return `chat:channel:${channelId}`;
}

// 获取挂载了 Redis 协调查询缓存的 Oracle 连接，用于在线状态发布与断连活跃时间刷新等非鉴权路径。
async function getCachedWsOracleConnection(options: {
  authUserId?: number | null;
  path?: string;
} = {}) {
  const connection = await getOracleConnection();
  return attachOracleQueryCacheWithSource(
    {
      redis: getRedisClient(),
      authUserId: options.authUserId ?? null,
      requestId: `ws:${WS_SERVER_ID}`,
      path: options.path ?? '/_ws'
    },
    connection
  );
}

// 运行期类型守卫：判断未知值是否为非数组普通对象。
function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

// 大小写无关地从 Web Headers 或普通对象头映射中读取单个请求头值。
function headerValue(
  headers: WsPeerRequest['headers'],
  name: string
): string {
  if (!headers) return '';
  if (headers instanceof Headers) {
    return headers.get(name) ?? '';
  }

  const matchedKey = Object.keys(headers).find(
    key => key.toLowerCase() === name.toLowerCase()
  );
  const value = matchedKey ? headers[matchedKey] : undefined;
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

// 从 Cookie 请求头中解析指定键的值，解码异常时回退为原始未解码片段。
function cookieValue(cookieHeader: string, name: string): string {
  const item = cookieHeader
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith(`${name}=`));
  if (!item) return '';

  try {
    return decodeURIComponent(item.slice(name.length + 1));
  } catch {
    return item.slice(name.length + 1);
  }
}

// 从 crossws Peer 提取握手请求对象。
function peerRequest(peer: Peer): WsPeerRequest {
  return peer.request as unknown as WsPeerRequest;
}

// 按优先级提取 WebSocket 握手访问令牌：查询参数 token > Authorization Bearer > access_token Cookie。
function extractRequestToken(request: WsPeerRequest): string {
  const url = new URL(request?.url ?? '/_ws', 'http://localhost');
  const queryToken = url.searchParams.get('token');
  if (queryToken) return queryToken;

  const authorization = headerValue(request?.headers, 'authorization')
    .replace(/^Bearer\s+/i, '')
    .trim();
  if (authorization) return authorization;

  return cookieValue(
    headerValue(request?.headers, 'cookie'),
    'access_token'
  );
}

// 验证握手请求的访问令牌并在 Oracle 中实时刷新会话活跃态（禁止经由查询缓存以保证登出/吊销即时生效）。
async function authenticateRequest(request: WsPeerRequest): Promise<WSSessionAuthPayload | null> {
  const token = extractRequestToken(request);
  if (!token) return null;

  const payload = v2VerifyAccessToken(
    token
  ) as WSSessionAuthPayload | null;
  if (!payload || !Number.isSafeInteger(payload.userId) || payload.userId <= 0 ||
      payload.type !== 'access' || typeof payload.sessionId !== 'string' || !payload.sessionId ||
      typeof payload.jti !== 'string' || !payload.jti) {
    return null;
  }

  // Session checks must never use the Oracle query cache: revocation is immediate.
  const connection = await getOracleConnection();
  try {
    const active = await touchActiveSession(connection, {
      userId: payload.userId, sessionId: payload.sessionId, jti: payload.jti
    });
    return active ? payload : null;
  } finally {
    await connection.close();
  }
}

// 对已建立或升级中的 Peer 执行会话认证（供 open 建连及定时会话复验回调使用）。
function authenticatePeer(peer: Peer): Promise<WSSessionAuthPayload | null> {
  return authenticateRequest(peerRequest(peer));
}

// 构造握手拒绝时的标准 v2 JSON HTTP 响应（禁止缓存）。
function handshakeError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({code, message, data: null, meta: null}), {
    status, headers: {'content-type': 'application/json', 'cache-control': 'private, no-store'}
  });
}

// 解析客户端文本消息：输入态与 WebRTC 通话信令严格限定仅允许 { type, data } 两键，非 JSON 文本仅兼容包含 ping 的保活探测。
function parseClientMessage(raw: string): ClientMessage | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      return null;
    }
    if ((isTypingEvent(parsed.type) || isCallClientEvent(parsed.type)) && Object.keys(parsed).length !== 2) return null;
    return {
      type: parsed.type,
      data: parsed.data
    };
  } catch {
    return raw.includes('ping') ? { type: 'ping' } : null;
  }
}

// 从频道加入/离开消息载荷中提取正整数频道 ID（兼容 camelCase 与 snake_case 字段）。
function channelIdFromData(data: unknown): number | null {
  if (!isRecord(data)) return null;
  const raw = data.channelId ?? data.channel_id;
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\+?[0-9]+$/.test(raw))) return null;
  const channelId = Number(raw);
  return Number.isSafeInteger(channelId) && channelId > 0
    ? channelId
    : null;
}

// 直接向尚未注册会话管理器或即将关闭的原始 Peer 发送封装后的实时帧。
function sendPeer(
  peer: Peer,
  type: WSMessage['type'],
  data: Record<string, unknown>
): void {
  peer.send(
    JSON.stringify({
      type,
      data,
      timestamp: Date.now()
    } satisfies WSMessage)
  );
}

// 通过会话管理器向指定 sessionId 发送带时间戳的标准 WSMessage 事件帧。
function sendSession(
  sessionId: string, type: WSMessage['type'], data: Record<string, unknown>
): Promise<void> {
  return sendWsEventToSession(sessionId, {type, data, timestamp: Date.now()} satisfies WSMessage);
}

// 按用户 ID 记录断连后的延迟离线广播定时器，95 秒宽限期略大于 90 秒在线判定窗口，避免页面刷新造成在线态抖动。
const presenceOfflineTimers = new Map<number, ReturnType<typeof setTimeout>>();
const PRESENCE_OFFLINE_GRACE_MS = 95_000;

// 处理客户端加入聊天频道请求：查库校验频道访问权限、加入本地房间并订阅对应 Redis 频道，任一环节失败时回滚本地房间状态。
async function handleJoinChatChannel(sessionId: string, data: unknown): Promise<void> {
  const session = sessionManager.getSession(sessionId);
  if (!session || session.closing) return;
  const channelId = channelIdFromData(data);
  if (!channelId) {
    await sendSession(sessionId, 'error', {message: 'channelId 参数错误'});
    return;
  }
  let canAccess = false;
  try {
    const connection = await getOracleConnection();
    try { canAccess = await v2CanAccessChatChannel(connection, session.auth.userId, channelId); }
    finally { await connection.close(); }
  } catch {
    await sendSession(sessionId, 'error', {message: '服务暂不可用'});
    return;
  }
  // 异步查库返回后复查会话未替换且未关闭，避免向过期连接写状态。
  if (sessionManager.getSession(sessionId) !== session || session.closing) return;
  if (!canAccess) {
    await sendSession(sessionId, 'error', {message: '无权访问该聊天频道', channel_id: channelId});
    return;
  }
  const roomId = chatRoomId(channelId);
  if (!sessionManager.joinRoom(sessionId, roomId)) {
    await sendSession(sessionId, 'error', {message: '加入的聊天频道已达上限'});
    return;
  }
  // 若 Redis 订阅未能成功挂载该频道，立即退出本地房间保持两边状态一致。
  if (!(session.peer as ExtendedPeer).realtime?.joinChat(channelId)) {
    sessionManager.leaveRoom(sessionId, roomId);
    await sendSession(sessionId, 'error', {message: '服务暂不可用'});
    return;
  }
  await sendSession(sessionId, 'system_notification', {message: 'chat channel joined', channel_id: channelId, room: roomId});
}

// 处理客户端离开聊天频道请求：同步从本地房间与 Redis 实时订阅中移除该频道。
function handleLeaveChatChannel(sessionId: string, data: unknown): void {
  const session = sessionManager.getSession(sessionId);
  const channelId = channelIdFromData(data);
  if (!session || !channelId) return;
  sessionManager.leaveRoom(sessionId, chatRoomId(channelId));
  (session.peer as ExtendedPeer).realtime?.leaveChat(channelId);
}

// 处理私信/群频道输入态事件（typing_start / typing_stop）：按事件类型节流，实时鉴权后同时投递本节点连接与 Redis 跨实例频道。
async function handleTyping(sessionId: string, type: TypingEvent, data: unknown): Promise<void> {
  const scope = typingInput(data);
  const session = sessionManager.getSession(sessionId);
  if (!scope || !session) return;
  const extended = session.peer as ExtendedPeer;
  const room = 'channel_id' in scope ? chatRoomId(scope.channel_id) : null;
  // 频道输入态要求发送方当前已加入该房间，避免向未加入频道注入事件。
  if (room && !session.joinedRooms.has(room)) return;
  const now = Date.now();
  const last = extended.lastTyping ??= {};
  if (now - (last[type] ?? 0) < typingMinIntervalMs) return;
  last[type] = now;
  const userId = session.auth.userId;
  const frame: WSMessage = {type,data:{...scope,user_id:userId,server_id:WS_SERVER_ID},timestamp:now};
  const active = () => sessionManager.getSession(sessionId) === session && !session.closing;

  try {
    const connection = await getOracleConnection();
    let peer: number | null = null;
    let channelAllowed = false;
    try {
      if ('conversation_id' in scope) {
        peer = await v2DirectTypingPeer(connection, userId, scope.conversation_id);
      } else {
        channelAllowed = await v2CanAccessChatChannel(connection, userId, scope.channel_id);
      }
    } finally { await connection.close(); }
    if (!active()) return;
    if (peer && peer !== userId) {
      await Promise.allSettled([sendWsToUser(peer, frame), publishMessage(REDIS_CHANNELS.USER_MESSAGE + peer, frame)]);
    } else if ('channel_id' in scope && channelAllowed && room && session.joinedRooms.has(room)) {
      await Promise.allSettled([sendWsToRoom(room, frame), publishMessage(REDIS_CHANNELS.CHAT_CHANNEL + scope.channel_id, frame)]);
    }
  } catch { /* Typing state expires on clients when delivery is unavailable. */ }
}

// 取消并移除指定用户挂起的延迟离线广播定时器（如用户重连时调用）。
function clearPresenceOfflineTimer(userId: number): void {
  const timer = presenceOfflineTimers.get(userId);
  if (!timer) return;
  clearTimeout(timer);
  presenceOfflineTimers.delete(userId);
}

// 在用户本地所有连接均关闭后安排延迟离线状态广播；限制 Map 上限 1024 条并淘汰最早条目以防高断连峰值导致内存膨胀。
function schedulePresenceOfflinePublish(userId: number): void {
  clearPresenceOfflineTimer(userId);
  if (presenceOfflineTimers.size >= 1024) {
    const oldest = presenceOfflineTimers.keys().next().value;
    if (oldest !== undefined) clearPresenceOfflineTimer(oldest);
  }
  const timer = setTimeout(async () => {
    presenceOfflineTimers.delete(userId);
    if (sessionManager.isUserOnline(userId)) return;
    try {
      const connection = await getCachedWsOracleConnection({authUserId: userId, path: '/_ws/presence/offline'});
      try { await v2PublishUserPresence(connection, userId); }
      finally { await connection.close(); }
    } catch { console.warn('[ws] delayed presence unavailable'); }
  }, PRESENCE_OFFLINE_GRACE_MS);
  timer.unref?.();
  presenceOfflineTimers.set(userId, timer);
}

// 导出 crossws WebSocket 路由处理器，覆盖 HTTP 升级握手与连接全生命周期回调。
export default defineWebSocketHandler({
  // HTTP Upgrade 握手门禁：核验 Origin（CORS 白名单或同源回退）、令牌有效性与节点会话容量，并统一记录 X-Request-Id 与指标。
  async upgrade(request) {
    const startedAt = performance.now();
    const requestId = correlationId(request.headers.get('x-request-id'));
    const complete = (response?: Response) => {
      const status = response?.status ?? 101;
      const elapsed = performance.now() - startedAt;
      observeHttp('GET', status, elapsed / 1000);
      logInfo('http:response', { request_id: requestId, method: 'GET', path: '/_ws', statusCode: status, durationMs: Math.floor(elapsed) });
      if (!response) return { headers: { 'X-Request-Id': requestId } };
      response.headers.set('X-Request-Id', requestId);
      return response;
    };
    const origin = request.headers.get('origin');
    // 若浏览器携带了 Origin 且不在 CORS 允许列表，则进一步校验是否严格匹配当前 BASE_URL（HTTPS）或 Host（HTTP）同源。
    if (origin !== null && !resolveCorsOrigin(origin)) {
      const host = request.headers.get('host');
      let sameOrigin = false;
      try {
        const parsed = new URL(origin);
        const publicBase = (process.env.BASE_URL ?? '').trim().replace(/\/+$/, '');
        sameOrigin = parsed.origin === origin && (
          parsed.protocol === 'https:' && origin === publicBase ||
          parsed.protocol === 'http:' && !!host && origin === `http://${host}`
        );
      } catch { /* Reject malformed or opaque origins. */ }
      if (!sameOrigin) return complete(handshakeError(403, 40301, 'Forbidden'));
    }
    const target: WsPeerRequest = {url: request.url, headers: request.headers};
    if (!extractRequestToken(target)) return complete(handshakeError(401, 40101, '请先登录'));
    try {
      if (!await authenticateRequest(target)) return complete(handshakeError(401, 40101, 'Token无效或已过期'));
    } catch {
      console.warn('[ws] authentication unavailable');
      return complete(handshakeError(401, 40101, 'Token无效或已过期'));
    }
    if (!sessionManager.hasCapacity()) return complete(handshakeError(503, 50301, '服务暂不可用，请稍后重试。'));
    return complete();
  },
  // 连接建立阶段：幂等防重入，复验会话并向 sessionManager 注册各类下行事件鉴权钩子，装配通话与 Redis 实时订阅。
  async open(peer) {
    const extended = peer as ExtendedPeer;
    if (extended.opening || extended.connectionClosed || extended.failed) return;
    extended.opening = true;
    let auth: WSSessionAuthPayload | null = null;
    try { auth = await authenticatePeer(peer); }
    catch { console.warn('[ws] authentication unavailable'); }
    if (extended.connectionClosed || extended.failed) return;
    if (!auth) {
      sendPeer(peer, 'error', {message: 'WebSocket 未认证'});
      peer.close();
      return;
    }
    const sessionId = generateSessionId();
    const initialAuth = auth;
    const wasOnline = sessionManager.isUserOnline(auth.userId);
    // 注册会话并注入运行期复验回调、清理回调以及下行事件（频道/私信/输入态/已读/通话）的实时权限验证器。
    const registered = sessionManager.addSession(sessionId, peer, initialAuth, async () => {
      const current = await authenticatePeer(peer);
      return !!current && current.userId === initialAuth.userId &&
        current.sessionId === initialAuth.sessionId && current.jti === initialAuth.jti;
    }, () => {
      extended.ready = false;
      extended.realtime?.close();
      extended.realtime = undefined;
    }, {
      authorize: async channel => {
        const connection = await getOracleConnection();
        try { return await v2CanAccessChatChannel(connection, initialAuth.userId, channel); }
        finally { await connection.close(); }
      },
      leave: channel => { extended.realtime?.leaveChat(channel); },
      projectChannel: async (channel, message, deleted) => {
        const { userId, sessionId, jti } = initialAuth;
        if (!sessionId || !jti) return false;
        const connection = await getOracleConnection();
        try { return await v2ProjectChannelMessageEvent(connection, { userId, sessionId, jti }, channel, message, deleted); }
        finally { await connection.close(); }
      },
      authorizeDirect: async (conversation, message, deleted) => {
        const connection = await getOracleConnection();
        try { return await v2CanDeliverDirectMessage(connection, initialAuth.userId, conversation, message, deleted); }
        finally { await connection.close(); }
      },
      authorizeDirectTyping: async (conversation, actor) => {
        const connection = await getOracleConnection();
        try { return await v2DirectTypingPeer(connection, initialAuth.userId, conversation) === actor; }
        finally { await connection.close(); }
      },
      authorizeDirectRead: async (conversation, reader, message) => {
        const connection = await getOracleConnection();
        try { return await v2CanDeliverDirectRead(connection, initialAuth.userId, conversation, reader, message); }
        finally { await connection.close(); }
      },
      authorizeCall: (type, data) => extended.call?.authorize(type, data) ?? Promise.resolve(false),
    });
    if (!registered) {
      sendPeer(peer, 'error', {message: '服务暂不可用'});
      peer.close();
      return;
    }
    extended.sessionId = sessionId;
    extended.sessionAuth = initialAuth;
    const active = () => !extended.connectionClosed && !extended.failed &&
      sessionManager.getSession(sessionId)?.peer === peer;
    // 初始化该连接专属的 WebRTC 1v1 通话信令状态机。
    extended.call = createWebRtcSocket({
      userId: initialAuth.userId, sessionId, isActive: active,
      findPeer: async conversation => {
        const connection = await getOracleConnection();
        try { return await v2DirectTypingPeer(connection, initialAuth.userId, conversation); }
        finally { await connection.close(); }
      },
      reply: frame => sendWsEventToSession(sessionId, frame),
      reject: call_id => sendSession(sessionId, 'error', {message:'通话信令不可用', ...(call_id ? {call_id} : {})}),
    });
    clearPresenceOfflineTimer(auth.userId);
    await sendSession(sessionId, 'system_notification', {
      message: 'WebSocket connected', session_id: sessionId, user_id: auth.userId
    });
    if (!active()) return;
    // 订阅用户私信/通知及后续加入的聊天频道的 Redis 跨实例广播，状态变更和频道就绪时通知前端。
    const realtime = createRealtimeSubscription({
      userId: auth.userId,
      serverId: WS_SERVER_ID,
      createTransport: createRedisRealtimeTransport,
      onState: state => {
        void sendSession(sessionId, 'system_notification', {
          code: 'realtime_status', user_id: initialAuth.userId, server_id: WS_SERVER_ID,
          local_presence: true, remote_events: state
        });
      },
      onMessage: raw => { void sendWsRawToSession(sessionId, raw); },
      onChatReady: channel => {
        const room = chatRoomId(channel);
        if (!sessionManager.getSession(sessionId)?.joinedRooms.has(room)) return;
        void sendSession(sessionId, 'system_notification', {code:'chat_channel_ready', channel_id:channel, room});
      }
    });
    extended.realtime = realtime;
    // 若在建连异步等待期间连接已被关闭，立即回收刚创建的 Redis 订阅句柄。
    if (!active()) { realtime.close(); extended.realtime = undefined; return; }
    extended.ready = true;
    // 若用户由离线转为首个在线连接，广播在线状态更新。
    if (!wasOnline) {
      try {
        const connection = await getCachedWsOracleConnection({authUserId: auth.userId, path: '/_ws/presence/online'});
        try { if (active()) await v2PublishUserPresence(connection, auth.userId); }
        finally { await connection.close(); }
      } catch { console.warn('[ws] presence unavailable'); }
    }
  },

  // 入站消息处理：强制 64KB 载荷上限与 16 条队列背压保护，通过 inboundTail 串行化按序执行每条客户端指令。
  async message(peer, message) {
    const extended = peer as ExtendedPeer;
    const sessionId = extended.sessionId;
    if (!sessionId || !extended.ready || extended.connectionClosed || extended.failed) return;
    let raw: string;
    try { raw = message.text(); }
    catch { disconnectWsSession(sessionId); return; }
    // 同时校验 UTF-16 字符数与 UTF-8 字节长度，超大帧直接断连防护内存滥用。
    if (raw.length > 65536 || new TextEncoder().encode(raw).byteLength > 65536) {
      disconnectWsSession(sessionId); return;
    }
    // 单个连接未完成处理的消息数达到 16 时触发背压断连，防止慢速异步调用堆积。
    const pending = extended.pendingInbound ?? 0;
    if (pending >= 16) { disconnectWsSession(sessionId); return; }
    extended.pendingInbound = pending + 1;
    const dispatch = (extended.inboundTail ?? Promise.resolve()).then(async () => {
      const session = sessionManager.getSession(sessionId);
      if (!session || session.peer !== peer || session.closing || !await revalidateWsSession(sessionId)) return;
      sessionManager.updateActivity(sessionId);
      const parsed = parseClientMessage(raw);
      if (!parsed) { await sendSession(sessionId, 'error', {message: '消息格式错误'}); return; }
      if (isCallClientEvent(parsed.type)) {
        await extended.call?.handle(parsed.type, parsed.data);
        return;
      }
      switch (parsed.type) {
        case 'chat_join_channel': await handleJoinChatChannel(sessionId, parsed.data); break;
        case 'chat_leave_channel': handleLeaveChatChannel(sessionId, parsed.data); break;
        case 'typing_start':
        case 'typing_stop': await handleTyping(sessionId, parsed.type, parsed.data); break;
        case 'ping': await sendSession(sessionId, 'pong', {timestamp: Date.now()}); break;
        default: await sendSession(sessionId, 'error', {message: '不支持的 WebSocket 消息类型', type: parsed.type});
      }
    }).catch(() => {
      disconnectWsSession(sessionId);
    }).finally(() => {
      extended.pendingInbound = (extended.pendingInbound ?? 1) - 1;
    });
    extended.inboundTail = dispatch;
    await dispatch;
  },

  // 连接关闭收尾：幂等释放会话注册、关闭 Redis 订阅与通话资源，刷新会话最后活跃时间并在无其余连接时调度离线广播。
  async close(peer) {
    const extended = peer as ExtendedPeer;
    if (extended.connectionClosed) return;
    extended.connectionClosed = true;
    extended.ready = false;
    const removed = extended.sessionId ? sessionManager.removeSession(extended.sessionId) : null;
    const auth = removed?.auth ?? extended.sessionAuth;
    extended.sessionAuth = undefined;
    extended.realtime?.close();
    extended.realtime = undefined;
    await extended.call?.close();
    extended.call = undefined;
    if (!auth?.userId || !auth.sessionId) return;
    try {
      const connection = await getCachedWsOracleConnection({authUserId: auth.userId, path: '/_ws/close'});
      try { await v2TouchAuthSession(connection, auth.sessionId); }
      finally { await connection.close(); }
    } catch { console.warn('[ws] close presence unavailable'); }
    if (!sessionManager.isUserOnline(auth.userId)) schedulePresenceOfflinePublish(auth.userId);
  },

  // 底层传输错误回调：标记失败并幂等断开关联会话或直接关闭裸连接。
  error(peer) {
    const extended = peer as ExtendedPeer;
    if (extended.failed) return;
    extended.failed = true;
    console.warn('[ws] connection unavailable');
    if (extended.sessionId) disconnectWsSession(extended.sessionId);
    else { try { peer.close(); } catch { /* Already closed. */ } }
  }
});
