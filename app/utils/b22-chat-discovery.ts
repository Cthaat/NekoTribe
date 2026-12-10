export const B22_MAX_SAFE_ID = 9007199254740991;
export const B22_SEARCH_QUERY_MAX_BYTES = 400;
export const B22_DEFAULT_LIMIT = 20;
export const B22_MAX_LIMIT = 50;

export const B22_MICROSECOND_UTC_RE =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/;
export const B22_LOWERCASE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const B22_SEARCH_SCOPES = ['all', 'channel', 'direct'] as const;
export type B22ChatSearchScope = (typeof B22_SEARCH_SCOPES)[number];

export const B22_SEARCH_KINDS = ['channel', 'direct'] as const;
export type B22ChatSearchKind = (typeof B22_SEARCH_KINDS)[number];

export const B22_CALL_DIRECTIONS = ['incoming', 'outgoing'] as const;
export type B22OwnCallDirection = (typeof B22_CALL_DIRECTIONS)[number];

export const B22_CALL_MODES = ['voice', 'video'] as const;
export type B22OwnCallMode = (typeof B22_CALL_MODES)[number];

export const B22_CALL_OUTCOMES = [
  'completed',
  'declined',
  'canceled',
  'missed',
  'disconnected'
] as const;
export type B22OwnCallOutcome = (typeof B22_CALL_OUTCOMES)[number];

export interface B22ChatGlobalSearchCursor {
  before_at: string;
  before_kind: B22ChatSearchKind;
  before_id: number;
}

export interface B22ChatGlobalSearchQuery {
  q: string;
  scope?: B22ChatSearchScope;
  sender_id?: number;
  start_at?: string;
  end_at?: string;
  limit?: number;
  before_at?: string;
  before_kind?: B22ChatSearchKind;
  before_id?: number;
}

export interface B22ChatGlobalSearchHit {
  kind: B22ChatSearchKind;
  message_id: number;
  conversation_id: number | null;
  channel_id: number | null;
  sender_id: number;
  content: string | null;
  created_at: string;
}

export interface B22ChatGlobalSearchMeta {
  has_next: boolean;
  next_before: B22ChatGlobalSearchCursor | null;
}

export interface B22ChatGlobalSearchResult {
  items: B22ChatGlobalSearchHit[];
  meta: B22ChatGlobalSearchMeta;
}

export interface B22ChatThreadCursor {
  before_at: string;
  before_id: number;
}

export interface B22ChatThreadQuery {
  limit?: number;
  before_at?: string;
  before_id?: number;
}

export interface B22ChatMessageAuthorLike {
  user_id: number;
  username: string;
  display_name?: string;
  avatar_url?: string | null;
}

export interface B22ChatMessageLike {
  message_id: number;
  channel_id: number;
  group_id: number;
  message_type: 'text' | 'image' | 'file' | 'system';
  content: string;
  author: B22ChatMessageAuthorLike;
  reply_to?: {
    message_id: number;
    author_name: string;
    content: string;
  } | null;
  thread_root_id?: number | null;
  thread_reply_count?: number;
  media?: Array<Record<string, unknown>>;
  reactions?: Array<Record<string, unknown>>;
  is_pinned?: boolean;
  is_deleted?: boolean;
  can_delete?: boolean;
  can_pin?: boolean;
  created_at: string;
  updated_at?: string;
  edited_at?: string | null;
  deleted_at?: string | null;
}

export interface B22ChatThreadResult<TMessage = B22ChatMessageLike> {
  root: TMessage;
  replies: TMessage[];
  meta: {
    has_next: boolean;
    next_before: B22ChatThreadCursor | null;
  };
}

export interface B22OwnCallHistoryCursor {
  before_at: string;
  before_call_id: string;
}

export interface B22OwnCallHistoryQuery {
  limit?: number;
  before_at?: string;
  before_call_id?: string;
}

