import { utf8ByteLength } from './utf8.ts';

export const B23_MAX_ID = 999999999999999;
export const B23_TRANSLATE_MAX_BYTES = 8192;
export const B23_DOC_TITLE_MAX_BYTES = 256;
export const B23_DOC_CONTENT_MAX_BYTES = 65536;
export const B23_DEFAULT_LIMIT = 20;
export const B23_MAX_LIMIT = 50;

export const B23_LANGUAGE_TAGS = [
  'ar',
  'de',
  'en',
  'es',
  'fr',
  'it',
  'ja',
  'ko',
  'pt',
  'ru',
  'zh-Hans',
  'zh-Hant'
] as const;

export type B23LanguageTag = (typeof B23_LANGUAGE_TAGS)[number];

export type B23ReadingStatus = 'empty' | 'generated';
export type B23PostSourceKind = 'post' | 'comment';
export type B23ErrorKind =
  | 'unavailable'
  | 'conflict'
  | 'forbidden'
  | 'validation'
  | 'error';

export interface B23TranslatePayload {
  text: string;
  source_language?: string;
  target_language: string;
}

export interface B23TranslateResult {
  text: string;
  target_language: B23LanguageTag;
}

export interface B23PostSummaryPayload {
  include_comments?: boolean;
}

export interface B23PostSourceRef {
  kind: B23PostSourceKind;
  id: number;
}

export interface B23PostSummaryResult {
  status: B23ReadingStatus;
  text: string | null;
  sources: B23PostSourceRef[];
}

export interface B23ChannelDigestPayload {
  before_message_id?: number;
  limit?: number;
}

export interface B23ChannelDigestSourceRef {
  kind: 'channel_message';
  id: number;
}

export interface B23ChannelDigestResult {
  status: B23ReadingStatus;
  text: string | null;
  sources: B23ChannelDigestSourceRef[];
}

export interface B23KnowledgeDocMetadata {
  doc_id: number;
  group_id: number;
  title: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

export interface B23KnowledgeDocDetail extends B23KnowledgeDocMetadata {
  content: string;
}

export interface B23KnowledgeDocListQuery {
  before_id?: number;
  limit?: number;
}

export interface B23KnowledgeDocListResult {
  items: B23KnowledgeDocMetadata[];
  meta: {
    has_next: boolean;
    next_before_id: number | null;
  };
}

export interface B23KnowledgeDocCreatePayload {
  title: string;
  content: string;
}

export interface B23KnowledgeDocPatchPayload {
  revision: number;
  title?: string;
  content?: string;
}

const LANGUAGE_TAG_MAP = new Map<string, B23LanguageTag>(
  B23_LANGUAGE_TAGS.map(tag => [tag.toLowerCase(), tag])
);

export function isB23AiReadingEnabled(
  publicConfig?: Record<string, unknown> | null
): boolean {
  return publicConfig?.b23AiReadingEnabled === true;
}

export function supportsKnowledgeDocuments(config: Record<string, unknown>, origin: string): boolean {
  if (!isB23AiReadingEnabled(config)) return false;
  const mode = config.b23KnowledgeDocumentsEnabled;
  if (mode === true || mode === 'true') return true;
  if (mode !== 'auto') return false;
  try {
    return new URL(String(config.apiBase ?? ''), origin).origin === origin;
  } catch {
    return false;
  }
}

export function isB23SafeId(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= B23_MAX_ID
  );
}

export function normalizeB23LanguageTag(raw: unknown): B23LanguageTag {
  if (typeof raw !== 'string') {
    throw new Error('B23_INVALID_LANGUAGE_TAG');
  }
  const canonical = LANGUAGE_TAG_MAP.get(raw.trim().toLowerCase());
  if (!canonical) {
    throw new Error('B23_INVALID_LANGUAGE_TAG');
  }
  return canonical;
}

function assertNonBlankUtf8(
  value: unknown,
  maxBytes: number,
  code: string
): string {
  if (typeof value !== 'string') throw new Error(code);
  const trimmed = value.trim();
  const bytes = utf8ByteLength(trimmed);
  if (!trimmed || bytes < 1 || bytes > maxBytes) {
    throw new Error(code);
  }
  return trimmed;
}

function assertLimit(limit: unknown): number | undefined {
  if (limit === undefined || limit === null) return undefined;
  if (
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > B23_MAX_LIMIT
  ) {
    throw new Error('B23_INVALID_LIMIT');
  }
  return limit;
}

export function validateB23TranslatePayload(
  payload: B23TranslatePayload
): {
  text: string;
  source_language?: B23LanguageTag;
  target_language: B23LanguageTag;
} {
  const text = assertNonBlankUtf8(
    payload.text,
    B23_TRANSLATE_MAX_BYTES,
    'B23_INVALID_TRANSLATE_TEXT'
  );
  const targetLanguage = normalizeB23LanguageTag(payload.target_language);
  const out: {
    text: string;
    source_language?: B23LanguageTag;
    target_language: B23LanguageTag;
  } = {
    text,
    target_language: targetLanguage
  };
  if (
    payload.source_language !== undefined &&
    payload.source_language !== ''
  ) {
    out.source_language = normalizeB23LanguageTag(payload.source_language);
  }
  return out;
}

