import { chatPositiveId } from './chat-discovery-read';
import { isCallId, isCallMode, isCallOutcome, type CallOutcome } from './call-history-values';

const fields = new Set(['call_id', 'conversation_id', 'caller_id', 'callee_id', 'mode', 'outcome',
  'invited_at', 'answered_at', 'ended_at']);

export interface CallTerminalFact {
  callId: string;
  conversationId: number;
  callerId: number;
  calleeId: number;
  mode: 'voice' | 'video';
  outcome: CallOutcome;
  invitedAt: string;
  answeredAt: string | null;
  endedAt: string;
  endedMs: number;
}

function redisId(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || value.trim() !== value) return null;
  const id = Number(value);
  return chatPositiveId(id) ? id : null;
}

function isEventMs(value: unknown): value is number {
  return chatPositiveId(value) && value <= 253402300799999;
}

function millisUtc(value: number): string {
  return new Date(value).toISOString().replace(/Z$/, '000Z');
}

export function decodeCallTerminal(raw: string): CallTerminalFact | null {
  if (Buffer.byteLength(raw, 'utf8') > 2048) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { return null; }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
  const keys = Object.keys(decoded);
  // JSON.parse replaces duplicate keys. Require nine wire keys as well.
  const keyTokens = raw.match(/"(?:\\[\s\S]|[^"\\])*"\s*:/g);
  if (keys.length !== fields.size || keyTokens?.length !== fields.size || keys.some(key => !fields.has(key))) {
    return null;
  }
  const row = decoded as Record<string, unknown>;
  const { call_id: callId, mode, outcome, invited_at: invited, answered_at: answered, ended_at: ended } = row;
  const conversationId = redisId(row.conversation_id);
  const callerId = redisId(row.caller_id);
  const calleeId = redisId(row.callee_id);
  if (!isCallId(callId) || conversationId === null || callerId === null || calleeId === null ||
      callerId === calleeId || callerId > 9_999_999_999 || calleeId > 9_999_999_999 ||
      !isCallMode(mode) || !isCallOutcome(outcome) || !isEventMs(invited) || !isEventMs(ended) || invited > ended) {
    return null;
  }
  const accepted = outcome === 'completed' || outcome === 'disconnected';
  if (accepted ? !isEventMs(answered) || answered < invited || answered > ended : answered !== null) return null;
  return { callId, conversationId, callerId, calleeId, mode, outcome,
    invitedAt: millisUtc(invited), answeredAt: isEventMs(answered) ? millisUtc(answered) : null,
    endedAt: millisUtc(ended), endedMs: ended };
}
