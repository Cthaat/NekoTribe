// WebRTC 1v1 音视频通话信令协议契约与严格解析器：
// 基于 `specifications/requirements/webrtc-calls.json` 施加 SDP/ICE 字节数与候选条数上限，
// 为 WebSocket 上行客户端载荷与跨节点/下行服务端事件提供零多余字段白名单校验。
import settings from '../../specifications/requirements/webrtc-calls.json';

/** 通话媒体模式：纯语音或音视频。 */
export type CallMode = 'voice' | 'video';
/** 单条 ICE 网络候选信息。 */
export interface CallCandidate {
  candidate: string;
  sdp_mid?: string;
  sdp_mline_index?: number;
}
/** 客户端通过 WebSocket 发送的通话信令载荷（尚未补充服务端确认的 caller/callee 身份）。 */
export interface CallPayload {
  call_id: string;
  conversation_id: number;
  client_id: string;
  mode?: CallMode;
  sdp?: string;
  candidates?: CallCandidate[];
}
/** 服务端广播/转发的完整通话事件数据（包含双方用户 ID、终端 client_id 及可选来源节点 ID）。 */
export interface CallEventData {
  call_id: string;
  conversation_id: number;
  caller_id: number;
  callee_id: number;
  mode: CallMode;
  caller_client_id: string;
  callee_client_id?: string;
  sdp?: string;
  candidates?: CallCandidate[];
  server_id?: string;
}

/** 客户端可发起的通话信令事件类型与后端状态机动作名的映射表。 */
export const callActions = {
  call_invite: 'invite', call_accept: 'accept', call_reject: 'reject', call_cancel: 'cancel',
  call_sdp_offer: 'offer', call_sdp_answer: 'answer', call_ice: 'ice', call_hangup: 'hangup',
} as const;
/** 客户端上行通话事件类型集合。 */
export type CallClientEventType = keyof typeof callActions;
/** 服务端下行通话事件类型集合（在客户端动作外追加超时、忙线、不可达三类服务端终止态）。 */
export type CallServerEventType = CallClientEventType | 'call_timeout' | 'call_busy' | 'call_unavailable';
/** 完整通话 WebSocket 事件信封。 */
export type CallEvent = { type: CallServerEventType; data: CallEventData; timestamp: number };

/** 判断事件类型是否属于合法客户端通话信令（使用 `Object.hasOwn` 防止原型链键名误判）。 */
export const isCallClientEvent = (type: string): type is CallClientEventType => Object.hasOwn(callActions, type);
/** 判断事件类型是否属于合法服务端通话事件。 */
export const isCallServerEvent = (type: string): type is CallServerEventType =>
  isCallClientEvent(type) || type === 'call_timeout' || type === 'call_busy' || type === 'call_unavailable';
/** 判断事件是否为需要绑定已应答终端（callee_client_id）的媒体协商信令（SDP / ICE）。 */
export const isMediaSignal = (type: CallServerEventType) => type === 'call_sdp_offer' || type === 'call_sdp_answer' || type === 'call_ice';

// 基础字段格式守卫：小写标准 UUID、正安全整数、通话模式、普通对象及 UTF-8 字节上限字符串
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const id = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const mode = (value: unknown): value is CallMode => value === 'voice' || value === 'video';
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const byteString = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit;

/** 校验单条 ICE 候选仅含白名单字段且满足字节长度与 mline 索引范围约束。 */
function candidate(value: unknown): value is CallCandidate {
  return record(value) && Object.keys(value).every(key => ['candidate','sdp_mid','sdp_mline_index'].includes(key)) &&
    byteString(value.candidate, settings.max_ice_candidate_bytes) &&
    (value.sdp_mid === undefined || typeof value.sdp_mid === 'string' && value.sdp_mid.length <= 128) &&
    (value.sdp_mline_index === undefined || typeof value.sdp_mline_index === 'number' && Number.isInteger(value.sdp_mline_index) &&
      value.sdp_mline_index >= 0 && value.sdp_mline_index <= 65_535);
}

/** 按信令类型提取并校验 SDP 或 ICE 候选数组；不合法返回 `null`，非媒体信令返回空对象。 */
function signalFields(type: CallServerEventType, value: Record<string, unknown>): {sdp?: string; candidates?: CallCandidate[]} | null {
  if (type === 'call_sdp_offer' || type === 'call_sdp_answer') {
    return byteString(value.sdp, settings.max_sdp_bytes) ? {sdp:value.sdp} : null;
  }
  if (type === 'call_ice') {
    const list = value.candidates;
    return Array.isArray(list) && list.length > 0 && list.length <= settings.max_ice_candidates && list.every(candidate)
      ? {candidates:list} : null;
  }
  return {};
}

/**
 * 严格解析客户端上行通话信令载荷：
 * 校验 `call_id`/`conversation_id`/`client_id` 与对应媒体字段，并通过键数比对拒绝任何未声明字段；
 * 仅 `call_invite` 必须且允许携带 `mode`。
 */
export function parseCallPayload(type: CallClientEventType, data: unknown): CallPayload | null {
  if (!record(data) || !uuid(data.call_id) || !id(data.conversation_id) || !uuid(data.client_id)) return null;
  const signal = signalFields(type, data);
  if (!signal) return null;
  const base = {call_id:data.call_id,conversation_id:data.conversation_id,client_id:data.client_id,...signal};
  if (type === 'call_invite') {
    return mode(data.mode) && Object.keys(data).length === 4 ? {...base,mode:data.mode} : null;
  }
  return Object.keys(data).length === Object.keys(base).length ? base : null;
}

/**
 * 严格解析服务端/跨节点通话事件载荷：
 * 禁止自呼（`caller_id === callee_id`），要求应答/挂断/媒体协商事件必含 `callee_client_id`，
 * 并通过精确键数校验防止消息代理中夹带未知字段透传给客户端。
 */
export function parseCallEvent(type: CallServerEventType, data: unknown): CallEventData | null {
  if (!record(data) || !uuid(data.call_id) || !id(data.conversation_id) || !id(data.caller_id) || !id(data.callee_id) ||
      data.caller_id === data.callee_id || !mode(data.mode) || !uuid(data.caller_client_id) ||
      data.callee_client_id !== undefined && !uuid(data.callee_client_id) ||
      data.server_id !== undefined && !byteString(data.server_id, 256)) return null;
  // 接听、挂断与 SDP/ICE 交换都依赖已确定的被叫终端 ID 进行定向路由
  if ((isMediaSignal(type) || type === 'call_accept' || type === 'call_hangup') && !data.callee_client_id) return null;
  const signal = signalFields(type, data);
  if (!signal) return null;
  const parsed = {
    call_id:data.call_id,conversation_id:data.conversation_id,caller_id:data.caller_id,callee_id:data.callee_id,mode:data.mode,
    caller_client_id:data.caller_client_id,...(data.callee_client_id ? {callee_client_id:data.callee_client_id} : {}),
    ...(data.server_id ? {server_id:data.server_id} : {}),...signal,
  };
  return Object.keys(data).length === Object.keys(parsed).length ? parsed : null;
}