export interface B22OwnCallHistoryEntry {
  call_id: string;
  conversation_id: number;
  peer_id: number;
  direction: B22OwnCallDirection;
  mode: B22OwnCallMode;
  outcome: B22OwnCallOutcome;
  invited_at: string;
  answered_at: string | null;
  ended_at: string;
}

export interface B22OwnCallHistoryResult {
  items: B22OwnCallHistoryEntry[];
  meta: {
    has_next: boolean;
    next_before: B22OwnCallHistoryCursor | null;
  };
}

export type B22ErrorKind = 'unavailable' | 'forbidden' | 'validation' | 'error';

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

export function isB22ChatDiscoveryEnabled(
  publicConfig?: Record<string, unknown> | null
): boolean {
  return publicConfig?.b22ChatDiscoveryEnabled === true;
}

export function isPositiveSafeId(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= B22_MAX_SAFE_ID
  );
}

function assertLimit(limit: unknown): number | undefined {
  if (limit === undefined || limit === null) return undefined;
  if (
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > B22_MAX_LIMIT
  ) {
    throw new Error('B22_INVALID_LIMIT');
  }
  return limit;
}

function assertMicrosecondUtc(value: unknown, code: string): string {
  if (typeof value !== 'string' || !B22_MICROSECOND_UTC_RE.test(value)) {
    throw new Error(code);
  }
  return value;
}

function assertRfc3339(value: unknown, code: string): string {
  if (typeof value !== 'string' || !value.trim() || Number.isNaN(Date.parse(value))) {
    throw new Error(code);
  }
  return value.trim();
}

export function validateB22GlobalSearchQuery(
  query: B22ChatGlobalSearchQuery
): Record<string, string | number> {
  const trimmedQ = typeof query.q === 'string' ? query.q.trim() : '';
  const bytes = utf8ByteLength(trimmedQ);
  if (!trimmedQ || bytes < 1 || bytes > B22_SEARCH_QUERY_MAX_BYTES) {
    throw new Error('B22_INVALID_SEARCH_QUERY');
  }

  const out: Record<string, string | number> = { q: trimmedQ };

  if (query.scope !== undefined) {
    if (!B22_SEARCH_SCOPES.includes(query.scope)) {
      throw new Error('B22_INVALID_SEARCH_SCOPE');
    }
    out.scope = query.scope;
  }

  if (query.sender_id !== undefined) {
    if (!isPositiveSafeId(query.sender_id)) {
      throw new Error('B22_INVALID_SENDER_ID');
    }
    out.sender_id = query.sender_id;
  }

  let startMs: number | undefined;
  if (query.start_at !== undefined && query.start_at !== '') {
    out.start_at = assertRfc3339(query.start_at, 'B22_INVALID_DATE_RANGE');
    startMs = Date.parse(String(out.start_at));
  }
  if (query.end_at !== undefined && query.end_at !== '') {
    out.end_at = assertRfc3339(query.end_at, 'B22_INVALID_DATE_RANGE');
    const endMs = Date.parse(String(out.end_at));
    if (startMs !== undefined && startMs >= endMs) {
      throw new Error('B22_INVALID_DATE_RANGE');
    }
  }

  const limit = assertLimit(query.limit);
  if (limit !== undefined) {
    out.limit = limit;
  }

  const hasBeforeAt = query.before_at !== undefined && query.before_at !== '';
  const hasBeforeKind = query.before_kind !== undefined;
  const hasBeforeId = query.before_id !== undefined;
  if (hasBeforeAt || hasBeforeKind || hasBeforeId) {
    if (!(hasBeforeAt && hasBeforeKind && hasBeforeId)) {
      throw new Error('B22_INCOMPLETE_SEARCH_CURSOR');
    }
    out.before_at = assertMicrosecondUtc(query.before_at, 'B22_INVALID_CURSOR');
    if (!B22_SEARCH_KINDS.includes(query.before_kind as B22ChatSearchKind)) {
      throw new Error('B22_INVALID_CURSOR');
    }
    out.before_kind = query.before_kind as B22ChatSearchKind;
    if (!isPositiveSafeId(query.before_id)) {
      throw new Error('B22_INVALID_CURSOR');
    }
    out.before_id = query.before_id;
  }

  return out;
}

