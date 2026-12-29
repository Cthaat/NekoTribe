import { utf8ByteLength } from './utf8.ts';
import { exportFailure, type ExportFailure } from '../../shared/utils/export-failure.ts';

export const B31_MAX_PUSH_SUBSCRIPTIONS = 10;
export const B31_MAX_PUSH_ENDPOINT_BYTES = 2048;
export const B31_MAX_THREAD_POSTS = 25;
export const B31_MAX_POST_CONTENT_CHARS = 2000;
export const B31_MAX_LISTS_PER_USER = 20;
export const B31_MAX_LIST_MEMBERS = 200;
export const B31_MAX_LIST_NAME_CHARS = 64;
export const B31_MAX_LIST_DESC_CHARS = 256;

export const B31_EXPORT_FORMATS = ['json', 'markdown', 'zip'] as const;
export type B31ExportFormat = (typeof B31_EXPORT_FORMATS)[number];

export const B31_EXPORT_STATUSES = [
  'pending',
  'running',
  'ready',
  'expired',
  'failed'
] as const;
export type B31ExportStatus = (typeof B31_EXPORT_STATUSES)[number];

export const B31_POST_VISIBILITIES = [
  'public',
  'followers',
  'private'
] as const;
export type B31PostVisibility = (typeof B31_POST_VISIBILITIES)[number];

export const B31_LIST_VISIBILITIES = ['public', 'private'] as const;
export type B31ListVisibility = (typeof B31_LIST_VISIBILITIES)[number];

export interface B31PushSubscriptionRecord {
  id: string;
  userId: number;
  platform: 'web_push' | 'fcm' | 'apns';
  endpoint: string;
  endpointHash: string | null;
  hasDeviceToken?: boolean;
  userAgent: string;
  createdAt: string;
  updatedAt: string;
}

export interface B31NotificationPreferences {
  userId: number;
  mentions: boolean;
  replies: boolean;
  likes: boolean;
  follows: boolean;
  directMessages: boolean;
  groupEvents: boolean;
  pushEnabled: boolean;
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  timezone: string;
  updatedAt: string;
}

export type B31NotificationPreferencesPatch = Partial<
  Omit<B31NotificationPreferences, 'userId' | 'updatedAt'>
>;

export interface B31ThreadPostRecord {
  id: number;
  authorId: number;
  threadId: number;
  threadPosition: number;
  content: string;
  visibility: B31PostVisibility;
  deleted?: boolean;
  createdAt: string;
}

export interface B31PostThreadResult {
  threadId: number;
  posts: B31ThreadPostRecord[];
}

export interface B31UserListRecord {
  id: number;
  ownerId: number;
  name: string;
  description: string;
  visibility: B31ListVisibility;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface B31ExportJobRecord extends ExportFailure {
  id: string;
  userId: number;
  format: B31ExportFormat;
  status: B31ExportStatus;
  createdAt: string;
  expiresAt: string;
  artifactBytes: number | null;
}

export type B31ErrorKind =
  | 'unavailable'
  | 'conflict'
  | 'expired'
  | 'validation'
  | 'unauthorized'
  | 'error';

const BLOCKED_PUSH_SUFFIXES = [
  'localhost',
  'local',
  'internal',
  'home.arpa',
  'onion'
] as const;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isB31ClientEnabled(
  publicConfig?: Record<string, unknown> | null
): boolean {
  return publicConfig?.b31ClientEnabled === true;
}

function isIpLikeOrInvalidFqdn(host: string): boolean {
  if (!host || host.includes('[') || host.includes(']') || host.includes(':')) {
    return true;
  }
  const clean = host.replace(/\.$/, '').toLowerCase();
  if (!clean || clean.length > 253 || !clean.includes('.')) {
    return true;
  }
  if (
    BLOCKED_PUSH_SUFFIXES.some(
      suffix => clean === suffix || clean.endsWith(`.${suffix}`)
    )
  ) {
    return true;
  }
  const labels = clean.split('.');
  if (!labels.every(label => DNS_LABEL_RE.test(label))) {
    return true;
  }
  if (
    labels.every(label => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(label)) ||
    /^\d+$/.test(labels[labels.length - 1] ?? '')
  ) {
    return true;
  }
  return false;
}

export function validateB31PushEndpoint(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    !raw ||
    utf8ByteLength(raw) > B31_MAX_PUSH_ENDPOINT_BYTES
  ) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f\\]/u.test(raw)) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  const authority = /^https:\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (!authority || /[@%]/.test(authority) || authority.endsWith(':')) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  if (
    parsed.protocol !== 'https:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIpLikeOrInvalidFqdn(host)) {
    throw new Error('B31_INVALID_PUSH_ENDPOINT');
  }
  parsed.hash = '';
  return parsed.href;
}

