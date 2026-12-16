/**
 * 收藏夹管理服务（v2）。
 * 提供收藏夹的列表查询、创建、局部更新、删除及底层并发原语（事务包装、用户级行锁、写开关和 ID 校验）。
 * 写路径均在 `n_users` 行锁保护的显式事务中串行化执行，严格保障每用户最多 50 个收藏夹、
 * 同用户下名称唯一以及受控写开关（`NEKO_BOOKMARK_COLLECTION_WRITES`）等不变量。
 */
import { getHeader, getQuery, setResponseHeader, type H3Event } from 'h3';
import type oracledb from 'oracledb';
import { bookmarkCollectionSql as sql } from './bookmark-collection-sql';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { readBoundedBody } from '~/server/utils/bounded-body';
import { requireFeatureSchema } from '~/server/database/readiness';
import {
  v2Auth,
  v2BadRequest,
  v2Boolean,
  v2Conflict,
  v2Count,
  v2DateString,
  v2Execute,
  v2NotFound,
  v2Null,
  v2Number,
  v2Ok,
  v2One,
  v2Record,
  v2Rows,
  v2ServerError,
  v2String
} from '~/server/utils/v2';

/** 单用户允许创建的收藏夹上限。 */
const maxCollections = 50;
/** 收藏夹特性在 Schema 就绪检查中的标识。 */
const feature = 'bookmark-collections' as SchemaFeature;
/** 允许使用的收藏夹图标标识白名单。 */
const ALLOWED_ICONS = new Set(['bookmark','sparkles','code','book','heart','folder']);
/** 创建/更新接口请求体允许的顶层字段白名单，拒绝未知字段透传。 */
const ALLOWED_BODY_KEYS = new Set(['name', 'description', 'icon_key', 'sort_order']);
/** 检测名称中是否包含 ASCII 控制字符（0x00-0x1F 及 0x7F）。 */
const HAS_NAME_CTRL = /[\u0000-\u001F\u007F]/;
const MIN_SORT_ORDER = -100000;
const MAX_SORT_ORDER = 100000;

/** 对外返回的收藏夹数据 DTO。 */
export interface V2BookmarkCollectionDto {
  collection_id: number;
  name: string;
  description: string | null;
  icon_key: string;
  sort_order: number;
  item_count: number;
  /** 仅在列表接口携带 `post_id` 时返回，标识该收藏夹是否包含指定帖子。 */
  contains_post?: boolean;
  created_at: string;
  updated_at: string;
}

/** 标记收藏夹接口响应禁止缓存。 */
function setNoStore(event: H3Event): void {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
}

/** 按 Unicode 码点统计字符串长度，避免 emoji 等代理对被按两个 UTF-16 单元计算。 */
function codePointLength(value: string): number {
  return [...value].length;
}

/**
 * 严格解析十进制正整数字符串为 JS 安全整数；供路径参数和查询参数复用。
 */
export function parsePositiveSafeId(raw: unknown, field: string): number {
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw)) {
    v2BadRequest(`${field} 参数错误`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    v2BadRequest(`${field} 参数错误`);
  }
  return value;
}

/** 校验并裁剪收藏夹名称：去首尾空白后长度 1~40 码点且不含控制字符。 */
function validateName(raw: unknown): string {
  if (typeof raw !== 'string') v2BadRequest('name 必须是字符串');
  const trimmed = raw.trim();
  const len = codePointLength(trimmed);
  if (len < 1 || len > 40 || HAS_NAME_CTRL.test(trimmed)) {
    v2BadRequest('name 长度需在 1 至 40 个字符之间且不能包含控制字符');
  }
  return trimmed;
}

/** 校验并规范化收藏夹描述：允许 `null` 或空串清零，非空时最长 160 码点。 */
function validateDescription(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') v2BadRequest('description 必须是字符串');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (codePointLength(trimmed) > 160) {
    v2BadRequest('description 长度不能超过 160 个字符');
  }
  return trimmed;
}

