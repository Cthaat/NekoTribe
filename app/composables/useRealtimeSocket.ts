/**
 * 全局 WebSocket 实时通道单例（app/composables/useRealtimeSocket.ts）
 * 职责：按 NuxtApp 实例维度维护唯一 WebSocket 连接，自动绑定当前登录账号、认证修订号与实时端点；
 * 负责 30s 心跳保活、3s 断线退避重连、严格校验系统状态帧与未读失效帧格式、发布连接恢复与归属变更版本号，
 * 并在事件广播时隔离单个订阅者异常。
 */
import { useNuxtApp } from '#app';
import { computed, readonly, ref, watch } from 'vue';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import { resolveApiBaseUrl, resolveRealtimeUrl } from '@/utils/apiBase';

/** 解码后分发给业务订阅者的实时消息帧结构 */
export interface RealtimeMessage {
  type: string;
  data?: Record<string, unknown>;
  timestamp?: number;
}

/** 服务端集群远端事件总线连接状态 */
type RemoteEvents = 'unknown' | 'connecting' | 'connected' | 'unavailable';
type RealtimeListener = (message: RealtimeMessage) => void;

declare global {
  interface Window {
    __NEKOTRIBE_DISABLE_REALTIME__?: boolean;
  }
}

/** 判断未知值是否为非数组普通键值对象 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 严格校验服务端 `system_notification`（`code === 'realtime_status'`）握手/状态帧：
 * 验证字段数量、非负安全整数时间戳、归属 `userId`、非空 `server_id` 与 `local_presence`，
 * 仅在完全符合协议契约时返回远端事件总线状态。
 */
function decodeRemoteEvents(frame: Record<string, unknown>, userId: number): RemoteEvents | null {
  const {type, data, timestamp} = frame;
  if (Object.keys(frame).length !== 3 || type !== 'system_notification' ||
      typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || timestamp < 0 ||
      !isRecord(data) || Object.keys(data).length !== 5 ||
      data.code !== 'realtime_status' || data.user_id !== userId ||
      typeof data.server_id !== 'string' || !data.server_id.trim() ||
      data.local_presence !== true) return null;
  const state = data.remote_events;
  return state === 'connecting' || state === 'connected' || state === 'unavailable' ? state : null;
}