function decodeBase64UrlBytes(raw: unknown, code: string): Uint8Array {
  if (typeof raw !== 'string' || !B64URL_RE.test(raw)) {
    throw new Error(code);
  }
  const pad = '='.repeat((4 - (raw.length % 4)) % 4);
  const b64 = raw.replaceAll('-', '+').replaceAll('_', '/') + pad;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    throw new Error(code);
  }
}

export function validateB31PushKeys(raw: unknown): {
  p256dh: string;
  auth: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('B31_INVALID_PUSH_KEYS');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.p256dh !== 'string' || obj.p256dh.length !== 87) {
    throw new Error('B31_INVALID_PUSH_P256DH');
  }
  const p256dhBytes = decodeBase64UrlBytes(
    obj.p256dh,
    'B31_INVALID_PUSH_P256DH'
  );
  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
    throw new Error('B31_INVALID_PUSH_P256DH');
  }
  if (typeof obj.auth !== 'string' || obj.auth.length !== 22) {
    throw new Error('B31_INVALID_PUSH_AUTH');
  }
  const authBytes = decodeBase64UrlBytes(obj.auth, 'B31_INVALID_PUSH_AUTH');
  if (authBytes.length !== 16) {
    throw new Error('B31_INVALID_PUSH_AUTH');
  }
  return { p256dh: obj.p256dh, auth: obj.auth };
}

export function parseB31HhMmMinutes(raw: unknown): number {
  if (typeof raw !== 'string') throw new Error('B31_INVALID_TIME');
  const match = HHMM_RE.exec(raw);
  if (!match) throw new Error('B31_INVALID_TIME');
  return Number(match[1]) * 60 + Number(match[2]);
}

export function isValidB31IanaTimeZone(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw }).format(0);
    return true;
  } catch {
    return false;
  }
}

export function isInB31QuietHours(
  instant: Date | string,
  prefs: Pick<
    B31NotificationPreferences,
    'quietHoursEnabled' | 'quietStart' | 'quietEnd' | 'timezone'
  >
): boolean {
  if (!prefs.quietHoursEnabled) return false;
  const date = typeof instant === 'string' ? new Date(instant) : instant;
  if (Number.isNaN(date.getTime())) throw new Error('B31_INVALID_TIMESTAMP');
  if (!isValidB31IanaTimeZone(prefs.timezone)) {
    throw new Error('B31_INVALID_TIMEZONE');
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: prefs.timezone,
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit'
  }).formatToParts(date);
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
  const nowMinutes = hour * 60 + minute;

  const start = parseB31HhMmMinutes(prefs.quietStart);
  const end = parseB31HhMmMinutes(prefs.quietEnd);
  if (start === end) return true;
  if (start < end) return nowMinutes >= start && nowMinutes < end;
  return nowMinutes >= start || nowMinutes < end;
}

const PREF_BOOL_KEYS = [
  'mentions',
  'replies',
  'likes',
  'follows',
  'directMessages',
  'groupEvents',
  'pushEnabled',
  'quietHoursEnabled'
] as const;