export function validateB22ThreadQuery(
  channelId: number,
  messageId: number,
  query: B22ChatThreadQuery = {}
): Record<string, string | number> {
  if (!isPositiveSafeId(channelId) || !isPositiveSafeId(messageId)) {
    throw new Error('B22_INVALID_THREAD_TARGET');
  }
  const out: Record<string, string | number> = {};
  const limit = assertLimit(query.limit);
  if (limit !== undefined) out.limit = limit;

  const hasBeforeAt = query.before_at !== undefined && query.before_at !== '';
  const hasBeforeId = query.before_id !== undefined;
  if (hasBeforeAt || hasBeforeId) {
    if (!(hasBeforeAt && hasBeforeId)) {
      throw new Error('B22_INCOMPLETE_THREAD_CURSOR');
    }
    out.before_at = assertMicrosecondUtc(query.before_at, 'B22_INVALID_CURSOR');
    if (!isPositiveSafeId(query.before_id)) {
      throw new Error('B22_INVALID_CURSOR');
    }
    out.before_id = query.before_id;
  }
  return out;
}

export function validateB22CallHistoryQuery(
  query: B22OwnCallHistoryQuery = {}
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const limit = assertLimit(query.limit);
  if (limit !== undefined) out.limit = limit;

  const hasBeforeAt = query.before_at !== undefined && query.before_at !== '';
  const hasBeforeCallId =
    query.before_call_id !== undefined && query.before_call_id !== '';
  if (hasBeforeAt || hasBeforeCallId) {
    if (!(hasBeforeAt && hasBeforeCallId)) {
      throw new Error('B22_INCOMPLETE_CALL_CURSOR');
    }
    out.before_at = assertMicrosecondUtc(query.before_at, 'B22_INVALID_CURSOR');
    if (!B22_LOWERCASE_UUID_RE.test(String(query.before_call_id))) {
      throw new Error('B22_INVALID_CURSOR');
    }
    out.before_call_id = String(query.before_call_id);
  }
  return out;
}

const SEARCH_HIT_KEYS = new Set([
  'kind',
  'message_id',
  'conversation_id',
  'channel_id',
  'sender_id',
  'content',
  'created_at'
]);

function asPlainObject(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(code);
  }
  return value as Record<string, unknown>;
}

export function parseB22GlobalSearchHit(raw: unknown): B22ChatGlobalSearchHit {
  const obj = asPlainObject(raw, 'B22_INVALID_SEARCH_HIT');
  for (const key of Object.keys(obj)) {
    if (!SEARCH_HIT_KEYS.has(key)) {
      throw new Error('B22_INVALID_SEARCH_HIT');
    }
  }
  const kind = obj.kind;
  if (kind !== 'channel' && kind !== 'direct') {
    throw new Error('B22_INVALID_SEARCH_HIT');
  }
  if (!isPositiveSafeId(obj.message_id) || !isPositiveSafeId(obj.sender_id)) {
    throw new Error('B22_INVALID_SEARCH_HIT');
  }
  if (kind === 'channel') {
    if (!isPositiveSafeId(obj.channel_id) || obj.conversation_id !== null) {
      throw new Error('B22_INVALID_SEARCH_HIT');
    }
  } else {
    if (!isPositiveSafeId(obj.conversation_id) || obj.channel_id !== null) {
      throw new Error('B22_INVALID_SEARCH_HIT');
    }
  }
  if (obj.content !== null && typeof obj.content !== 'string') {
    throw new Error('B22_INVALID_SEARCH_HIT');
  }
  const createdAt = assertMicrosecondUtc(obj.created_at, 'B22_INVALID_SEARCH_HIT');

  return {
    kind,
    message_id: obj.message_id,
    conversation_id: obj.conversation_id as number | null,
    channel_id: obj.channel_id as number | null,
    sender_id: obj.sender_id,
    content: obj.content as string | null,
    created_at: createdAt
  };
}