/** 校验图标标识是否在预置白名单内。 */
function validateIconKey(raw: unknown): string {
  if (typeof raw !== 'string' || !ALLOWED_ICONS.has(raw)) {
    v2BadRequest('icon_key 参数错误');
  }
  return raw;
}

/** 校验排序权重为限定范围内的安全整数。 */
function validateSortOrder(raw: unknown): number {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    raw < MIN_SORT_ORDER ||
    raw > MAX_SORT_ORDER
  ) {
    v2BadRequest('sort_order 必须是有效整数');
  }
  return raw;
}

/** 校验请求体不包含白名单之外的字段，并返回实际出现的键列表。 */
function assertKnownKeys(body: Record<string, unknown>): string[] {
  const keys = Object.keys(body);
  for (const key of keys) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      v2BadRequest('不支持的收藏夹字段');
    }
  }
  return keys;
}

/**
 * 读取并严格解析收藏夹 JSON 请求体。
 * 强制校验 `application/json` 类型、16 KiB 上限及无损 UTF-8 解码，防止畸形载荷或超大请求体。
 */
async function readCollectionBody(event: H3Event): Promise<Record<string, unknown>> {
  if (getHeader(event, 'content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    v2BadRequest('请求体必须是 JSON 对象');
  }
  try {
    const bytes = await readBoundedBody(event.node.req, 16 * 1024);
    const input: unknown = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
    return v2Record(input);
  } catch {
    v2BadRequest('请求体必须是 JSON 对象');
  }
}

/** 判断 Oracle 异常是否为唯一约束冲突（ORA-00001）。 */
function isOracleUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { errorNum?: unknown; code?: unknown; message?: unknown };
  if (err.errorNum === 1 || err.code === 'ORA-00001') return true;
  return typeof err.message === 'string' && err.message.includes('ORA-00001');
}

/** 将数据库收藏夹行映射为对外 DTO，并校验时间戳字段完整。 */
function mapCollection(
  row: Record<string, unknown>,
  includeContainsPost = false
): V2BookmarkCollectionDto {
  const descriptionRaw = row.DESCRIPTION;
  const description =
    descriptionRaw === null || descriptionRaw === undefined
      ? null
      : v2String(descriptionRaw) || null;
  const createdAt = v2DateString(row.CREATED_AT);
  const updatedAt = v2DateString(row.UPDATED_AT);
  if (!createdAt || !updatedAt) v2ServerError();

  return {
    collection_id: v2Number(row.COLLECTION_ID),
    name: v2String(row.NAME),
    description,
    icon_key: v2String(row.ICON_KEY, 'bookmark'),
    sort_order: v2Number(row.SORT_ORDER),
    item_count: v2Number(row.ITEM_COUNT),
    ...(includeContainsPost ? { contains_post: v2Boolean(row.CONTAINS_POST) } : {}),
    created_at: createdAt,
    updated_at: updatedAt
  };
}

/**
 * 收藏夹相关写操作的共享显式事务包装。
 * 成功提交，异常时尽力回滚并保持原始业务/数据库错误优先传播。
 */
export async function inBookmarkTransaction<T>(
  connection: oracledb.Connection,
  work: () => Promise<T>
): Promise<T> {
  try {
    const result = await work();
    await connection.commit();
    return result;
  } catch (error) {
    try {
      await connection.rollback();
    } catch {
      // Ignore secondary rollback failure; original error takes precedence.
    }
    throw error;
  }
}

/**
 * 获取当前登录用户的收藏夹列表。
 * 若传入可选查询参数 `post_id`，则在每条结果中附加 `contains_post` 标志。
 */