export function validateB31NotificationPreferencesPatch(
  patch: B31NotificationPreferencesPatch
): B31NotificationPreferencesPatch {
  const out: B31NotificationPreferencesPatch = {};
  for (const key of PREF_BOOL_KEYS) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'boolean') {
        throw new Error('B31_INVALID_PREFERENCE');
      }
      out[key] = patch[key];
    }
  }
  if (patch.quietStart !== undefined) {
    parseB31HhMmMinutes(patch.quietStart);
    out.quietStart = patch.quietStart;
  }
  if (patch.quietEnd !== undefined) {
    parseB31HhMmMinutes(patch.quietEnd);
    out.quietEnd = patch.quietEnd;
  }
  if (patch.timezone !== undefined) {
    if (!isValidB31IanaTimeZone(patch.timezone)) {
      throw new Error('B31_INVALID_TIMEZONE');
    }
    out.timezone = patch.timezone;
  }
  return out;
}

export function validateB31CreatePostThread(payload: {
  items: string[];
  visibility?: B31PostVisibility;
}): { items: Array<{ content: string }>; visibility: B31PostVisibility } {
  if (
    !Array.isArray(payload.items) ||
    payload.items.length < 1 ||
    payload.items.length > B31_MAX_THREAD_POSTS
  ) {
    throw new Error('B31_INVALID_THREAD_ITEMS');
  }
  const vis: B31PostVisibility = payload.visibility ?? 'public';
  if (!B31_POST_VISIBILITIES.includes(vis)) {
    throw new Error('B31_INVALID_POST_VISIBILITY');
  }
  const normalized = payload.items.map(raw => {
    if (typeof raw !== 'string') throw new Error('B31_INVALID_THREAD_ITEMS');
    const trimmed = raw.trim();
    if (!trimmed || Array.from(raw).length > B31_MAX_POST_CONTENT_CHARS) {
      throw new Error('B31_INVALID_THREAD_ITEMS');
    }
    return { content: raw };
  });
  return { items: normalized, visibility: vis };
}

export function validateB31CreateList(payload: {
  name: string;
  description?: string;
  visibility?: B31ListVisibility;
}): { name: string; description: string; visibility: B31ListVisibility } {
  if (typeof payload.name !== 'string') throw new Error('B31_INVALID_LIST_NAME');
  const name = payload.name.trim();
  if (!name || Array.from(name).length > B31_MAX_LIST_NAME_CHARS) {
    throw new Error('B31_INVALID_LIST_NAME');
  }
  const descRaw = payload.description ?? '';
  if (typeof descRaw !== 'string') throw new Error('B31_INVALID_LIST_DESC');
  const description = descRaw.trim();
  if (Array.from(description).length > B31_MAX_LIST_DESC_CHARS) {
    throw new Error('B31_INVALID_LIST_DESC');
  }
  const visibility: B31ListVisibility = payload.visibility ?? 'private';
  if (!B31_LIST_VISIBILITIES.includes(visibility)) {
    throw new Error('B31_INVALID_LIST_VISIBILITY');
  }
  return { name, description, visibility };
}

export function validateB31PatchList(payload: {
  name?: string;
  description?: string;
  visibility?: B31ListVisibility;
}): { name?: string; description?: string; visibility?: B31ListVisibility } {
  const out: {
    name?: string;
    description?: string;
    visibility?: B31ListVisibility;
  } = {};
  if (payload.name !== undefined) {
    if (typeof payload.name !== 'string') throw new Error('B31_INVALID_LIST_NAME');
    const name = payload.name.trim();
    if (!name || Array.from(name).length > B31_MAX_LIST_NAME_CHARS) {
      throw new Error('B31_INVALID_LIST_NAME');
    }
    out.name = name;
  }
  if (payload.description !== undefined) {
    if (typeof payload.description !== 'string') {
      throw new Error('B31_INVALID_LIST_DESC');
    }
    const description = payload.description.trim();
    if (Array.from(description).length > B31_MAX_LIST_DESC_CHARS) {
      throw new Error('B31_INVALID_LIST_DESC');
    }
    out.description = description;
  }
  if (payload.visibility !== undefined) {
    if (!B31_LIST_VISIBILITIES.includes(payload.visibility)) {
      throw new Error('B31_INVALID_LIST_VISIBILITY');
    }
    out.visibility = payload.visibility;
  }
  return out;
}

