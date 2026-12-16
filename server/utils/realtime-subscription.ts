// WebSocket 连接专属的跨实例实时消息订阅管理与入站帧防火墙：
// 1. `allowRealtimeFrame` 校验来自消息代理（Redis Pub/Sub）的原始帧大小、协议结构、频道隔离及来源去重；
// 2. `createRealtimeSubscription` 为单条 WS 连接维护唯一活跃传输尝试、聊天频道上限（64）、
//    订阅确认前早到消息缓冲（上限 16）以及断连后的 1 秒自动重连与增量订阅对账。
import { parseChatRealtimeDetail } from './chat-realtime-details';
import { isCallServerEvent, parseCallEvent } from './webrtc-signaling';

/** 远端实时订阅链路对外报告的连接状态。 */
export type RemoteRealtimeState = 'connecting' | 'connected' | 'unavailable';

/** 底层实时发布/订阅传输抽象接口（默认由 `realtime-redis.ts` 提供 ioredis 实现）。 */
export interface RealtimeTransport {
  connect(onMessage: (channel: string, raw: string) => void, onLost: () => void): Promise<void>;
  subscribe(channels: string[]): Promise<void>;
  unsubscribe(channels: string[]): Promise<void>;
  close(): void;
}
/** 暴露给单个 WebSocket 会话的订阅控制句柄。 */
export interface RealtimeSubscription {
  close(): void;
  joinChat(channelId: number): boolean;
  leaveChat(channelId: number): void;
}
/** 创建单连接实时订阅状态机的配置项与回调集合。 */
export interface RealtimeSubscriptionOptions {
  userId: number;
  serverId: string;
  createTransport: () => RealtimeTransport;
  onState: (state: RemoteRealtimeState) => void;
  onMessage: (raw: string) => void;
  onChatReady?: (channelId: number) => void;
}

// 允许通过用户私人频道（ws:user:{userId}）透传的通知类事件白名单
const notifications = new Set([
  'notification_created', 'notification_read_status_updated',
  'notifications_read_status_updated', 'notification_deleted', 'notification_restored'
]);
// 允许通过群聊频道（ws:chat:channel:{channelId}）透传的聊天事件白名单
const chatEvents = new Set([
  'chat_message', 'chat_message_updated', 'chat_message_deleted',
  'chat_reaction_updated', 'chat_channel_updated'
]);
const chatPrefix = 'ws:chat:channel:';
/** 单个 WebSocket 连接最多可同时订阅的聊天频道数量上限。 */
export const MAX_REALTIME_CHAT_CHANNELS = 64;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Validate broker input without rewriting valid private notification JSON. */
/**
 * 校验来自消息代理的原始 JSON 帧是否合法且归属于目标频道与用户：
 * - 拒绝超过 256KB、非合法 JSON 或基础信封字段缺失的帧；
 * - 禁止外部代理伪造本地控制事件（`realtime_status` / `chat_channel_ready`）；
 * - 对未读失效、通话信令、打字/已读状态、在线状态、通知/私信及群聊频道分别执行频道隔离与同节点回声过滤。
 */
