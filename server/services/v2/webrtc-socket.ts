// 本文件实现 WebRTC 1v1 音视频通话的 WebSocket 信令处理器、分布式状态迁移与下行鉴权中继。
// 支持两种状态后端：Redis 原子 Lua 状态脚本（默认）以及经 call-redis-wire.ts 协调的持久化通话状态机（durable calls）。
// 上游由 WebSocket 网关为每条客户端连接实例化，下游依赖 Redis Pub/Sub 与 wsSession 实现多实例实时信令转发。

import settings from '../../../specifications/requirements/webrtc-calls.json';
import stateScript from '../../../specifications/requirements/webrtc-call-state.json';
import { getRedisClient, publishMessage, REDIS_CHANNELS } from '~/server/utils/redis';
import { sendWsToUser, WS_SERVER_ID } from '~/server/utils/wsSession';
import {
  callActions, isMediaSignal, parseCallEvent, parseCallPayload,
  type CallClientEventType, type CallEvent, type CallEventData, type CallMode, type CallPayload, type CallServerEventType,
} from '~/server/utils/webrtc-signaling';

import { currentDurableCall, durableCallsRequested, runDurableTransition, type DurableCall } from './call-redis-wire';

// 通话状态机支持的动作集合：客户端显式信令动作 + 服务端触发的响铃超时与连接断开
type Action = typeof callActions[CallClientEventType] | 'expire' | 'disconnect';
// 存储在 Redis 或持久化层中的通话会话快照
interface StoredCall {
  call_id: string;
  conversation_id: string;
  caller_id: string;
  callee_id: string;
  mode: CallMode;
  caller_client_id: string;
  caller_connection: string;
  callee_client_id?: string;
  callee_connection?: string;
  stage?: string;
}
// 当前 WebSocket 连接持有（已发起或已接听）的活跃通话上下文，用于断连清理与响铃计时
interface OwnedCall { payload: CallPayload; peer: number }

const callKey = (id: string) => `${settings.redis_key_prefix}call:${id}`;
const userKey = (id: number) => `${settings.redis_key_prefix}user:${id}`;
// 拼接需求文件中定义的 Redis Lua 原子状态迁移脚本
const script = stateScript.lines.join('\n');

/** 安全解析 Redis 返回的通话 JSON 快照，空值返回 `null`。 */
function decodeStoredCall(raw: unknown): StoredCall | null {
  return typeof raw === 'string' && raw ? JSON.parse(raw) as StoredCall : null;
}

/**
 * 将通话快照与可选媒体载荷（SDP/ICE 候选）组装并通过 `parseCallEvent` 校验为标准服务端信令帧。
 */
function event(type: CallServerEventType, call: StoredCall, payload?: CallPayload): CallEvent | null {
  const data = parseCallEvent(type, {
    call_id:call.call_id,conversation_id:Number(call.conversation_id),caller_id:Number(call.caller_id),callee_id:Number(call.callee_id),
    mode:call.mode,caller_client_id:call.caller_client_id,...(call.callee_client_id ? {callee_client_id:call.callee_client_id} : {}),
    ...(payload?.sdp ? {sdp:payload.sdp} : {}),...(payload?.candidates ? {candidates:payload.candidates} : {}),server_id:WS_SERVER_ID,
  });
  return data && {type,data,timestamp:Date.now()};
}

/** 同时经本机 WS 会话与 Redis 用户频道向目标用户列表尽力投递通话信令帧。 */
async function relay(message: CallEvent, recipients: number[]) {
  await Promise.allSettled(recipients.map(user => {
    void sendWsToUser(user,message);
    return publishMessage(REDIS_CHANNELS.USER_MESSAGE + user,message);
  }));
}

/** 供后台持久化超时扫描任务调用：向主叫与被叫双方广播 `call_timeout` 超时事件。 */
export async function relayDurableCallTimeout(call: DurableCall) {
  const frame = event('call_timeout', call);
  if (frame) await relay(frame, [Number(call.caller_id), Number(call.callee_id)]);
}