export function validateB31CreateExport(format: unknown): {
  format: B31ExportFormat;
} {
  if (
    typeof format !== 'string' ||
    !B31_EXPORT_FORMATS.includes(format as B31ExportFormat)
  ) {
    throw new Error('B31_INVALID_EXPORT_FORMAT');
  }
  return { format: format as B31ExportFormat };
}

function asObj(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('B31_INVALID_ENVELOPE');
  }
  return raw as Record<string, unknown>;
}

function parsePushSubscription(raw: unknown): B31PushSubscriptionRecord {
  const obj = asObj(raw);
  const platform = obj.platform === undefined ? 'web_push' : obj.platform;
  const endpointHash = obj.endpointHash ?? null;
  if (
    (platform !== 'web_push' && platform !== 'fcm' && platform !== 'apns') ||
    (endpointHash !== null && (typeof endpointHash !== 'string' || !/^[0-9a-f]{64}$/.test(endpointHash))) ||
    typeof obj.id !== 'string' ||
    typeof obj.userId !== 'number' ||
    typeof obj.endpoint !== 'string' ||
    typeof obj.userAgent !== 'string' ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.updatedAt !== 'string'
  ) {
    throw new Error('B31_INVALID_PUSH_RECORD');
  }
  return {
    id: obj.id, userId: obj.userId, platform, createdAt: obj.createdAt, updatedAt: obj.updatedAt,
    ...(platform === 'web_push'
      ? { endpoint: obj.endpoint, endpointHash, userAgent: obj.userAgent }
      : { endpoint: '', endpointHash: null, userAgent: '', hasDeviceToken: true })
  };
}

export function parseB31PushSubscriptionsEnvelope(
  envelope: unknown
): B31PushSubscriptionRecord[] {
  const env = asObj(envelope);
  if (!Array.isArray(env.data)) throw new Error('B31_INVALID_ENVELOPE');
  return env.data.map(parsePushSubscription);
}

export function parseB31PushSubscriptionEnvelope(
  envelope: unknown
): B31PushSubscriptionRecord {
  return parsePushSubscription(asObj(envelope).data);
}

export function parseB31NotificationPreferencesEnvelope(
  envelope: unknown
): B31NotificationPreferences {
  const data = asObj(asObj(envelope).data);
  if (
    typeof data.userId !== 'number' ||
    typeof data.quietStart !== 'string' ||
    typeof data.quietEnd !== 'string' ||
    typeof data.timezone !== 'string'
  ) {
    throw new Error('B31_INVALID_ENVELOPE');
  }
  for (const key of PREF_BOOL_KEYS) {
    if (typeof data[key] !== 'boolean') {
      throw new Error('B31_INVALID_ENVELOPE');
    }
  }
  return data as unknown as B31NotificationPreferences;
}

function parsePostFields(raw: unknown) {
  const obj = asObj(raw);
  if (
    typeof obj.id !== 'number' ||
    typeof obj.authorId !== 'number' ||
    typeof obj.threadId !== 'number' ||
    typeof obj.threadPosition !== 'number' ||
    typeof obj.content !== 'string' ||
    typeof obj.createdAt !== 'string' ||
    (obj.deleted !== undefined && typeof obj.deleted !== 'boolean')
  ) throw new Error('B31_INVALID_THREAD_POST');
  return {
    id: obj.id, authorId: obj.authorId, threadId: obj.threadId,
    threadPosition: obj.threadPosition, content: obj.content,
    createdAt: obj.createdAt, deleted: obj.deleted
  };
}