export function validateB23PostSummaryPayload(
  postId: number,
  payload: B23PostSummaryPayload = {}
): { include_comments: boolean } {
  if (!isB23SafeId(postId)) {
    throw new Error('B23_INVALID_POST_ID');
  }
  return {
    include_comments: payload.include_comments === true
  };
}

export function validateB23ChannelDigestPayload(
  channelId: number,
  payload: B23ChannelDigestPayload = {}
): Record<string, number> {
  if (!isB23SafeId(channelId)) {
    throw new Error('B23_INVALID_CHANNEL_ID');
  }
  const out: Record<string, number> = {};
  if (payload.before_message_id !== undefined) {
    if (!isB23SafeId(payload.before_message_id)) {
      throw new Error('B23_INVALID_BEFORE_MESSAGE_ID');
    }
    out.before_message_id = payload.before_message_id;
  }
  const limit = assertLimit(payload.limit);
  if (limit !== undefined) {
    out.limit = limit;
  }
  return out;
}

export function validateB23KnowledgeDocListQuery(
  groupId: number,
  query: B23KnowledgeDocListQuery = {}
): Record<string, number> {
  if (!isB23SafeId(groupId)) {
    throw new Error('B23_INVALID_GROUP_ID');
  }
  const out: Record<string, number> = {};
  if (query.before_id !== undefined) {
    if (!isB23SafeId(query.before_id)) {
      throw new Error('B23_INVALID_BEFORE_ID');
    }
    out.before_id = query.before_id;
  }
  const limit = assertLimit(query.limit);
  if (limit !== undefined) {
    out.limit = limit;
  }
  return out;
}

export function validateB23KnowledgeDocCreate(
  groupId: number,
  payload: B23KnowledgeDocCreatePayload
): B23KnowledgeDocCreatePayload {
  if (!isB23SafeId(groupId)) {
    throw new Error('B23_INVALID_GROUP_ID');
  }
  return {
    title: assertNonBlankUtf8(
      payload.title,
      B23_DOC_TITLE_MAX_BYTES,
      'B23_INVALID_DOC_TITLE'
    ),
    content: assertNonBlankUtf8(
      payload.content,
      B23_DOC_CONTENT_MAX_BYTES,
      'B23_INVALID_DOC_CONTENT'
    )
  };
}

export function validateB23KnowledgeDocPatch(
  groupId: number,
  docId: number,
  payload: B23KnowledgeDocPatchPayload
): B23KnowledgeDocPatchPayload {
  if (!isB23SafeId(groupId) || !isB23SafeId(docId)) {
    throw new Error('B23_INVALID_DOC_TARGET');
  }
  if (
    typeof payload.revision !== 'number' ||
    !Number.isSafeInteger(payload.revision) ||
    payload.revision < 1
  ) {
    throw new Error('B23_INVALID_REVISION');
  }
  const out: B23KnowledgeDocPatchPayload = {
    revision: payload.revision
  };
  let changedFields = 0;
  if (payload.title !== undefined) {
    out.title = assertNonBlankUtf8(
      payload.title,
      B23_DOC_TITLE_MAX_BYTES,
      'B23_INVALID_DOC_TITLE'
    );
    changedFields++;
  }
  if (payload.content !== undefined) {
    out.content = assertNonBlankUtf8(
      payload.content,
      B23_DOC_CONTENT_MAX_BYTES,
      'B23_INVALID_DOC_CONTENT'
    );
    changedFields++;
  }
  if (changedFields < 1) {
    throw new Error('B23_EMPTY_DOC_PATCH');
  }
  return out;
}

export function validateB23KnowledgeDocDeleteQuery(
  groupId: number,
  docId: number,
  revision: number
): { revision: number } {
  if (!isB23SafeId(groupId) || !isB23SafeId(docId)) {
    throw new Error('B23_INVALID_DOC_TARGET');
  }
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error('B23_INVALID_REVISION');
  }
  return { revision };
}

function asPlainObject(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(code);
  }
  return value as Record<string, unknown>;
}

