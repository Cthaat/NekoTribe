import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';

const maxDepth = 3;
const maxBytes = 4000;

// The unused ID may be omitted or zero, as in Go's ChatForwardEndpoint.
export interface ChatForwardEndpoint {
  readonly channelId?: number;
  readonly conversationId?: number;
}

export interface ChatForwardRequest {
  readonly senderId: number; // authenticated principal, never a body field
  readonly sourceMessageId: number;
  readonly source: ChatForwardEndpoint;
  readonly target: ChatForwardEndpoint;
}

export const ChatForwardSourceState = { visible: 1, deleted: 2, recalled: 3 } as const;

export interface ChatForwardSnapshot {
  request: ChatForwardRequest;
  state: number;
  sourceGroupId: number;
  targetGroupId: number;
  sourceMember: boolean;
  canRead: boolean;
  readRevoked: boolean;
  targetMember: boolean;
  canSend: boolean;
  senderBlocksPeer: boolean;
  peerBlocksSender: boolean;
  targetAudienceCanReadSource: boolean;
  depth: number;
  payload: Uint8Array | string;
}

// Load server-side facts in the eventual write transaction. Null means no row;
// storage failures must throw. This policy neither writes nor dispatches a send.
export type ChatForwardLookup = (
  request: ChatForwardRequest, signal?: AbortSignal
) => ChatForwardSnapshot | null | Promise<ChatForwardSnapshot | null>;

export type ChatForwardCopy =
  | { readonly copy_id: string; readonly source_message_id?: number; readonly source_deleted?: never }
  | { readonly source_deleted: true };

export interface ChatForwardDecision {
  readonly status: number;
  readonly code: number;
  readonly message: string;
  readonly data: ChatForwardCopy | null;
  readonly depth: number;
}

function decision(status: number, code: number, message: string, data: ChatForwardCopy | null = null, depth = 0): ChatForwardDecision {
  // Only code, message and data are public. Persist depth separately with the copy.
  const result = { status, code, message, data, depth };
  Object.defineProperties(result, { status: { enumerable: false }, depth: { enumerable: false } });
  return Object.freeze(result);
}

const disabled = decision(400, 40001, 'forward_from_message_id 暂不支持');
const invalid = decision(400, 40001, '转发参数错误');
const missing = decision(404, 40401, '聊天消息不存在');
const forbidden = decision(403, 40301, '无权向该会话发送消息');
const unavailable = decision(503, 50301, '服务暂不可用，请稍后重试。');

function validId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

function endpoint(value: ChatForwardEndpoint): ChatForwardEndpoint | null {
  if (!value) return null;
  const { channelId = 0, conversationId = 0 } = value;
  if (validId(channelId) && conversationId === 0) return Object.freeze({ channelId });
  if (validId(conversationId) && channelId === 0) return Object.freeze({ conversationId });
  return null;
}

function sameEndpoint(a: ChatForwardEndpoint, b: ChatForwardEndpoint): boolean {
  return a.channelId === b.channelId && a.conversationId === b.conversationId;
}

function matchesRequest(request: ChatForwardRequest, actual: ChatForwardRequest): boolean {
  const source = endpoint(actual.source);
  const target = endpoint(actual.target);
  return request.senderId === actual.senderId && request.sourceMessageId === actual.sourceMessageId &&
    !!source && !!target && sameEndpoint(request.source, source) && sameEndpoint(request.target, target);
}

function matchesGroup(location: ChatForwardEndpoint, groupId: number): boolean {
  return location.channelId ? validId(groupId) : groupId === 0;
}

function validPayload(payload: ChatForwardSnapshot['payload']): boolean {
  if (typeof payload === 'string') return payload.isWellFormed() && Buffer.byteLength(payload, 'utf8') <= maxBytes;
  return payload instanceof Uint8Array && payload.byteLength <= maxBytes && isUtf8(payload);
}

export async function evaluateChatForward(
  request: ChatForwardRequest, lookup?: ChatForwardLookup | null, signal?: AbortSignal
): Promise<ChatForwardDecision> {
  if (process.env.NEKO_CHAT_FORWARD_ENABLE !== '1') return disabled;
  if (!request || !validId(request.senderId) || !validId(request.sourceMessageId)) return invalid;
  const { senderId, sourceMessageId } = request;
  const source = endpoint(request.source);
  const target = endpoint(request.target);
  if (!source || !target) return invalid;
  if (!lookup || signal?.aborted) return unavailable;

  // Copy only the authenticated IDs before awaiting the lookup. Ignore caller-supplied
  // depth, audience, group IDs, text and attachment metadata.
  const expected = Object.freeze({ senderId, sourceMessageId, source, target });
  try {
    const snapshot = await lookup(expected, signal);
    if (snapshot === null) return missing;
    if (signal?.aborted || !matchesRequest(expected, snapshot.request)) return unavailable;
    if (snapshot.state !== ChatForwardSourceState.visible || snapshot.sourceMember !== true ||
        snapshot.canRead !== true || snapshot.readRevoked !== false || snapshot.senderBlocksPeer !== false ||
        snapshot.peerBlocksSender !== false) return missing;
    if (snapshot.targetMember !== true || snapshot.canSend !== true) return forbidden;

    const { sourceGroupId, targetGroupId, depth } = snapshot;
    const same = sameEndpoint(source, target);
    if (!matchesGroup(source, sourceGroupId) || !matchesGroup(target, targetGroupId) ||
        (same && sourceGroupId !== targetGroupId)) return unavailable;
    if (!Number.isInteger(depth) || depth < 0 || depth >= maxDepth || !validPayload(snapshot.payload)) return invalid;

    const internal = same || (source.channelId && target.channelId && sourceGroupId === targetGroupId &&
      snapshot.targetAudienceCanReadSource === true);
    const copy = Object.freeze({ copy_id: randomUUID(), ...(internal && { source_message_id: sourceMessageId }) });
    return decision(200, 200, 'ok', copy, depth + 1);
  } catch {
    return unavailable;
  }
}

// Recheck visibility at display time. A placeholder can never regain its reference.
export function chatForwardForDisplay(copy: ChatForwardCopy, state: number): ChatForwardCopy {
  if (copy.source_deleted || state !== ChatForwardSourceState.visible) return { source_deleted: true };
  const { copy_id, source_message_id } = copy;
  return validId(source_message_id) ? { copy_id, source_message_id } : { copy_id };
}