function parseThreadPost(raw: unknown): B31ThreadPostRecord {
  const visibility = asObj(raw).visibility;
  if (visibility !== 'public' && visibility !== 'followers' && visibility !== 'private') {
    throw new Error('B31_INVALID_THREAD_POST');
  }
  return { ...parsePostFields(raw), visibility };
}

export function parseB31PostThreadEnvelope(
  envelope: unknown
): B31PostThreadResult {
  const data = asObj(asObj(envelope).data);
  if (typeof data.threadId !== 'number' || !Array.isArray(data.posts)) {
    throw new Error('B31_INVALID_ENVELOPE');
  }
  return {
    threadId: data.threadId,
    posts: data.posts.map(parseThreadPost)
  };
}

export type B31ThreadAnchor = Pick<B31ThreadPostRecord, 'id' | 'threadId' | 'authorId'>;

// GET /posts/{id}/thread expects a member post ID, not the group ID.
export function matchesB31Thread(
  result: B31PostThreadResult,
  anchor: B31ThreadAnchor
): boolean {
  const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
  if (
    !validId(anchor.id) || !validId(anchor.authorId) ||
    !validId(anchor.threadId) || result.threadId !== anchor.threadId ||
    result.posts.length > B31_MAX_THREAD_POSTS
  ) return false;

  const ids = new Set<number>();
  let previous = 0;
  for (const post of result.posts) {
    if (
      !validId(post.id) || ids.has(post.id) ||
      post.threadId !== anchor.threadId || post.authorId !== anchor.authorId ||
      !validId(post.threadPosition) || post.threadPosition <= previous ||
      post.threadPosition > B31_MAX_THREAD_POSTS
    ) return false;
    ids.add(post.id);
    previous = post.threadPosition;
  }
  return ids.has(anchor.id);
}

export function createdB31ThreadAnchor(result: B31PostThreadResult): B31ThreadAnchor {
  const first = result.posts[0];
  if (!first || !matchesB31Thread(result, first) ||
    result.posts.some((post, index) => post.threadPosition !== index + 1)) {
    throw new Error('B31_INVALID_CREATED_THREAD');
  }
  return { id: first.id, threadId: first.threadId, authorId: first.authorId };
}

function parseUserList(raw: unknown): B31UserListRecord {
  const obj = asObj(raw);
  if (
    typeof obj.id !== 'number' ||
    typeof obj.ownerId !== 'number' ||
    typeof obj.name !== 'string' ||
    typeof obj.description !== 'string' ||
    typeof obj.memberCount !== 'number' ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.updatedAt !== 'string' ||
    !B31_LIST_VISIBILITIES.includes(obj.visibility as B31ListVisibility)
  ) {
    throw new Error('B31_INVALID_USER_LIST');
  }
  return obj as unknown as B31UserListRecord;
}

export function parseB31UserListsEnvelope(
  envelope: unknown
): B31UserListRecord[] {
  const env = asObj(envelope);
  if (!Array.isArray(env.data)) throw new Error('B31_INVALID_ENVELOPE');
  return env.data.map(parseUserList);
}

export function parseB31UserListEnvelope(
  envelope: unknown
): B31UserListRecord {
  return parseUserList(asObj(envelope).data);
}

export type B31TimelineItem = Omit<B31ThreadPostRecord, 'visibility'> & {
  visibility: B31PostVisibility | 'mentioned';
  source: 'thread' | 'post' | 'unknown';
};

export interface B31TimelinePage {
  items: B31TimelineItem[];
  nextCursor: string | null;
}