export function parseB23TranslateEnvelope(
  envelope: unknown
): B23TranslateResult {
  const env = asPlainObject(envelope, 'B23_INVALID_ENVELOPE');
  const data = asPlainObject(env.data, 'B23_INVALID_ENVELOPE');
  if (typeof data.text !== 'string' || !data.text) {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  return {
    text: data.text,
    target_language: normalizeB23LanguageTag(data.target_language)
  };
}

export function parseB23PostSummaryEnvelope(
  envelope: unknown
): B23PostSummaryResult {
  const env = asPlainObject(envelope, 'B23_INVALID_ENVELOPE');
  const data = asPlainObject(env.data, 'B23_INVALID_ENVELOPE');
  const status = data.status;
  if (status !== 'empty' && status !== 'generated') {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  if (!Array.isArray(data.sources)) {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  const sources: B23PostSourceRef[] = data.sources.map(item => {
    const src = asPlainObject(item, 'B23_INVALID_ENVELOPE');
    if (
      (src.kind !== 'post' && src.kind !== 'comment') ||
      !isB23SafeId(src.id)
    ) {
      throw new Error('B23_INVALID_ENVELOPE');
    }
    return { kind: src.kind, id: src.id };
  });
  if (status === 'empty') {
    if (data.text !== null || sources.length !== 0) {
      throw new Error('B23_INVALID_ENVELOPE');
    }
    return { status: 'empty', text: null, sources: [] };
  }
  if (typeof data.text !== 'string' || !data.text.trim()) {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  return { status: 'generated', text: data.text, sources };
}

export function parseB23ChannelDigestEnvelope(
  envelope: unknown
): B23ChannelDigestResult {
  const env = asPlainObject(envelope, 'B23_INVALID_ENVELOPE');
  const data = asPlainObject(env.data, 'B23_INVALID_ENVELOPE');
  const status = data.status;
  if (status !== 'empty' && status !== 'generated') {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  if (!Array.isArray(data.sources)) {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  const sources: B23ChannelDigestSourceRef[] = data.sources.map(item => {
    const src = asPlainObject(item, 'B23_INVALID_ENVELOPE');
    if (src.kind !== 'channel_message' || !isB23SafeId(src.id)) {
      throw new Error('B23_INVALID_ENVELOPE');
    }
    return { kind: 'channel_message', id: src.id };
  });
  if (status === 'empty') {
    if (data.text !== null || sources.length !== 0) {
      throw new Error('B23_INVALID_ENVELOPE');
    }
    return { status: 'empty', text: null, sources: [] };
  }
  if (typeof data.text !== 'string' || !data.text.trim()) {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  return { status: 'generated', text: data.text, sources };
}

function parseDocMetadataObject(raw: unknown): B23KnowledgeDocMetadata {
  const obj = asPlainObject(raw, 'B23_INVALID_DOC_ITEM');
  if (
    !isB23SafeId(obj.doc_id) ||
    !isB23SafeId(obj.group_id) ||
    typeof obj.title !== 'string' ||
    typeof obj.revision !== 'number' ||
    !Number.isSafeInteger(obj.revision) ||
    obj.revision < 1 ||
    typeof obj.created_at !== 'string' ||
    typeof obj.updated_at !== 'string'
  ) {
    throw new Error('B23_INVALID_DOC_ITEM');
  }
  return {
    doc_id: obj.doc_id,
    group_id: obj.group_id,
    title: obj.title,
    revision: obj.revision,
    created_at: obj.created_at,
    updated_at: obj.updated_at
  };
}

export function parseB23KnowledgeDocListEnvelope(
  envelope: unknown
): B23KnowledgeDocListResult {
  const env = asPlainObject(envelope, 'B23_INVALID_ENVELOPE');
  if (!Array.isArray(env.data)) {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  const meta = asPlainObject(env.meta, 'B23_INVALID_ENVELOPE');
  if (typeof meta.has_next !== 'boolean') {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  let nextBeforeId: number | null = null;
  if (meta.next_before_id !== null && meta.next_before_id !== undefined) {
    if (!isB23SafeId(meta.next_before_id)) {
      throw new Error('B23_INVALID_ENVELOPE');
    }
    nextBeforeId = meta.next_before_id;
  }
  return {
    items: env.data.map(parseDocMetadataObject),
    meta: {
      has_next: meta.has_next,
      next_before_id: nextBeforeId
    }
  };
}

export function parseB23KnowledgeDocDetailEnvelope(
  envelope: unknown
): B23KnowledgeDocDetail {
  const env = asPlainObject(envelope, 'B23_INVALID_ENVELOPE');
  const obj = asPlainObject(env.data, 'B23_INVALID_DOC_ITEM');
  const base = parseDocMetadataObject(obj);
  if (typeof obj.content !== 'string') {
    throw new Error('B23_INVALID_DOC_ITEM');
  }
  return { ...base, content: obj.content };
}

export function parseB23KnowledgeDocDeleteEnvelope(
  envelope: unknown
): { doc_id: number } {
  const env = asPlainObject(envelope, 'B23_INVALID_ENVELOPE');
  const data = asPlainObject(env.data, 'B23_INVALID_ENVELOPE');
  if (!isB23SafeId(data.doc_id)) {
    throw new Error('B23_INVALID_ENVELOPE');
  }
  return { doc_id: data.doc_id };
}

export function classifyB23Error(error: unknown): B23ErrorKind {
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
  if (httpStatus === 409 || bizCode === 40901) {
    return 'conflict';
  }
  if (httpStatus === 403 || bizCode === 40301 || bizCode === 40302) {
    return 'forbidden';
  }
  if (httpStatus === 400 || httpStatus === 422 || bizCode === 40001) {
    return 'validation';
  }
  return 'error';
}