export function allowRealtimeFrame(
  channel: string, raw: string, userId: number, serverId: string
): boolean {
  // 限制单帧 UTF-8 字节大小 <= 256KB，防止畸形大包耗尽解析内存
  if (typeof raw !== 'string' || new TextEncoder().encode(raw).byteLength > 262144) return false;
  let event: unknown;
  try { event = JSON.parse(raw) as unknown; } catch { return false; }
  if (!isRecord(event) || typeof event.type !== 'string' || !isRecord(event.data) ||
      !Number.isSafeInteger(event.timestamp) || (event.timestamp as number) < 0) return false;
  // 拦截由服务端本地生成的连接状态/频道就绪系统通知，防止外部代理注入伪造状态
  if (event.type === 'system_notification' &&
      (event.data.code === 'realtime_status' || event.data.code === 'chat_channel_ready')) return false;
  // 未读摘要失效事件：仅限用户个人频道，且跳过当前实例自己广播的回声（server_id !== serverId）
  if (event.type === 'unread_summary_invalidated') {
    return process.env.NEKO_UNREAD_DRAFT_COMPILED !== '0' && channel === 'ws:user:' + userId &&
      Object.keys(event).length === 3 && Object.keys(event.data).length === 1 &&
      typeof event.data.server_id === 'string' && event.data.server_id.trim().length > 0 &&
      event.data.server_id !== serverId;
  }
  // WebRTC 通话事件：必须投递至参与方个人频道，且排除仅由发起端直返的 call_busy / call_unavailable
  if (isCallServerEvent(event.type)) {
    const call = parseCallEvent(event.type,event.data);
    return !!call && Object.keys(event).length === 3 && channel === 'ws:user:' + userId &&
      (call.caller_id === userId || call.callee_id === userId) &&
      event.type !== 'call_busy' && event.type !== 'call_unavailable';
  }
  // 聊天打字/私信已读细粒度事件：群聊打字走频道主题，私信打字与已读回执走用户个人频道
  const detail = parseChatRealtimeDetail(event.type, event.data);
  if (detail !== undefined) {
    if (!detail || Object.keys(event).length !== 3) return false;
    if ('typing' in detail && 'channel_id' in detail.typing) return channel === chatPrefix + detail.typing.channel_id;
    return channel === 'ws:user:' + userId;
  }
  // 在线状态变更：严格校对字段集合与隐身态语义（hidden 时 last_seen_at 必须为 null），并过滤本节点回声
  if (channel === 'ws:presence') {
    const data = event.data;
    return event.type === 'presence_update' && Object.keys(event).length === 3 &&
      Object.keys(data).length === 4 && positiveId(data.user_id) &&
      typeof data.server_id === 'string' && data.server_id.length > 0 && data.server_id !== serverId &&
      ((data.online_status === 'hidden' && data.last_seen_at === null) ||
       ((data.online_status === 'online' || data.online_status === 'offline') &&
        (data.last_seen_at === null || typeof data.last_seen_at === 'string')));
  }
  // 用户个人频道：承接站内通知事件及私信增改删事件（校验会话 ID 与消息 ID 一致性）
  if (channel === 'ws:user:' + userId) {
    if (notifications.has(event.type)) return true;
    if (event.type === 'direct_message_deleted' || event.type === 'direct_message_updated') {
      return positiveId(event.data.conversation_id) && positiveId(event.data.message_id) &&
        (event.data.server_id === undefined || typeof event.data.server_id === 'string' && event.data.server_id.length > 0) &&
        Object.keys(event.data).every(key => ['conversation_id', 'message_id', 'server_id'].includes(key));
    }
    const message = event.data.direct_message;
    return event.type === 'direct_message' && positiveId(event.data.conversation_id) &&
      isRecord(message) && message.conversation_id === event.data.conversation_id &&
      positiveId(message.message_id);
  }
  if (channel === 'ws:broadcast') return event.type === 'broadcast';
  if (channel === 'ws:system') return event.type === 'system_notification';
  // 群聊频道：要求频道号为规范正整数，载荷 channel_id 与可选 room 字段均与频道名严格一致
  if (channel.startsWith(chatPrefix)) {
    const channelId = Number(channel.slice(chatPrefix.length));
    return positiveId(channelId) && channel === chatPrefix + channelId &&
      chatEvents.has(event.type) &&
      event.data.channel_id === channelId &&
      (event.room == null || event.room === 'chat:channel:' + channelId);
  }
  return false;
}

/**
 * 为底层传输操作施加 1.5 秒硬超时并与 `AbortSignal` 联动，确保任意挂起调用可被及时取消。
 */
function bounded<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: boolean, value?: T) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (error) reject(new Error('Realtime subscription unavailable'));
      else resolve(value as T);
    };
    const cancel = () => finish(true);
    if (signal.aborted) { finish(true); return; }
    signal.addEventListener('abort', cancel, {once: true});
    timer = setTimeout(cancel, 1500);
    timer.unref?.();
    void Promise.resolve().then(() => {
      if (signal.aborted) throw new Error('Realtime subscription unavailable');
      return operation();
    }).then(
      value => finish(false, value), () => finish(true)
    );
  });
}

