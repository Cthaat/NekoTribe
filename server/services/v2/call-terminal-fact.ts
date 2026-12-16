/**
 * 通话终态事实（`CallTerminalFact`）的严格线协议解码与不变式校验（v2）。
 * 用于解析 Redis 终态哈希或合规擦除流程提供的原始 JSON 字节流：防止重复键、大整数精度丢失以及时间轴乱序，
 * 并将毫秒时间戳归一化为 Oracle 兼容的 6 位微秒 UTC 文本，供 `call-redis-wire.ts` 与 `call-history-persistence.ts` 消费。
 */
import { chatPositiveId } from './chat-discovery-read';
import { isCallId, isCallMode, isCallOutcome, type CallOutcome } from './call-history-values';

/** 终态 JSON 必须精确包含且仅包含的 9 个字段集合。 */
const fields = new Set(['call_id', 'conversation_id', 'caller_id', 'callee_id', 'mode', 'outcome',
  'invited_at', 'answered_at', 'ended_at']);

/** 经严格校验与格式归一化后的通话终态事实结构。 */
export interface CallTerminalFact {
  callId: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  mode: 'voice' | 'video';
  outcome: CallOutcome;
  invitedAt: string;
  answeredAt: string | null;
  endedAt: string;
  /** 结束时刻的原始毫秒时间戳，用于与 Redis pending 集合分值比对。 */
  endedMs: number;
}

/**
 * 校验线协议中的数字 ID 字符串为无前导零/空白的正十进制数字，并限制最大位数（默认 19 位匹配 Oracle NUMBER(19)）。
 */
export function exactCallWireId(value: unknown, maxDigits = 19): string | null {
  return typeof value === 'string' && value.length <= maxDigits && value.trim() === value &&
    /^[1-9][0-9]*$/.test(value) ? value : null;
}

/** 校验毫秒级事件时间戳处于合法正整数范围且不超过公元 9999-12-31T23:59:59.999Z。 */
function isEventMs(value: unknown): value is number {
  return chatPositiveId(value) && value <= 253402300799999;
}

/** 将毫秒时间戳转为带 6 位微秒后缀（补 `000`）的标准 UTC ISO 字符串，以匹配 Oracle `chatUtcFormat`。 */
function millisUtc(value: number): string {
  return new Date(value).toISOString().replace(/Z$/, '000Z');
}

/**
 * 严格解码并校验原始通话终态 JSON 字符串；任何格式、重复键、参与者或时间逻辑不合法时均返回 `null`。
 */
export function decodeCallTerminal(raw: string): CallTerminalFact | null {
  if (Buffer.byteLength(raw, 'utf8') > 2048) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { return null; }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
  const keys = Object.keys(decoded);
  // JSON.parse replaces duplicate keys. Require nine wire keys as well.
  // 同时核对原始文本键 token 数量与解析后键集合，阻断重复键覆盖绕过校验
  const keyTokens = raw.match(/"(?:\\[\s\S]|[^"\\])*"\s*:/g);
  if (keys.length !== fields.size || keyTokens?.length !== fields.size || keys.some(key => !fields.has(key))) {
    return null;
  }
  const row = decoded as Record<string, unknown>;
  const { call_id: callId, mode, outcome, invited_at: invited, answered_at: answered, ended_at: ended } = row;
  const conversationId = exactCallWireId(row.conversation_id);
  const callerId = exactCallWireId(row.caller_id, 10);
  const calleeId = exactCallWireId(row.callee_id, 10);
  // 校验身份合法、主被叫非同一人且发起时间不晚于结束时间
  if (!isCallId(callId) || conversationId === null || callerId === null || calleeId === null ||
      callerId === calleeId ||
      !isCallMode(mode) || !isCallOutcome(outcome) || !isEventMs(invited) || !isEventMs(ended) || invited > ended) {
    return null;
  }
  // 仅 completed/disconnected 表示曾接通（须有合法 answered_at 且处于 [invited, ended]）；其余未接通状态 answered_at 必须为 null
  const accepted = outcome === 'completed' || outcome === 'disconnected';
  if (accepted ? !isEventMs(answered) || answered < invited || answered > ended : answered !== null) return null;
  return { callId, conversationId, callerId, calleeId, mode, outcome,
    invitedAt: millisUtc(invited), answeredAt: isEventMs(answered) ? millisUtc(answered) : null,
    endedAt: millisUtc(ended), endedMs: ended };
}