/** 为单个 NuxtApp 实例构造完整的实时通道客户端与状态机 */
function createRealtimeClient(app: ReturnType<typeof useNuxtApp>) {
  const preferences = usePreferenceStore();
  const queue = authQueueFor(app);
  const remoteEvents = ref<RemoteEvents>('unknown');
  const serverReady = computed(() => remoteEvents.value !== 'unknown');
  // recoveryRevision 在断线/降级后重新恢复 connected 时递增；ownerRevision 在登录归属变化时递增；connectionRevision 在底层 socket 释放时递增
  const recoveryRevision = ref(0);
  const ownerRevision = ref(0);
  const connectionRevision = ref(0);
  const listeners = new Set<RealtimeListener>();
  let socket: WebSocket | null = null;
  let writeFrame: ((frame: string) => boolean) | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let stopWatching: (() => void) | undefined;
  let stopObserving: (() => void) | undefined;
  let owner: { revision: number; userId: number; endpoint: string; apiBase: string } | null = null;
  let needsRecovery = false;

  const userId = () => preferences.preferences.user.id;
  const apiBase = () => resolveApiBaseUrl(app.$config.public);
  const endpoint = () => resolveRealtimeUrl({config: app.$config.public});
  // 校验候选归属快照是否仍与当前认证队列版本、登录用户及运行时端点完全一致
  function isCurrent(candidate: NonNullable<typeof owner>): boolean {
    return owner === candidate && !queue.isIdentityChanging && queue.revision === candidate.revision &&
      userId() === candidate.userId && endpoint() === candidate.endpoint && apiBase() === candidate.apiBase;
  }

  // 清除重连与心跳定时器，解除旧 WebSocket 回调并关闭连接，同时推进 connectionRevision
  function releaseSocket(): void {
    clearTimeout(reconnect);
    clearInterval(heartbeat);
    reconnect = heartbeat = undefined;
    const previous = socket;
    socket = null;
    writeFrame = undefined;
    if (previous) {
      previous.onopen = previous.onmessage = previous.onclose = previous.onerror = null;
      previous.close();
      connectionRevision.value++;
    }
    remoteEvents.value = 'unknown';
  }

  // 作废当前连接归属、重置恢复标记并释放底层连接；若此前存在归属则推进 ownerRevision 通知订阅方清场
  function invalidateOwner(): void {
    const hadOwner = owner !== null;
    owner = null;
    needsRecovery = false;
    releaseSocket();
    if (hadOwner) ownerRevision.value++;
  }

  // 为已校验的连接归属建立 WebSocket，挂载 3s 重连退避、30s ping 心跳与严格入站帧分发逻辑
  function open(candidate: NonNullable<typeof owner>): void {
    if (!isCurrent(candidate) || socket) return;
    const retry = () => {
      if (!isCurrent(candidate) || reconnect !== undefined) return;
      const timer = setTimeout(() => {
        if (reconnect !== timer || !isCurrent(candidate)) return;
        reconnect = undefined;
        open(candidate);
      }, 3000);
      reconnect = timer;
    };
    let connection: WebSocket;
    try { connection = new WebSocket(candidate.endpoint); }
    catch { retry(); return; }
    socket = connection;
    const active = () => socket === connection && isCurrent(candidate);
    const onLost = () => {
      if (!active()) return;
      needsRecovery = true;
      releaseSocket();
      retry();
    };
    const write = (frame: string): boolean => {
      if (!active() || connection.readyState !== WebSocket.OPEN) return false;
      try {
        connection.send(frame);
        return true;
      } catch {
        onLost();
        return false;
      }
    };
    writeFrame = write;
    connection.onopen = () => {
      if (!active() || heartbeat !== undefined) return;
      const ping = () => write('{"type":"ping"}');
      heartbeat = setInterval(ping, 30000);
      ping();
    };
    connection.onclose = connection.onerror = onLost;
    connection.onmessage = event => {
      if (!active() || typeof event.data !== 'string') return;
      let frame: unknown;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (!isRecord(frame) || typeof frame.type !== 'string') return;
      const data = isRecord(frame.data) ? frame.data : undefined;
      // 未读汇总失效帧采用严格结构白名单校验，防止格式异常帧触发无效全量重拉
      if (frame.type === 'unread_summary_invalidated' &&
          (Object.keys(frame).length !== 3 || !data || Object.keys(data).length !== 1 ||
           typeof data.server_id !== 'string' || !data.server_id.trim() ||
           typeof frame.timestamp !== 'number' || !Number.isSafeInteger(frame.timestamp) || frame.timestamp < 0)) return;
      // 系统实时状态帧不对外广播，而是驱动 serverReady 与断线自愈版本号（recoveryRevision）
      if (data?.code === 'realtime_status') {
        const state = decodeRemoteEvents(frame, candidate.userId);
        if (!state) return;
        // 远端事件总线不可用或从已连接退回重连中时，标记需要恢复补偿拉取
        if (state === 'unavailable' || (state === 'connecting' && remoteEvents.value === 'connected')) {
          needsRecovery = true;
        }
        remoteEvents.value = state;
        // 恢复至 connected 且连接仍归属当前会话时递增 recoveryRevision，驱动各业务模块补拉增量
        if (state === 'connected' && needsRecovery && active()) {
          needsRecovery = false;
          recoveryRevision.value++;
        }
        return;
      }
      // 将常规业务帧安全广播给所有监听器；若分发期间会话已失效则立即中断
      const message = {type: frame.type, data, timestamp: typeof frame.timestamp === 'number' ? frame.timestamp : undefined};
      for (const listener of listeners) {
        if (!active()) return;
        try { listener(message); } catch { /* A consumer must not interrupt socket dispatch. */ }
      }
    };
  }

  // 根据最新登录状态、用户 ID 与配置地址对账连接归属：失效则拆旧建新，未登录或身份切换中则保持断开
  function synchronize(): void {
    if (owner && isCurrent(owner)) return;
    invalidateOwner();
    const id = userId();
    if (!preferences.isLoggedIn || !Number.isSafeInteger(id) || id <= 0 || queue.isIdentityChanging) return;
    owner = {revision: queue.revision, userId: id, endpoint: endpoint(), apiBase: apiBase()};
    open(owner);
    ownerRevision.value++;
  }

  // 幂等启动客户端监听：绑定认证队列变更、用户/配置同步 watch 并建立初始连接（测试环境可通过全局标记禁用）
  function connect(): void {
    if (!import.meta.client || window.__NEKOTRIBE_DISABLE_REALTIME__ || stopWatching) return;
    const unsubscribe = queue.subscribe(() => {
      if (owner && !isCurrent(owner)) invalidateOwner();
      // Store updates such as clearAuthState finish in the same turn.
      queueMicrotask(() => { if (stopObserving === unsubscribe) synchronize(); });
    });
    stopObserving = unsubscribe;
    stopWatching = watch([userId, endpoint, apiBase], synchronize, {flush: 'sync'});
    synchronize();
  }

  // 彻底停止所有监听并释放当前连接与归属状态
  function disconnect(): void {
    stopWatching?.();
    stopObserving?.();
    stopWatching = stopObserving = undefined;
    invalidateOwner();
  }

  // 注册实时消息监听并确保连接已启动，返回取消订阅函数
  function subscribe(listener: RealtimeListener): () => void {
    listeners.add(listener);
    connect();
    return () => { listeners.delete(listener); };
  }

  // 仅在收到服务端状态握手（serverReady）且底层 socket 可写时序列化并发送上行帧
  function send(payload: Record<string, unknown>): boolean {
    if (!serverReady.value || !writeFrame) return false;
    try {
      return writeFrame(JSON.stringify(payload));
    } catch {
      return false;
    }
  }

  return {
    connect, disconnect, subscribe, send, serverReady,
    remoteEvents: readonly(remoteEvents),
    recoveryRevision: readonly(recoveryRevision),
    connectionRevision: readonly(connectionRevision),
    ownerRevision: readonly(ownerRevision)
  };
}

// 使用 WeakMap 按 NuxtApp 实例隔离单例，避免跨请求或测试实例间状态串扰
const clients = new WeakMap<object, ReturnType<typeof createRealtimeClient>>();

/** 获取绑定到当前 NuxtApp 实例的全局实时 WebSocket 客户端 */
export function useRealtimeSocket() {
  const app = useNuxtApp();
  let client = clients.get(app);
  if (!client) {
    client = createRealtimeClient(app);
    clients.set(app, client);
  }
  return client;
}