export async function v2ListBookmarkCollections(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2BookmarkCollectionDto[]>> {
  setNoStore(event);
  const auth = v2Auth(event);
  const rawPostId = getQuery(event).post_id;
  const postId = rawPostId === undefined ? null : parsePositiveSafeId(rawPostId, 'post_id');
  await requireFeatureSchema(connection, feature);
  const rows =
    postId === null
      ? await v2Rows(connection, sql.list, { user_id: auth.userId })
      : await v2Rows(connection, sql.listWithPost, {
          user_id: auth.userId,
          post_id: postId
        });
  return v2Ok(rows.map(row => mapCollection(row, postId !== null)));
}

/**
 * 创建新收藏夹。
 * 先在无锁阶段完成字段校验、Schema 就绪检查与写开关校验，再于用户行锁事务内校验数量配额与重名并写入。
 */
export async function v2CreateBookmarkCollection(
  event: H3Event,
  connection: oracledb.Connection
): Promise<V2Response<V2BookmarkCollectionDto>> {
  setNoStore(event);
  const auth = v2Auth(event);
  const body = await readCollectionBody(event);
  assertKnownKeys(body);
  if (!Object.prototype.hasOwnProperty.call(body, 'name')) {
    v2BadRequest('name 不能为空');
  }
  const name = validateName(body.name);
  const description =
    body.description === undefined ? null : validateDescription(body.description);
  const iconKey =
    body.icon_key === undefined ? 'bookmark' : validateIconKey(body.icon_key);
  const sortOrder =
    body.sort_order === undefined ? 0 : validateSortOrder(body.sort_order);

  await requireFeatureSchema(connection, feature);

  requireBookmarkCollectionWrites();
  const created = await inBookmarkTransaction(connection, async () => {
    // 锁定用户行，避免并发创建绕过 50 个配额或产生重名竞态
    await lockBookmarkOwner(connection, auth.userId);

    const total = await v2Count(connection, sql.countOwned, { user_id: auth.userId });
    if (total >= maxCollections) {
      v2Conflict(`最多只能创建 ${maxCollections} 个收藏夹`);
    }

    const duplicate = await v2One(connection, sql.findByName, {
      user_id: auth.userId,
      name
    });
    if (duplicate) {
      v2Conflict('收藏夹名称已存在');
    }

    const nextRow = await v2One(connection, sql.nextId);
    const collectionId = v2Number(nextRow?.ID);
    if (!Number.isSafeInteger(collectionId) || collectionId < 1) {
      v2ServerError();
    }

    try {
      await v2Execute(
        connection,
        sql.insert,
        {
          collection_id: collectionId,
          user_id: auth.userId,
          name,
          description,
          icon_key: iconKey,
          sort_order: sortOrder
        },
        false
      );
    } catch (error) {
      // 唯一约束兜底：二次确认是否为同名冲突，若是返回 409，否则视为序列/主键异常返回 503
      if (isOracleUniqueViolation(error)) {
        if (await v2One(connection, sql.findByName, {user_id:auth.userId, name})) {
          v2Conflict('收藏夹名称已存在');
        }
        v2ServiceUnavailable();
      }
      throw error;
    }

    const row = await v2One(connection, sql.readOne, {
      collection_id: collectionId,
      user_id: auth.userId
    });
    if (!row) v2ServerError();
    return mapCollection(row);
  });

  return v2Ok(created, 'bookmark collection created');
}

/**
 * 局部更新指定收藏夹的名称、描述、图标或排序权重。
 * 事务内按“用户行 -> 目标收藏夹行”顺序加锁，仅在名称实际变化时执行查重。
 */
export async function v2UpdateBookmarkCollection(
  event: H3Event,
  connection: oracledb.Connection,
  collectionId: number
): Promise<V2Response<V2BookmarkCollectionDto>> {
  setNoStore(event);
  const auth = v2Auth(event);
  const body = await readCollectionBody(event);
  const keys = assertKnownKeys(body);
  if (keys.length === 0) {
    v2BadRequest('至少需要提供一个更新字段');
  }

  // 仅校验请求体中显式出现的字段，未传入字段保留 undefined 以便沿用数据库原值
  const nextName = Object.prototype.hasOwnProperty.call(body, 'name')
    ? validateName(body.name)
    : undefined;
  const nextDescription = Object.prototype.hasOwnProperty.call(body, 'description')
    ? validateDescription(body.description)
    : undefined;
  const nextIconKey = Object.prototype.hasOwnProperty.call(body, 'icon_key')
    ? validateIconKey(body.icon_key)
    : undefined;
  const nextSortOrder = Object.prototype.hasOwnProperty.call(body, 'sort_order')
    ? validateSortOrder(body.sort_order)
    : undefined;

  await requireFeatureSchema(connection, feature);

  requireBookmarkCollectionWrites();
  const updated = await inBookmarkTransaction(connection, async () => {
    await lockBookmarkOwner(connection, auth.userId);

    const current = await v2One(connection, sql.lockOwned, {
      collection_id: collectionId,
      user_id: auth.userId
    });
    if (!current) v2NotFound('收藏夹不存在');

    const currentName = v2String(current.NAME);
    const currentDescription =
      current.DESCRIPTION === null || current.DESCRIPTION === undefined
        ? null
        : v2String(current.DESCRIPTION) || null;
    const currentIconKey = v2String(current.ICON_KEY, 'bookmark');
    const currentSortOrder = v2Number(current.SORT_ORDER);

    // 合并更新值与现有值（注意 description 允许显式传入 null 清空）
    const finalName = nextName ?? currentName;
    const finalDescription =
      nextDescription === undefined ? currentDescription : nextDescription;
    const finalIconKey = nextIconKey ?? currentIconKey;
    const finalSortOrder = nextSortOrder ?? currentSortOrder;

    if (finalName !== currentName) {
      const duplicate = await v2One(connection, sql.findByName, {
        user_id: auth.userId,
        name: finalName
      });
      if (duplicate) v2Conflict('收藏夹名称已存在');
    }

    try {
      await v2Execute(
        connection,
        sql.update,
        {
          collection_id: collectionId,
          user_id: auth.userId,
          name: finalName,
          description: finalDescription,
          icon_key: finalIconKey,
          sort_order: finalSortOrder
        },
        false
      );
    } catch (error) {
      if (isOracleUniqueViolation(error)) {
        v2Conflict('收藏夹名称已存在');
      }
      throw error;
    }

    const row = await v2One(connection, sql.readOne, {
      collection_id: collectionId,
      user_id: auth.userId
    });
    if (!row) v2NotFound('收藏夹不存在');
    return mapCollection(row);
  });

  return v2Ok(updated, 'bookmark collection updated');
}

/**
 * 删除当前用户拥有的指定收藏夹；若收藏夹不存在或不属于当前用户则返回 404。
 */
export async function v2DeleteBookmarkCollection(
  event: H3Event,
  connection: oracledb.Connection,
  collectionId: number
): Promise<V2Response<null>> {
  setNoStore(event);
  const auth = v2Auth(event);
  await requireFeatureSchema(connection, feature);

  requireBookmarkCollectionWrites();
  await inBookmarkTransaction(connection, async () => {
    await lockBookmarkOwner(connection, auth.userId);

    const deleted = await v2Execute(
      connection,
      sql.deleteOwned,
      {
        collection_id: collectionId,
        user_id: auth.userId
      },
      false
    );
    if (deleted === 0) v2NotFound('收藏夹不存在');
  });

  return v2Null('bookmark collection deleted');
}


/**
 * 对活跃用户行加 `FOR UPDATE` 悲观锁，确保收藏夹及条目写操作按用户串行化。
 * 若账号不存在或已停用则抛出 404。
 */
export async function lockBookmarkOwner(connection: oracledb.Connection, userId: number): Promise<void> {
  if (!await v2One(connection, sql.owner, {user_id:userId})) v2NotFound('账号不存在');
}

/**
 * 校验收藏夹写开关环境变量是否开启；未开启时统一返回 503 阻止写入。
 */
export function requireBookmarkCollectionWrites(): void {
  if (process.env.NEKO_BOOKMARK_COLLECTION_WRITES !== '1') v2ServiceUnavailable();
}