export function parseB31ListTimelineEnvelope(
  envelope: unknown,
  listId: number,
  cursor?: string
): B31TimelinePage {
  const { data } = asObj(envelope);
  const legacy = Array.isArray(data);
  const page = legacy ? { items: data, nextCursor: null } : asObj(data);
  const { items, nextCursor } = page;
  if (
    !Array.isArray(items) || items.length > 50 || (legacy && cursor) ||
    (nextCursor !== null && (
      typeof nextCursor !== 'string' || !nextCursor.startsWith(`v1.${listId}.`) ||
      !/^v1\.[1-9]\d*\.[0-9]{23}[01][0-9]{19}$/.test(nextCursor) ||
      items.length !== 50 || (cursor !== undefined && nextCursor >= cursor)
    ))
  ) throw new Error('B31_INVALID_TIMELINE');

  const seen = new Set<string>();
  const posts = items.map((raw: unknown): B31TimelineItem => {
    const row = asObj(raw);
    const source = legacy ? 'unknown' : row.source;
    const mentioned = source === 'post' && row.visibility === 'mentioned';
    const post = mentioned ? { ...parsePostFields(row), visibility: 'mentioned' as const } : parseThreadPost(row);
    const key = `${source}:${post.id}`;
    if (
      (!legacy && source !== 'post' && source !== 'thread') ||
      ![post.id, post.authorId, post.threadId, post.threadPosition].every(
        value => Number.isSafeInteger(value) && value > 0
      ) ||
      post.deleted || post.threadPosition > B31_MAX_THREAD_POSTS ||
      (!legacy && seen.has(key))
    ) throw new Error('B31_INVALID_TIMELINE');
    seen.add(key);
    return {
      ...post,
      source: source === 'thread' || source === 'post' ? source : 'unknown'
    };
  });
  return { items: posts, nextCursor };
}

export function appendB31Timeline(
  current: B31TimelineItem[],
  items: B31TimelineItem[]
): B31TimelineItem[] {
  const seen = new Set(current.map(post => `${post.source}:${post.id}`));
  return [...current, ...items.filter(post => !seen.has(`${post.source}:${post.id}`))];
}

export function matchesB31ExportJob(previous: B31ExportJobRecord, next: B31ExportJobRecord): boolean {
  return previous.id === next.id && previous.userId === next.userId && previous.format === next.format;
}

export function parseB31ExportJobEnvelope(
  envelope: unknown
): B31ExportJobRecord {
  const obj = asObj(asObj(envelope).data);
  if (
    typeof obj.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(obj.id) || obj.id === 'latest' ||
    typeof obj.userId !== 'number' || !Number.isSafeInteger(obj.userId) || obj.userId <= 0 ||
    !B31_EXPORT_FORMATS.includes(obj.format as B31ExportFormat) ||
    !B31_EXPORT_STATUSES.includes(obj.status as B31ExportStatus) ||
    typeof obj.createdAt !== 'string' ||
    typeof obj.expiresAt !== 'string' ||
    (obj.status === 'ready'
      ? typeof obj.artifactBytes !== 'number' || !Number.isSafeInteger(obj.artifactBytes) || obj.artifactBytes <= 0
      : obj.artifactBytes !== null)
  ) {
    throw new Error('B31_INVALID_EXPORT_JOB');
  }
  return {
    id: obj.id,
    userId: obj.userId,
    format: obj.format as B31ExportFormat,
    status: obj.status as B31ExportStatus,
    createdAt: obj.createdAt,
    expiresAt: obj.expiresAt,
    artifactBytes: obj.artifactBytes as number | null,
    ...exportFailure(obj.status, obj.errorCode, obj.failedAt)
  };
}

export function classifyB31Error(error: unknown): B31ErrorKind {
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
  if (httpStatus === 401 || bizCode === 40101) return 'unauthorized';
  if (httpStatus === 409 || bizCode === 40901) return 'conflict';
  if (httpStatus === 410 || bizCode === 41001) return 'expired';
  if (
    httpStatus === 422 ||
    httpStatus === 400 ||
    bizCode === 42201 ||
    bizCode === 40001
  ) {
    return 'validation';
  }
  if (
    httpStatus === 404 ||
    httpStatus === 503 ||
    bizCode === 40401 ||
    bizCode === 50301
  ) {
    return 'unavailable';
  }
  return 'error';
}
