/**
 * B2.1 书签收藏夹管理与帖子编辑修订历史协议工具集。
 * 提供常量限制、前后端契约类型、收藏夹表单校验（按 Unicode 码点计数与控制字符拦截）、
 * 查询参数构建、修订历史分页信封规范化以及接口不可用/冲突错误判定。
 */

/** 允许的收藏夹图标键值白名单。 */
export const B21_BOOKMARK_ICON_KEYS = [
  'bookmark',
  'sparkles',
  'code',
  'book',
  'heart',
  'folder'
] as const;

export type B21BookmarkIconKey = (typeof B21_BOOKMARK_ICON_KEYS)[number];

/** 单用户最多可创建的收藏夹数量上限。 */
export const B21_MAX_COLLECTIONS = 50;
/** 收藏夹名称最大 Unicode 码点数。 */
export const B21_MAX_NAME_CODE_POINTS = 40;
/** 收藏夹描述最大 Unicode 码点数。 */
export const B21_MAX_DESCRIPTION_CODE_POINTS = 160;
/** 收藏夹自定义排序权重允许范围。 */
export const B21_MIN_SORT_ORDER = -100000;
export const B21_MAX_SORT_ORDER = 100000;
/** 帖子修订历史默认与最大单页查询条数。 */
export const B21_DEFAULT_REVISIONS_LIMIT = 20;
export const B21_MAX_REVISIONS_LIMIT = 50;

/** 收藏夹 V2 协议实体模型；查询指定帖子所属收藏夹时附带 `contains_post`。 */
export interface V2BookmarkCollection {
  collection_id: number;
  name: string;
  description: string | null;
  icon_key: B21BookmarkIconKey;
  sort_order: number;
  item_count: number;
  contains_post?: boolean;
  created_at: string;
  updated_at: string;
}

export interface V2BookmarkCollectionInput {
  name?: string;
  description?: string | null;
  icon_key?: B21BookmarkIconKey;
  sort_order?: number;
}

export interface V2BookmarkCollectionItemState {
  post_id: number;
  collection_id: number;
  in_collection: boolean;
  is_bookmarked?: boolean;
}

/** 帖子单次历史编辑归档快照，按 `revision_no` 递增标识版本。 */
export interface V2PostRevision {
  revision_no: number;
  content: string | null;
  markdown: string | null;
  archived_at: string;
}

/** 修订历史列表响应元数据，采用 `next_before_revision_no` 向下游标翻页。 */
export interface V2PostRevisionsMeta {
  has_next?: boolean;
  next_before_revision_no?: number | null;
}

/** 前端规范化后的修订历史分页结果。 */
export interface V2PostRevisionsPage {
  items: V2PostRevision[];
  hasNext: boolean;
  nextBeforeRevisionNo: number | null;
}

/** 收藏夹筛选条件：全部书签、未归类书签，或指定收藏夹 ID。 */
export type B21BookmarkFilter = 'all' | 'unassigned' | number;

/** 收藏夹表单本地校验错误码，供 UI 映射本地化提示文案。 */
export type B21CollectionValidationErrorCode =
  | 'NAME_REQUIRED'
  | 'NAME_TOO_LONG'
  | 'DESCRIPTION_TOO_LONG'
  | 'CONTROL_CHARS'
  | 'INVALID_ICON'
  | 'INVALID_SORT_ORDER'
  | 'EMPTY_PATCH';

export type B21CollectionValidationResult =
  | { ok: true; value: V2BookmarkCollectionInput }
  | { ok: false; errorCode: B21CollectionValidationErrorCode };

export interface B21MyBookmarksCollectionQuery {
  [key: string]: string | number | undefined;
  page?: number;
  page_size?: number;
  collection_id?: number | 'unassigned';
}

export interface B21PostRevisionsQuery {
  [key: string]: number | undefined;
  limit: number;
  before_revision_no?: number;
}

/** 匹配需拦截的 ASCII 控制字符（0x00~0x1F 及 DEL 0x7F）。 */
// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_PATTERN = /[\x00-\x1F\x7F]/;

