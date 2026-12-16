/**
 * B2.3 AI 阅读辅助（文本翻译、帖子摘要、频道消息摘要）与群组知识库文档 CRUD 工具集。
 * 涵盖字节上限常量、BCP-47 语言标签白名单规范化、请求体/乐观锁 `revision` 校验、
 * 响应信封二态不变量校验（`empty` vs `generated`）以及含版本冲突（409）的错误分类。
 */

/** B2.3 各类业务实体主键允许的最大安全正整数值。 */
export const B23_MAX_ID = 999999999999999;
/** AI 翻译待译正文 UTF-8 字节上限（8 KiB）。 */
export const B23_TRANSLATE_MAX_BYTES = 8192;
/** 群组知识文档标题 UTF-8 字节上限。 */
export const B23_DOC_TITLE_MAX_BYTES = 256;
/** 群组知识文档正文 UTF-8 字节上限（64 KiB）。 */
export const B23_DOC_CONTENT_MAX_BYTES = 65536;
/** 摘要消息窗口及知识文档列表的默认与最大单页条数。 */
export const B23_DEFAULT_LIMIT = 20;
export const B23_MAX_LIMIT = 50;

/** 后端翻译能力支持的规范化 BCP-47 语言标签白名单。 */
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

/** 摘要接口生成状态：`empty` 表示无可摘要内容，`generated` 表示已产出正文。 */
export type B23ReadingStatus = 'empty' | 'generated';
/** 帖子摘要可引用的来源类型（主帖或评论）。 */
export type B23PostSourceKind = 'post' | 'comment';
/** 面向 UI 的 B2.3 错误归类（相比 B2.2 新增乐观锁版本冲突 `conflict`）。 */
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

/** 群组知识文档列表项元数据；`revision` 为单调递增版本号，用于更新与删除时的乐观锁校验。 */
export interface B23KnowledgeDocMetadata {
  doc_id: number;
  group_id: number;
  title: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

/** 群组知识文档完整详情（含正文内容）。 */
export interface B23KnowledgeDocDetail extends B23KnowledgeDocMetadata {
  content: string;
}

/** 群组知识文档列表基于 `before_id` 游标的分页查询参数。 */
export interface B23KnowledgeDocListQuery {
  before_id?: number;
  limit?: number;
}

/** 群组知识文档列表分页结果。 */
export interface B23KnowledgeDocListResult {
  items: B23KnowledgeDocMetadata[];
  meta: {
    has_next: boolean;
    next_before_id: number | null;
  };
}

/** 创建群组知识文档的请求载荷。 */
export interface B23KnowledgeDocCreatePayload {
  title: string;
  content: string;
}

/** 局部更新群组知识文档的请求载荷；必须携带当前已知 `revision` 防止并发覆盖。 */
export interface B23KnowledgeDocPatchPayload {
  revision: number;
  title?: string;
  content?: string;
}

const utf8Encoder = new TextEncoder();
/** 小写语言标签到规范大小写标签（如 `zh-hans` -> `zh-Hans`）的查找表。 */
const LANGUAGE_TAG_MAP = new Map<string, B23LanguageTag>(
  B23_LANGUAGE_TAGS.map(tag => [tag.toLowerCase(), tag])
);

/** 计算字符串经 UTF-8 编码后的字节长度。 */
export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

/** 读取公开配置中的 B2.3 AI 阅读与知识库特性开关（严格匹配布尔 true）。 */
export function isB23AiReadingEnabled(
  publicConfig?: Record<string, unknown> | null
): boolean {
  return publicConfig?.b23AiReadingEnabled === true;
}

/** 类型守卫：判断值是否为 `[1, B23_MAX_ID]` 范围内的安全正整数。 */
export function isB23SafeId(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= B23_MAX_ID
  );
}

/** 大小写不敏感地规范化语言标签；不在支持白名单内时抛出 `B23_INVALID_LANGUAGE_TAG`。 */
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

/** 断言字符串去首尾空白后非空且 UTF-8 字节数不超过 `maxBytes`，否则抛出指定错误码。 */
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

/** 校验可选分页条数 `limit`（1..50 的安全正整数），未传时返回 undefined。 */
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

/** 校验并标准化文本翻译请求体（限制待译文本 <= 8 KiB，规范化目标及可选源语言标签）。 */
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

/** 校验帖子摘要目标 ID 并标准化 `include_comments` 布尔开关。 */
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

/** 校验频道消息摘要目标 ID、可选基准消息游标 `before_message_id` 与条数上限。 */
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

/** 校验群组知识文档列表查询的群组 ID、游标 `before_id` 与分页上限。 */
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

/** 校验创建知识文档的群组 ID、标题（<= 256 字节）与正文（<= 64 KiB）。 */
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

/**
 * 校验局部更新知识文档的参数。
 * 强制携带正整数乐观锁 `revision`，且 `title` 与 `content` 至少提供一项有效变更，避免发送空补丁。
 */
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

/** 校验删除知识文档的目标 ID 与必填乐观锁 `revision` 查询参数。 */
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

/** 断言入参为非数组普通对象，否则抛出指定契约错误码。 */
function asPlainObject(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(code);
  }
  return value as Record<string, unknown>;
}

/** 校验并解包翻译接口响应信封，确保译文非空且目标语言标签合法。 */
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

/**
 * 校验并解包帖子摘要响应信封。
 * 强制校验状态不变量：`status === 'empty'` 时必须满足 `text === null && sources.length === 0`；
 * `status === 'generated'` 时必须存在非空摘要正文及合法的帖子/评论引用来源列表。
 */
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
  // 空状态不变量：无摘要时不得携带非空文本或幽灵来源引用。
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

/**
 * 校验并解包频道消息摘要响应信封；应用与帖子摘要相同的 `empty`/`generated` 两态不变量，
 * 且要求全部引用源类型为 `channel_message`。
 */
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

/** 校验并构造单条知识文档元数据对象（验证主键、正整数 `revision` 及时间字符串）。 */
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

/** 校验并解包群组知识文档分页列表响应信封。 */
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

/** 校验并解包单篇知识文档详情响应信封（在元数据基础上额外要求字符串 `content`）。 */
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

/** 校验并解包删除知识文档成功后的回执信封。 */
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

/**
 * 将 B2.3 接口异常按 HTTP 状态码与业务码归类为前端语义类别：
 * - `unavailable`：能力未开启或依赖不可用（404/503/40401/50301）；
 * - `conflict`：知识文档乐观锁 `revision` 冲突（409/40901），需提示用户刷新重试；
 * - `forbidden`：缺少群组管理/阅读权限（403/40301/40302）；
 * - `validation`：输入参数超限或非法（400/422/40001）；
 * - `error`：其他未知异常。
 */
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