export function parseB22GlobalSearchEnvelope(
  envelope: unknown
): B22ChatGlobalSearchResult {
  const env = asPlainObject(envelope, 'B22_INVALID_ENVELOPE');
  if (!Array.isArray(env.data)) {
    throw new Error('B22_INVALID_ENVELOPE');
  }
  const meta = asPlainObject(env.meta, 'B22_INVALID_ENVELOPE');
  if (typeof meta.has_next !== 'boolean') {
    throw new Error('B22_INVALID_ENVELOPE');
  }
  let nextBefore: B22ChatGlobalSearchCursor | null = null;
  if (meta.next_before !== null && meta.next_before !== undefined) {
    const cursor = asPlainObject(meta.next_before, 'B22_INVALID_ENVELOPE');
    if (
      (cursor.before_kind !== 'channel' && cursor.before_kind !== 'direct') ||
      !isPositiveSafeId(cursor.before_id)
    ) {
      throw new Error('B22_INVALID_ENVELOPE');
    }
    nextBefore = {
      before_at: assertMicrosecondUtc(cursor.before_at, 'B22_INVALID_ENVELOPE'),
      before_kind: cursor.before_kind,
      before_id: cursor.before_id
    };
  }
  return {
    items: env.data.map(parseB22GlobalSearchHit),
    meta: {
      has_next: meta.has_next,
      next_before: nextBefore
    }
  };
}

function parseThreadMessageLike(raw: unknown): B22ChatMessageLike {
  const obj = asPlainObject(raw, 'B22_INVALID_THREAD_MESSAGE');
  if (
    !isPositiveSafeId(obj.message_id) ||
    !isPositiveSafeId(obj.channel_id) ||
    typeof obj.content !== 'string' ||
    typeof obj.created_at !== 'string'
  ) {
    throw new Error('B22_INVALID_THREAD_MESSAGE');
  }
  const author = asPlainObject(obj.author, 'B22_INVALID_THREAD_MESSAGE');
  if (!isPositiveSafeId(author.user_id) || typeof author.username !== 'string') {
    throw new Error('B22_INVALID_THREAD_MESSAGE');
  }
  return obj as unknown as B22ChatMessageLike;
}

export function parseB22ThreadEnvelope<TMessage = B22ChatMessageLike>(
  envelope: unknown
): B22ChatThreadResult<TMessage> {
  const env = asPlainObject(envelope, 'B22_INVALID_ENVELOPE');
  const data = asPlainObject(env.data, 'B22_INVALID_ENVELOPE');
  if (!Array.isArray(data.replies)) {
    throw new Error('B22_INVALID_ENVELOPE');
  }
  const root = parseThreadMessageLike(data.root) as unknown as TMessage;
  const replies = data.replies.map(
    item => parseThreadMessageLike(item) as unknown as TMessage
  );
  const meta = asPlainObject(env.meta, 'B22_INVALID_ENVELOPE');
  if (typeof meta.has_next !== 'boolean') {
    throw new Error('B22_INVALID_ENVELOPE');
  }
  let nextBefore: B22ChatThreadCursor | null = null;
  if (meta.next_before !== null && meta.next_before !== undefined) {
    const cursor = asPlainObject(meta.next_before, 'B22_INVALID_ENVELOPE');
    if (!isPositiveSafeId(cursor.before_id)) {
      throw new Error('B22_INVALID_ENVELOPE');
    }
    nextBefore = {
      before_at: assertMicrosecondUtc(cursor.before_at, 'B22_INVALID_ENVELOPE'),
      before_id: cursor.before_id
    };
  }
  return {
    root,
    replies,
    meta: {
      has_next: meta.has_next,
      next_before: nextBefore
    }
  };
}

const CALL_ENTRY_KEYS = new Set([
  'call_id',
  'conversation_id',
  'peer_id',
  'direction',
  'mode',
  'outcome',
  'invited_at',
  'answered_at',
  'ended_at'
]);

