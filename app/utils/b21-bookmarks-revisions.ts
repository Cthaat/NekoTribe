export const B21_BOOKMARK_ICON_KEYS = [
  'bookmark',
  'sparkles',
  'code',
  'book',
  'heart',
  'folder'
] as const;

export type B21BookmarkIconKey = (typeof B21_BOOKMARK_ICON_KEYS)[number];

export const B21_MAX_COLLECTIONS = 50;
export const B21_MAX_NAME_CODE_POINTS = 40;
export const B21_MAX_DESCRIPTION_CODE_POINTS = 160;
export const B21_MIN_SORT_ORDER = -100000;
export const B21_MAX_SORT_ORDER = 100000;
export const B21_DEFAULT_REVISIONS_LIMIT = 20;
export const B21_MAX_REVISIONS_LIMIT = 50;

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

export interface V2PostRevision {
  revision_no: number;
  content: string | null;
  markdown: string | null;
  archived_at: string;
}

export interface V2PostRevisionsMeta {
  has_next?: boolean;
  next_before_revision_no?: number | null;
}

export interface V2PostRevisionsPage {
  items: V2PostRevision[];
  hasNext: boolean;
  nextBeforeRevisionNo: number | null;
}

export type B21BookmarkFilter = 'all' | 'unassigned' | number;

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

// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_PATTERN = /[\x00-\x1F\x7F]/;

export function isB21BookmarksRevisionsEnabled(raw: unknown): boolean {
  return raw === true || raw === 'true' || raw === '1' || raw === 1;
}

export function countUnicodeCodePoints(value: string): number {
  return [...value].length;
}

export function isValidBookmarkIconKey(value: unknown): value is B21BookmarkIconKey {
  return typeof value === 'string' &&
    (B21_BOOKMARK_ICON_KEYS as readonly string[]).includes(value);
}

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

  if (mode === 'update' && Object.keys(normalized).length === 0) {
    return { ok: false, errorCode: 'EMPTY_PATCH' };
  }

  return { ok: true, value: normalized };
}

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

export function isB21UnavailableError(error: unknown): boolean {
  const { statusCode, code } = readB21ApiErrorCode(error);
  return statusCode === 404 || code === 40401 || statusCode === 503 || code === 50301;
}

export function isB21ConflictError(error: unknown): boolean {
  const { statusCode, code } = readB21ApiErrorCode(error);
  return statusCode === 409 || code === 40901;
}