/** 单次底层连接尝试的内部状态：记录已确认订阅频道与确认前到达的早到消息队列。 */
interface Attempt {
  transport: RealtimeTransport;
  abort: AbortController;
  connected: boolean;
  syncing: boolean;
  acknowledged: Set<string>;
  early: Array<{channel: string; raw: string}>;
}

/** Connection-owned state: one attempt, bounded channel set and one retry timer. */
/**
 * 为单个 WebSocket 连接创建实时订阅状态机：
 * - 默认订阅 4 个基础频道（个人、在线状态、全局广播、系统通知），按需动态增删群聊频道；
 * - 任意时刻最多存在一个活跃传输尝试和一个重试定时器；
 * - 回调抛错会立即关闭整个订阅实例，防止异常会话持续占用后台连接。
 */
export function createRealtimeSubscription(options: RealtimeSubscriptionOptions): RealtimeSubscription {
  if (!positiveId(options.userId) || typeof options.serverId !== 'string' || !options.serverId) {
    throw new Error('Invalid realtime subscription');
  }
  // 4 个默认必订基础频道（后续加入聊天频道时上限为 4 + MAX_REALTIME_CHAT_CHANNELS）
  const wanted = new Set(['ws:user:' + options.userId, 'ws:presence', 'ws:broadcast', 'ws:system']);
  let current: Attempt | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let last: RemoteRealtimeState | undefined;
  // 校验尝试实例仍为当前活跃连接且未被中止，用于过滤过期异步回调
  const active = (attempt: Attempt) => !stopped && current === attempt && !attempt.abort.signal.aborted;

  /** 中止并释放单次传输尝试关联的所有资源与缓冲消息。 */
  function dispose(attempt: Attempt): void {
    attempt.abort.abort();
    attempt.early.length = 0;
    try { attempt.transport.close(); } catch { /* Already closed. */ }
  }
  /** 永久关闭订阅状态机，清理重连定时器、目标频道与当前连接。 */
  function close(): void {
    if (stopped) return;
    stopped = true;
    if (retry) clearTimeout(retry);
    retry = undefined;
    const previous = current;
    current = undefined;
    wanted.clear();
    if (previous) dispose(previous);
  }
  /** 去重后向外上报状态变化；若宿主回调异常则主动关停订阅防泄漏。 */
  function state(value: RemoteRealtimeState): void {
    if (stopped || value === last) return;
    last = value;
    try { options.onState(value); } catch { close(); }
  }
  /** 调度 1 秒后的单次重建定时器（不阻止 Node 进程退出）。 */
  function scheduleRetry(): void {
    if (stopped || retry) return;
    retry = setTimeout(() => { retry = undefined; begin(); }, 1000);
    retry.unref?.();
  }
  /** 当前传输尝试失败时销毁旧连接、切换至 `unavailable` 并安排重连。 */
  function failed(attempt: Attempt): void {
    if (!active(attempt)) return;
    current = undefined;
    dispose(attempt);
    state('unavailable');
    scheduleRetry();
  }
  /** 将合法帧交付给上层 WS 会话；回调抛错时立即关闭订阅。 */
  function deliver(attempt: Attempt, raw: string): void {
    if (!active(attempt)) return;
    try { options.onMessage(raw); } catch { close(); }
  }
  /**
   * 处理传输层收到的消息：先做频道白名单与帧合法性过滤；
   * 若频道已确认订阅则立即投递，否则暂存到 `early` 缓冲（超过 16 条视为异常并触发重建）。
   */
  function received(attempt: Attempt, channel: string, raw: string): void {
    if (!active(attempt) || !wanted.has(channel) ||
        !allowRealtimeFrame(channel, raw, options.userId, options.serverId)) return;
    if (attempt.acknowledged.has(channel)) { deliver(attempt, raw); return; }
    if (attempt.early.length >= 16) { failed(attempt); return; }
    attempt.early.push({channel, raw});
  }
  /**
   * 增量对账 `wanted` 与 `acknowledged` 订阅集合：
   * 先退订已离开的频道，再订阅新加入的频道并触发 `onChatReady`，全部对齐后切至 `connected` 并回放早到帧。
   */
  async function synchronize(attempt: Attempt): Promise<void> {
    if (!active(attempt) || !attempt.connected || attempt.syncing) return;
    attempt.syncing = true;
    try {
      while (active(attempt)) {
        // 先执行退订，避免在频道上限边界切换频道时短暂超出预期订阅数
        const removed = [...attempt.acknowledged].filter(channel => !wanted.has(channel));
        if (removed.length) {
          state('connecting');
          await bounded(() => attempt.transport.unsubscribe(removed), attempt.abort.signal);
          if (!active(attempt)) return;
          removed.forEach(channel => attempt.acknowledged.delete(channel));
          continue;
        }
        const added = [...wanted].filter(channel => !attempt.acknowledged.has(channel));
        if (added.length) {
          state('connecting');
          await bounded(() => attempt.transport.subscribe(added), attempt.abort.signal);
          if (!active(attempt)) return;
          for (const channel of added) {
            attempt.acknowledged.add(channel);
            if (channel.startsWith(chatPrefix) && wanted.has(channel)) {
              options.onChatReady?.(Number(channel.slice(chatPrefix.length)));
            }
          }
          continue;
        }
        // 目标集合与已确认集合完全一致后标记 connected，并按序冲刷订阅确认前到达的早到消息
        state('connected');
        const early = attempt.early.splice(0);
        for (const item of early) {
          if (wanted.has(item.channel) && attempt.acknowledged.has(item.channel)) deliver(attempt, item.raw);
        }
        return;
      }
    } catch { failed(attempt); }
    finally {
      attempt.syncing = false;
      // 若同步尾声期间有新的 joinChat/leaveChat 变更，通过微任务继续补做一次对账
      if (active(attempt) && (
        [...wanted].some(channel => !attempt.acknowledged.has(channel)) ||
        [...attempt.acknowledged].some(channel => !wanted.has(channel))
      )) queueMicrotask(() => { void synchronize(attempt); });
    }
  }
  /** 启动一次新的底层连接尝试并在建连完成后进入频道同步流程。 */
  function begin(): void {
    if (stopped || current) return;
    let transport: RealtimeTransport;
    try { transport = options.createTransport(); }
    catch { state('unavailable'); scheduleRetry(); return; }
    const attempt: Attempt = {
      transport, abort: new AbortController(), connected: false, syncing: false,
      acknowledged: new Set(), early: []
    };
    current = attempt;
    void bounded(() => transport.connect(
      (channel, raw) => received(attempt, channel, raw),
      () => failed(attempt)
    ), attempt.abort.signal).then(async () => {
      if (!active(attempt)) return;
      attempt.connected = true;
      await synchronize(attempt);
    }).catch(() => failed(attempt));
  }
  // 初始置为 connecting 并延迟到微任务启动建连，确保调用方先拿到控制句柄再收到回调
  state('connecting');
  queueMicrotask(begin);
  return {
    close,
    joinChat(channelId) {
      if (stopped || !positiveId(channelId)) return false;
      const channel = chatPrefix + channelId;
      if (wanted.has(channel)) return true;
      // 限制总订阅数不超过 4 个基础频道 + MAX_REALTIME_CHAT_CHANNELS 个聊天频道
      if (wanted.size >= 4 + MAX_REALTIME_CHAT_CHANNELS) return false;
      wanted.add(channel);
      if (current) void synchronize(current);
      return true;
    },
    leaveChat(channelId) {
      if (stopped || !positiveId(channelId)) return;
      wanted.delete(chatPrefix + channelId);
      if (current) void synchronize(current);
    }
  };
}