export function parseB22CallHistoryEntry(raw: unknown): B22OwnCallHistoryEntry {
  const obj = asPlainObject(raw, 'B22_INVALID_CALL_ENTRY');
  for (const key of Object.keys(obj)) {
    if (!CALL_ENTRY_KEYS.has(key)) {
      throw new Error('B22_INVALID_CALL_ENTRY');
    }
  }
  if (
    typeof obj.call_id !== 'string' ||
    !B22_LOWERCASE_UUID_RE.test(obj.call_id) ||
    !isPositiveSafeId(obj.conversation_id) ||
    !isPositiveSafeId(obj.peer_id)
  ) {
    throw new Error('B22_INVALID_CALL_ENTRY');
  }
  if (
    !B22_CALL_DIRECTIONS.includes(obj.direction as B22OwnCallDirection) ||
    !B22_CALL_MODES.includes(obj.mode as B22OwnCallMode) ||
    !B22_CALL_OUTCOMES.includes(obj.outcome as B22OwnCallOutcome)
  ) {
    throw new Error('B22_INVALID_CALL_ENTRY');
  }
  const invitedAt = assertRfc3339(obj.invited_at, 'B22_INVALID_CALL_ENTRY');
  const answeredAt =
    obj.answered_at === null
      ? null
      : assertRfc3339(obj.answered_at, 'B22_INVALID_CALL_ENTRY');
  const endedAt = assertRfc3339(obj.ended_at, 'B22_INVALID_CALL_ENTRY');
  return {
    call_id: obj.call_id,
    conversation_id: obj.conversation_id,
    peer_id: obj.peer_id,
    direction: obj.direction as B22OwnCallDirection,
    mode: obj.mode as B22OwnCallMode,
    outcome: obj.outcome as B22OwnCallOutcome,
    invited_at: invitedAt,
    answered_at: answeredAt,
    ended_at: endedAt
  };
}

export function parseB22CallHistoryEnvelope(
  envelope: unknown
): B22OwnCallHistoryResult {
  const env = asPlainObject(envelope, 'B22_INVALID_ENVELOPE');
  if (!Array.isArray(env.data)) {
    throw new Error('B22_INVALID_ENVELOPE');
  }
  const meta = asPlainObject(env.meta, 'B22_INVALID_ENVELOPE');
  if (typeof meta.has_next !== 'boolean') {
    throw new Error('B22_INVALID_ENVELOPE');
  }
  let nextBefore: B22OwnCallHistoryCursor | null = null;
  if (meta.next_before !== null && meta.next_before !== undefined) {
    const cursor = asPlainObject(meta.next_before, 'B22_INVALID_ENVELOPE');
    if (
      typeof cursor.before_call_id !== 'string' ||
      !B22_LOWERCASE_UUID_RE.test(cursor.before_call_id)
    ) {
      throw new Error('B22_INVALID_ENVELOPE');
    }
    nextBefore = {
      before_at: assertMicrosecondUtc(cursor.before_at, 'B22_INVALID_ENVELOPE'),
      before_call_id: cursor.before_call_id
    };
  }
  return {
    items: env.data.map(parseB22CallHistoryEntry),
    meta: {
      has_next: meta.has_next,
      next_before: nextBefore
    }
  };
}

export function classifyB22Error(error: unknown): B22ErrorKind {
  if (!error || typeof error !== 'object') return 'error';
  const err = error as {
    statusCode?: number;
    status?: number;
    code?: number;
    data?: { code?: number; status?: number };
    response?: { status?: number };
  };
  const httpStatus =
    err.statusCode ?? err.status ?? err.data?.status ?? err.response?.status;
  const bizCode = err.data?.code ?? err.code;
  if (
    httpStatus === 404 ||
    httpStatus === 503 ||
    bizCode === 40401 ||
    bizCode === 50301
  ) {
    return 'unavailable';
  }
  if (httpStatus === 403 || bizCode === 40301 || bizCode === 40302) {
    return 'forbidden';
  }
  if (httpStatus === 400 || httpStatus === 422 || bizCode === 40001) {
    return 'validation';
  }
  return 'error';
}