/** 解析运行时特性开关原始值，兼容布尔、字符串 `'true'`/`'1'` 及数值 `1`。 */
export function isB21BookmarksRevisionsEnabled(raw: unknown): boolean {
  return raw === true || raw === 'true' || raw === '1' || raw === 1;
}

/** 按 Unicode 码点（而非 UTF-16 码元）计算字符串长度，与后端字符数限制对齐。 */
export function countUnicodeCodePoints(value: string): number {
  return [...value].length;
}

/** 类型守卫：判断图标键是否在白名单 `B21_BOOKMARK_ICON_KEYS` 内。 */
export function isValidBookmarkIconKey(value: unknown): value is B21BookmarkIconKey {
  return typeof value === 'string' &&
    (B21_BOOKMARK_ICON_KEYS as readonly string[]).includes(value);
}

/**
 * 校验并规范化收藏夹创建/局部更新输入。
 * 规则：创建模式强制必填名称；更新模式禁止空补丁；名称与描述拒绝控制字符并按码点限长；
 * 空白描述自动归一化为 `null` 以清空后端字段；排序值须为 `[-100000, 100000]` 内的安全整数。
 */
export function validateBookmarkCollectionInput(
  input: V2BookmarkCollectionInput,
  mode: 'create' | 'update'
): B21CollectionValidationResult {
  const normalized: V2BookmarkCollectionInput = {};

  if (input.name !== undefined) {
    if (ASCII_CONTROL_PATTERN.test(input.name)) {
      return { ok: false, errorCode: 'CONTROL_CHARS' };
    }
    const trimmed = input.name.trim();
    const length = countUnicodeCodePoints(trimmed);
    if (length < 1) {
      return { ok: false, errorCode: 'NAME_REQUIRED' };
    }
    if (length > B21_MAX_NAME_CODE_POINTS) {
      return { ok: false, errorCode: 'NAME_TOO_LONG' };
    }
    normalized.name = trimmed;
  } else if (mode === 'create') {
    return { ok: false, errorCode: 'NAME_REQUIRED' };
  }

  if (input.description !== undefined) {
    if (input.description === null) {
      normalized.description = null;
    } else {
      if (ASCII_CONTROL_PATTERN.test(input.description)) {
        return { ok: false, errorCode: 'CONTROL_CHARS' };
      }
      const trimmed = input.description.trim();
      // 仅含空白的描述规范化为 null，避免存入无意义空串。
      if (!trimmed) {
        normalized.description = null;
      } else if (countUnicodeCodePoints(trimmed) > B21_MAX_DESCRIPTION_CODE_POINTS) {
        return { ok: false, errorCode: 'DESCRIPTION_TOO_LONG' };
      } else {
        normalized.description = trimmed;
      }
    }
  }

  if (input.icon_key !== undefined) {
    if (!isValidBookmarkIconKey(input.icon_key)) {
      return { ok: false, errorCode: 'INVALID_ICON' };
    }
    normalized.icon_key = input.icon_key;
  }

  if (input.sort_order !== undefined) {
    if (
      !Number.isSafeInteger(input.sort_order) ||
      input.sort_order < B21_MIN_SORT_ORDER ||
      input.sort_order > B21_MAX_SORT_ORDER
    ) {
      return { ok: false, errorCode: 'INVALID_SORT_ORDER' };
    }
    normalized.sort_order = input.sort_order;
  }

  // PATCH 局部更新至少需要包含一个有效变更字段。
  if (mode === 'update' && Object.keys(normalized).length === 0) {
    return { ok: false, errorCode: 'EMPTY_PATCH' };
  }

  return { ok: true, value: normalized };
}

/** 构造「我的书签」列表查询参数；`filter === 'all'` 或非法数值会被省略以回退默认查询。 */
export function buildMyBookmarksCollectionQuery(options: {
  page?: number;
  pageSize?: number;
  filter?: B21BookmarkFilter;
} = {}): B21MyBookmarksCollectionQuery {
  const query: B21MyBookmarksCollectionQuery = {};
  if (Number.isSafeInteger(options.page) && (options.page as number) >= 1) {
    query.page = options.page;
  }
  if (Number.isSafeInteger(options.pageSize) && (options.pageSize as number) >= 1) {
    query.page_size = options.pageSize;
  }
  if (options.filter === 'unassigned') {
    query.collection_id = 'unassigned';
  } else if (
    typeof options.filter === 'number' &&
    Number.isSafeInteger(options.filter) &&
    options.filter >= 1
  ) {
    query.collection_id = options.filter;
  }
  return query;
}