/**
 * 为单条 WebSocket 连接创建隔离的 WebRTC 通话信令处理器：
 * - `handle`: 处理上行客户端信令，驱动状态机、维护本连接响铃定时器并中继事件；
 * - `authorize`: 在向当前连接下发通话事件前核验身份、会话状态与设备级连接绑定；
 * - `close`: 连接断开时终止响铃计时并自动触发 `disconnect` 取消/挂断。
 */
export function createWebRtcSocket(options: {
  userId: number;
  sessionId: string;
  findPeer: (conversation: number) => Promise<number | null>;
  isActive: () => boolean;
  reply: (frame: CallEvent) => Promise<void>;
  reject: (id?: string) => Promise<void>;
}) {
  const {userId,sessionId} = options;
  let owned: OwnedCall | null = null;
  let ringTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * 执行一次原子通话状态迁移：启用持久化模式时转发给 `runDurableTransition`，
   * 否则在 Redis 上以通话键及主/被叫用户占线键三键原子执行 Lua 脚本。
   */
  async function run(action: Action, payload: CallPayload, peer: number) {
    if (durableCallsRequested()) return runDurableTransition({
      action, callId: payload.call_id, conversationId: String(payload.conversation_id), actorId: String(userId),
      peerId: String(peer), clientId: payload.client_id, connectionId: sessionId, mode: payload.mode
    });
    const redis = getRedisClient();
    if (!redis) throw new Error('Call state unavailable');
    const result = await redis.eval(script, 3, callKey(payload.call_id), userKey(userId), userKey(peer),
      action, payload.call_id, payload.conversation_id, userId, peer, payload.client_id, sessionId,
      payload.mode ?? '', Date.now(), settings.ring_ms, settings.active_ms);
    if (!Array.isArray(result) || typeof result[0] !== 'string') throw new Error('Invalid call state result');
    return {status:result[0],call:decodeStoredCall(result[1])};
  }

  /** 仅当 `call` 仍匹配当前连接持有的通话 ID 时释放所有权并清除响铃定时器。 */
  function stopOwned(call: OwnedCall) {
    if (owned?.payload.call_id !== call.payload.call_id) return;
    clearTimeout(ringTimer);
    owned = null;
  }

  /**
   * 由响铃超时（`expire`）或连接断开（`disconnect`）触发的收尾流转：
   * 根据状态机返回结果广播 `call_timeout`、已接通时的 `call_hangup` 或未接通时的 `call_cancel`。
   */
  async function finish(call: OwnedCall, action: 'expire' | 'disconnect') {
    try {
      const state = await run(action, call.payload, call.peer);
      if (!state.call) return;
      const type = state.status === 'timeout' ? 'call_timeout' : state.call.callee_client_id ? 'call_hangup' : 'call_cancel';
      const frame = event(type, state.call);
      if (frame) await relay(frame,[userId,call.peer]);
      stopOwned(call);
    } catch { /* Durable deadlines remain indexed for the background worker. */ }
  }

  /** 处理客户端发来的通话信令：先做格式与私聊对端核验，再推进状态机并按事件类型定向转发。 */
  async function handle(type: CallClientEventType, value: unknown) {
    const payload = parseCallPayload(type,value);
    if (!payload) return options.reject();
    // 验证会话存在且当前用户属于该私聊会话，禁止呼叫自己或已失效连接
    const peer = await options.findPeer(payload.conversation_id).catch(() => null);
    if (!peer || peer === userId || !options.isActive()) return options.reject(payload.call_id);
    const current = {payload,peer};
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run(callActions[type],payload,peer);
    } catch {
      result = {status:'unavailable',call:null};
    }
    // 若在等待异步状态迁移期间连接已断开，且刚才成功建立了呼叫/接听状态，需立即补偿断连挂断防止僵尸通话
    if (!options.isActive()) {
      if (result.status === 'ok' && (type === 'call_invite' || type === 'call_accept')) await finish(current,'disconnect');
      return;
    }
    // 发起呼叫遇对方占线或状态服务不可用时，仅向主叫连接回传对应状态帧而非通用 reject
    if (type === 'call_invite' && payload.mode && (result.status === 'busy' || result.status === 'unavailable')) {
      const frame = event(result.status === 'busy' ? 'call_busy' : 'call_unavailable', {
        call_id:payload.call_id,conversation_id:String(payload.conversation_id),caller_id:String(userId),callee_id:String(peer),
        mode:payload.mode,caller_client_id:payload.client_id,caller_connection:sessionId,
      });
      if (frame) await options.reply(frame);
      return;
    }
    if (result.status !== 'ok' && result.status !== 'timeout' || !result.call) return options.reject(payload.call_id);
    const eventType = result.status === 'timeout' ? 'call_timeout' : type;
    // 呼叫或接听成功后由当前连接接管通话生命周期，主叫侧同时挂载响铃超时定时器（unref 防止阻塞优雅停机）
    if (result.status === 'ok' && (type === 'call_invite' || type === 'call_accept')) {
      clearTimeout(ringTimer);
      owned = current;
      if (type === 'call_invite') ringTimer = setTimeout(() => { void finish(current, 'expire'); }, settings.ring_ms);
      ringTimer?.unref();
    } else if (result.status === 'timeout' || ['call_reject','call_cancel','call_hangup'].includes(type)) {
      stopOwned(current);
    }
    const frame = event(eventType,result.call,eventType === type ? payload : undefined);
    // 媒体协商信令（SDP/ICE）仅转发给对端；通话控制信令需同步广播给双方（便于多端同步状态）
    if (frame) await relay(frame,isMediaSignal(eventType) ? [peer] : [userId,peer]);
  }

  /**
   * 下行信令发送前的连接级鉴权：
   * 校验用户与会话对端匹配；对于呼叫、接听及媒体信令，进一步核对当前权威通话状态、阶段、SDP 方向以及精确连接 ID，
   * 确保同一用户的其它多端设备不会误收不属于自己的媒体协商包。
   */
  async function authorize(type: CallServerEventType, data: CallEventData): Promise<boolean> {
    const caller = data.caller_id === userId;
    if (!caller && data.callee_id !== userId) return false;
    const peer = caller ? data.callee_id : data.caller_id;
    if (await options.findPeer(data.conversation_id) !== peer) return false;
    // 终态控制事件（如挂断、拒绝、取消、超时）只要身份与会话匹配即可同步给该用户全部设备
    if (!isMediaSignal(type) && type !== 'call_invite' && type !== 'call_accept') return true;
    const redis = getRedisClient();
    const call = durableCallsRequested()
      ? await currentDurableCall(data.call_id)
      : redis && decodeStoredCall(await redis.get(callKey(data.call_id)));
    // 严格核对权威通话快照中的会话、主被叫及客户端标识，拦截过期或篡改帧
    const exact = !!call && Number(call.conversation_id) === data.conversation_id && Number(call.caller_id) === data.caller_id &&
      Number(call.callee_id) === data.callee_id && call.caller_client_id === data.caller_client_id &&
      call.callee_client_id === data.callee_client_id;
    if (!exact || !call) return false;
    if (type === 'call_invite') return call.stage === 'ringing';
    if (call.stage === 'ringing' || !call.callee_client_id) return false;
    if (type === 'call_accept') return true;
    // 约束 SDP 方向（主叫不应收到 offer、被叫不应收到 answer），且媒体包仅投递给参与通话的那条精确连接
    if (type === 'call_sdp_offer' && caller || type === 'call_sdp_answer' && !caller) return false;
    return (caller ? call.caller_connection : call.callee_connection) === sessionId;
  }

  /** 连接关闭钩子：清理本地定时器并对当前连接持有的活跃通话触发断连收尾。 */
  async function close() {
    const current = owned;
    clearTimeout(ringTimer);
    owned = null;
    if (current) await finish(current,'disconnect');
  }

  return {handle,authorize,close};
}