/** 构造帖子修订历史查询参数，将 `limit` 自动钳位到 `[1, 50]`（非法值回退默认 20）。 */
export function buildPostRevisionsQuery(options: {
  limit?: number;
  beforeRevisionNo?: number;
} = {}): B21PostRevisionsQuery {
  const rawLimit = options.limit;
  const limit = Number.isSafeInteger(rawLimit)
    ? Math.min(B21_MAX_REVISIONS_LIMIT, Math.max(1, rawLimit as number))
    : B21_DEFAULT_REVISIONS_LIMIT;
  const query: B21PostRevisionsQuery = { limit };
  if (
    Number.isSafeInteger(options.beforeRevisionNo) &&
    (options.beforeRevisionNo as number) >= 1
  ) {
    query.before_revision_no = options.beforeRevisionNo;
  }
  return query;
}

/**
 * 校验并规范化帖子修订历史分页响应。
 * 要求 `data` 中每项具备合法正整数 `revision_no` 与字符串 `archived_at`；
 * 仅当 `meta.has_next` 为真且 `next_before_revision_no` 为合法正整数时才标记 `hasNext = true`。
 */
export function normalizePostRevisionsEnvelope(response: {
  data?: unknown;
  meta?: V2PostRevisionsMeta | null;
} | null | undefined): V2PostRevisionsPage {
  if (!response || !Array.isArray(response.data)) {
    throw new Error('Invalid post revisions response');
  }
  const items: V2PostRevision[] = response.data.map(raw => {
    const item = raw as Record<string, unknown> | null | undefined;
    if (
      !item ||
      !Number.isSafeInteger(item.revision_no) ||
      (item.revision_no as number) < 1 ||
      typeof item.archived_at !== 'string'
    ) {
      throw new Error('Invalid post revision item');
    }
    return {
      revision_no: item.revision_no as number,
      content: typeof item.content === 'string' ? item.content : null,
      markdown: typeof item.markdown === 'string' ? item.markdown : null,
      archived_at: item.archived_at
    };
  });
  const nextRaw = response.meta?.next_before_revision_no;
  const nextBeforeRevisionNo =
    typeof nextRaw === 'number' && Number.isSafeInteger(nextRaw) && nextRaw >= 1
      ? nextRaw
      : null;
  return {
    items,
    hasNext: Boolean(response.meta?.has_next) && nextBeforeRevisionNo !== null,
    nextBeforeRevisionNo
  };
}

/** 从 `$fetch` / 业务异常对象中兼容提取 HTTP 状态码与 V2 业务错误码。 */
export function readB21ApiErrorCode(error: unknown): {
  statusCode?: number;
  code?: number;
} {
  if (!error || typeof error !== 'object') return {};
  const err = error as {
    statusCode?: unknown;
    code?: unknown;
    data?: unknown;
    response?: { status?: unknown; _data?: unknown };
  };
  const statusCode =
    typeof err.statusCode === 'number'
      ? err.statusCode
      : typeof err.response?.status === 'number'
        ? err.response.status
        : undefined;
  const payload = (err.data ?? err.response?._data) as { code?: unknown } | undefined;
  const code =
    typeof payload?.code === 'number'
      ? payload.code
      : typeof err.code === 'number'
        ? err.code
        : undefined;
  return { statusCode, code };
}

/** 判断异常是否表示 B2.1 端点不可用或特性未启用（404/40401/503/50301），供界面优雅降级。 */
export function isB21UnavailableError(error: unknown): boolean {
  const { statusCode, code } = readB21ApiErrorCode(error);
  return statusCode === 404 || code === 40401 || statusCode === 503 || code === 50301;
}

/** 判断异常是否属于资源冲突错误（409/40901，如收藏夹重名或超限冲突）。 */
export function isB21ConflictError(error: unknown): boolean {
  const { statusCode, code } = readB21ApiErrorCode(error);
  return statusCode === 409 || code === 40901;
}
