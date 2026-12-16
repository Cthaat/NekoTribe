// 群组知识库文档 CRUD 服务（受 B23 翻译/知识库草稿特性开关保护）。
// 职责：面向群主提供知识文档列表（键集分页）、详情、创建、乐观锁更新与删除接口。
// 关键不变量：
// 1. 写操作严格遵循“群组行锁 -> 成员行锁 -> 文档版本行锁”顺序，与群主转让/解散流程完全一致，防止死锁；
// 2. 在持锁前后及提交前反复复核访问会话仍处于活跃状态，阻断会话吊销窗口期的 TOCTOU 越权写入；
// 3. 更新/删除依赖 `revision` 乐观锁防并发覆盖，所有非预期数据库异常收敛为 503 且通过 `sendB23Error` 格式化响应。

import { defineEventHandler, getHeader, getRequestURL, getRouterParam, isError, setResponseHeader, type H3Event } from 'h3';
import oracledb from 'oracledb';
import { requireGroupKnowledgeDocsSchema } from '~/server/database/readiness';
import { hasTooManyAiBodyMembers } from '~/server/services/ai/knowledge-search-body';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { readActiveSession, type AccessSessionClaims } from '~/server/utils/auth-session';
import { sendB23Error } from '~/server/utils/b23-http';
import { readBoundedBody } from '~/server/utils/bounded-body';
import { groupDocsDraftEnabled, groupDocsDraftPath, groupDocDraftPath } from '~/server/utils/translation-draft';
import { v2Auth, v2BadRequest, v2Conflict, v2Connection, v2Forbidden, v2NextId, v2NotFound, v2Ok, v2One, v2Unauthorized } from '~/server/utils/v2';
import { groupMembershipLockSql, groupMembershipReadSql } from './group-membership-lock';

/** 允许的最大安全标识/版本号（15 位十进制，与 Oracle NUMBER(15) 精度及正则对齐）。 */
const maximumId = 999999999999999;
const integerToken = /^[1-9][0-9]{0,14}$/;
const utcFormat = 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"';
/** 统一显式事务选项：对象行格式且关闭自动提交。 */
const opts = { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: false };
const docColumns = `doc_id, group_id, title, revision,
  TO_CHAR(created_at,'${utcFormat}') AS created_at, TO_CHAR(updated_at,'${utcFormat}') AS updated_at`;
const byId = 'FROM n_group_knowledge_docs WHERE group_id=:group_id AND doc_id=:doc_id';
/** 联合查询群组公开性与当前调用者的成员角色/状态，用于判定 404（隐藏私密群）还是 403（非群主）。 */
const groupAudience = `SELECT g.owner_id, g.privacy, m.role, m.status
  FROM n_groups g LEFT JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:user_id
  WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0`;

/** 知识库文档支持的五类操作。 */
type Operation = 'list' | 'detail' | 'create' | 'update' | 'remove';
/** 联合定位键：文档始终归属于特定群组，避免跨群组 ID 越权操作。 */
type Locator = { group_id: number; doc_id: number };
/** Oracle 文档元数据行结构。 */
interface MetadataRow {
  DOC_ID: number;
  GROUP_ID: number;
  REVISION: number;
  TITLE: string;
  CREATED_AT: string;
  UPDATED_AT: string;
}

/** 校验正安全整数且不超过 15 位上限。 */
function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximumId;
}

/** 严格解析 1~15 位无前导零正整数字符串参数。 */
function decimal(value: string | null | undefined): number {
  if (!value || !integerToken.test(value)) v2BadRequest();
  return Number(value);
}

/**
 * 校验文档标题或正文文本：必须为良构 UTF-16 字符串（无孤立代理项）、至少含一个非空白字符，
 * 且 UTF-8 编码后字节数不超过 `maximumBytes`。
 */
function checkedText(value: unknown, maximumBytes: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && /[^\p{White_Space}]/u.test(value) &&
    Buffer.byteLength(value, 'utf8') <= maximumBytes;
}

/** 校验请求查询参数仅包含白名单键且无重复键（借助 `Set.delete` 一次性消耗）。 */
function query(event: H3Event, keys: string[]) {
  const params = getRequestURL(event).searchParams;
  const available = new Set(keys);
  for (const key of params.keys()) if (!available.delete(key)) v2BadRequest();
  return params;
}

/**
 * 严格读取并解析写接口 JSON 请求体（最大 400KB）：
 * - 强制 `Content-Type: application/json` 与无 BOM 严格 UTF-8 解码；
 * - 通过 JSON.parse reviver 的 `info.source` 校验 `revision` 原始字面量为规范正整数（拒绝 `1.0`、`1e2` 等形式）；
 * - 通过 `hasTooManyAiBodyMembers` 拦截含重复键或过多成员的恶意 JSON 载荷。
 */
async function docBody(event: H3Event): Promise<Record<string, unknown>> {
  try {
    if (getHeader(event, 'Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') v2BadRequest();
    const bytes = await readBoundedBody(event.node.req, 400000);
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(raw, (key: string, field: unknown, info?: { source?: string }) => {
      // 核对 revision 的 JSON 源码字面量，防止科学计数法/浮点等价表示绕过整数校验
      if (key === 'revision' && (typeof field !== 'number' || !integerToken.test(info?.source ?? ''))) v2BadRequest();
      return field;
    });
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        hasTooManyAiBodyMembers(raw, Object.keys(value).length)) v2BadRequest();
    return value as Record<string, unknown>;
  } catch {
    v2BadRequest();
  }
}

/**
 * 按操作类型校验创建/更新载荷：
 * - 禁止未知字段；`title` 上限 256 字节，`content` 上限 64KB；
 * - `create` 必须同时提供 `title` 与 `content`；`update` 必须提供有效 `revision` 且至少修改标题或正文之一。
 */
async function parseWrite(event: H3Event, operation: 'create' | 'update') {
  const body = await docBody(event);
  if (Object.keys(body).some(key => key !== 'content' && key !== 'title' &&
      !(operation === 'update' && key === 'revision'))) v2BadRequest();
  const { title, content, revision } = body;
  const hasTitle = Object.hasOwn(body, 'title');
  const hasContent = Object.hasOwn(body, 'content');
  if ((hasTitle && !checkedText(title, 256)) || (hasContent && !checkedText(content, 65536))) v2BadRequest();
  if (operation === 'create' ? !hasTitle || !hasContent : !validId(revision) || (!hasTitle && !hasContent)) v2BadRequest();
  return { title: typeof title === 'string' ? title : null, content: typeof content === 'string' ? content : null,
    revision: typeof revision === 'number' ? revision : null };
}

/**
 * 将数据库元数据行映射为响应对象，并校验落库数据完整性（异常行触发 503 防止输出脏数据）。
 */
function metadata(row: MetadataRow) {
  const { DOC_ID: id, GROUP_ID: groupId, REVISION: revision, TITLE: title, CREATED_AT: createdAt, UPDATED_AT: updatedAt } = row;
  if (!validId(id) || !validId(groupId) || !validId(revision) || !checkedText(title, 256) ||
      typeof createdAt !== 'string' || typeof updatedAt !== 'string') v2ServiceUnavailable();
  return { doc_id: id, group_id: groupId, title, revision, created_at: createdAt, updated_at: updatedAt };
}

/**
 * 读取单篇知识库文档（含 CLOB 正文）。
 * 兼容驱动程序直接返回字符串或 Oracle `Lob` 流两种情形；读取 Lob 前校验类型与字符长度上限（64KB），
 * 并在 `finally` 中可靠关闭 Lob 避免服务端游标/临时 LOB 泄漏。
 */
async function readDocument(connection: oracledb.Connection, locate: Locator, missing: () => never = v2NotFound) {
  const { rows } = await connection.execute<MetadataRow & { CONTENT: oracledb.Lob | string }>(
    'SELECT ' + docColumns + ', content ' + byId, locate, opts);
  const row = rows?.[0];
  if (!row) missing();
  const data = metadata(row);
  const { CONTENT: value } = row;
  if (typeof value === 'string') {
    if (!checkedText(value, 65536)) v2ServiceUnavailable();
    return { ...data, content: value };
  }
  if (!value) v2ServiceUnavailable();
  try {
    // 预检 CLOB 类型与长度，避免超大异常 LOB 在 getData() 时耗尽内存
    if (value.type !== oracledb.DB_TYPE_CLOB || !Number.isSafeInteger(value.length) ||
        value.length < 1 || value.length > 65536) v2ServiceUnavailable();
    const content = await value.getData();
    if (!checkedText(content, 65536)) v2ServiceUnavailable();
    return { ...data, content };
  } finally {
    if (!value.destroyed) await value.close();
  }
}

/**
 * 按 `doc_id DESC` 键集分页查询群组知识文档元数据列表（不含 CLOB 正文）。
 * 通过查询 `limit + 1` 行判断 `has_next` 并生成 `next_before_id` 游标。
 */
async function documentList(connection: oracledb.Connection, groupId: number, before: number | null, limit: number) {
  const { rows } = await connection.execute<MetadataRow>(`SELECT * FROM (
    SELECT ${docColumns} FROM n_group_knowledge_docs WHERE group_id=:group_id
      AND (:before_id IS NULL OR doc_id<:before_id) ORDER BY doc_id DESC
  ) WHERE ROWNUM<=:sample_size ORDER BY doc_id DESC`, {
    group_id: groupId, before_id: { type: oracledb.NUMBER, val: before }, sample_size: limit + 1
  }, opts);
  if (!rows || rows.length > limit + 1) v2ServiceUnavailable();
  const data = rows.slice(0, limit).map(metadata);
  const hasNext = rows.length > limit;
  return { ...v2Ok(data), meta: { has_next: hasNext, next_before_id: hasNext ? data.at(-1)?.doc_id ?? null : null } };
}

/** 复核当前访问令牌对应的数据库会话仍未被吊销或过期，否则抛出 401。 */
async function requireSession(connection: oracledb.Connection, claims: AccessSessionClaims) {
  if (!await readActiveSession(connection, claims)) v2Unauthorized();
}

/**
 * 校验当前用户为目标群组的活跃群主（`owner`）。
 * - 写操作下依次锁定 `n_groups` 与 `n_group_members` 并在每次获锁后复核会话，防止并发群主转让、群组解散或登出竞态；
 * - 若群组非公开且调用者不是该群活跃/禁言成员，返回 404 以隐藏私密群组存在性；否则非群主返回 403。
 */
async function requireOwner(connection: oracledb.Connection, groupId: number, claims: AccessSessionClaims, write: boolean) {
  const binds = { group_id: groupId, user_id: claims.userId };
  if (write) {
    // 严格按“先群组、后成员”顺序加排他锁，与转让/解散操作保持一致避免死锁
    const group = await v2One(connection, groupMembershipLockSql, { group_id: groupId });
    await requireSession(connection, claims);
    if (!group || group.IS_ACTIVE !== 1 || group.IS_DELETED !== 0) v2NotFound();
    await v2One(connection, groupMembershipReadSql, binds);
    // Transfer and dissolution take the same group then membership locks.
    await requireSession(connection, claims);
  }
  const audience = await v2One(connection, groupAudience, binds);
  // 私密群组对非成员统一伪装为 404，防止探测私密群组 ID
  if (!audience || (audience.PRIVACY !== 'public' &&
      audience.STATUS !== 'active' && audience.STATUS !== 'muted')) v2NotFound();
  if (audience.OWNER_ID !== claims.userId || audience.ROLE !== 'owner' || audience.STATUS !== 'active') v2Forbidden();
}

/**
 * 在当前事务内新建一篇初始版本为 `revision = 1` 的知识文档，写入后回读完整记录返回。
 */
async function createDoc(
  connection: oracledb.Connection, groupId: number, changes: Awaited<ReturnType<typeof parseWrite>>
) {
  const { title, content } = changes;
  if (title === null || content === null) v2BadRequest();
  const docId = await v2NextId(connection, 'seq_group_knowledge_docs');
  if (!validId(docId)) v2ServiceUnavailable();
  // 先取统一 UTC 时间戳，确保新文档的 created_at 与 updated_at 精确一致
  const row = await v2One(connection, `SELECT TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP),'${utcFormat}') AS stamp FROM dual`);
  if (typeof row?.STAMP !== 'string') v2ServiceUnavailable();
  const locator = { group_id: groupId, doc_id: docId };
  const result = await connection.execute(`INSERT INTO n_group_knowledge_docs
    (group_id, doc_id, title, content, revision, created_at, updated_at)
    VALUES (:group_id,:doc_id,:title,:content,1,TO_TIMESTAMP(:stamp,'${utcFormat}'),TO_TIMESTAMP(:stamp,'${utcFormat}'))`,
    { ...locator, title, content: { type: oracledb.CLOB, val: content }, stamp: row.STAMP }, opts);
  if (result.rowsAffected !== 1) v2ServiceUnavailable();
  return v2Ok(await readDocument(connection, locator, v2ServiceUnavailable));
}

/**
 * 锁定目标文档行（`FOR UPDATE`）并校验调用方传入的乐观锁版本号 `revision`。
 * 文档不存在返回 404，版本不匹配返回 409 提示并发冲突。
 */
async function lockRevision(
  connection: oracledb.Connection, locate: Locator, revision: number, claims: AccessSessionClaims
) {
  const row = await v2One(connection, 'SELECT revision ' + byId + ' FOR UPDATE', locate);
  await requireSession(connection, claims);
  if (!row) v2NotFound();
  if (!validId(row.REVISION)) v2ServiceUnavailable();
  if (row.REVISION !== revision) v2Conflict('文档版本冲突');
}

/**
 * 按提供的字段部分更新文档标题/正文，执行 `WHERE revision=:revision` CAS 更新并递增版本号，
 * 更新后回读完整文档；若版本号已达 15 位上限返回 409。
 */
async function updateDoc(connection: oracledb.Connection, locate: Locator, revision: number,
  changes: Awaited<ReturnType<typeof parseWrite>>
) {
  if (revision === maximumId) v2Conflict('文档版本已达上限');
  const { title, content } = changes;
  const updates = [
    ...(title === null ? [] : ['title=:title']),
    ...(content === null ? [] : ['content=:content']),
    'revision=revision+1',
    'updated_at=CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS TIMESTAMP(6))'
  ];
  const result = await connection.execute(
    'UPDATE n_group_knowledge_docs SET ' + updates.join(', ') + ' WHERE group_id=:group_id AND doc_id=:doc_id AND revision=:revision',
    { ...locate, revision, ...(title === null ? {} : { title }),
      ...(content === null ? {} : { content: { type: oracledb.CLOB, val: content } }) }, opts);
  if (result.rowsAffected !== 1) v2ServiceUnavailable();
  return v2Ok(await readDocument(connection, locate, v2ServiceUnavailable));
}

/**
 * 按 `revision` 条件原子删除目标知识文档，返回被删除的 `doc_id`。
 */
async function removeDoc(connection: oracledb.Connection, locate: Locator, revision: number) {
  const result = await connection.execute('DELETE ' + byId + ' AND revision=:revision', { ...locate, revision }, opts);
  if (result.rowsAffected !== 1) v2ServiceUnavailable();
  return v2Ok({ doc_id: locate.doc_id });
}

/**
 * 知识库文档请求核心执行器：
 * 负责访问令牌校验、路由与查询参数解析、数据库连接与事务隔离（读操作开启只读事务，写操作串行加锁）、
 * 表结构就绪检查、业务派发、提交前最终会话复核及统一的错误回滚与连接回收策略。
 */
async function run(event: H3Event, operation: Operation) {
  const { userId, sessionId, jti, type } = v2Auth(event);
  // 知识库接口强制要求绑定会话的 access 令牌，便于实时吊销检查
  if (type !== 'access' || !sessionId || !jti) v2Unauthorized();
  const claims = { userId, sessionId, jti };
  const groupId = decimal(getRouterParam(event, 'id'));
  const item = operation !== 'list' && operation !== 'create';
  const docId = item ? decimal(getRouterParam(event, 'doc_id')) : 0;
  const params = query(event, operation === 'list' ? ['before_id', 'limit'] : operation === 'remove' ? ['revision'] : []);
  const limit = params.has('limit') ? decimal(params.get('limit')) : 20;
  if (limit > 50) v2BadRequest();
  const before = params.has('before_id') ? decimal(params.get('before_id')) : null;
  const changes = operation === 'update' || operation === 'create' ? await parseWrite(event, operation) : null;
  const revision = operation === 'remove' ? decimal(params.get('revision')) : changes?.revision ?? null;
  const write = operation !== 'list' && operation !== 'detail';
  const locate = { group_id: groupId, doc_id: docId };
  const connection = await v2Connection(event).catch(() => v2ServiceUnavailable());
  let committed = false;
  try {
    // 读操作开启只读事务快照，确保鉴权与文档读取看到一致视图
    if (!write) await connection.execute('SET TRANSACTION READ ONLY');
    await requireSession(connection, claims);
    await requireOwner(connection, groupId, claims, write);
    await requireGroupKnowledgeDocsSchema(connection);
    // 更新与删除前必须锁定文档行校验版本；创建前再复核一次会话有效性
    if ((operation === 'update' || operation === 'remove') && revision !== null) {
      await lockRevision(connection, locate, revision, claims);
    } else if (write) {
      await requireSession(connection, claims);
    }
    let result;
    if (operation === 'list') result = await documentList(connection, groupId, before, limit);
    else if (operation === 'detail') result = v2Ok(await readDocument(connection, locate));
    else if (operation === 'create' && changes) result = await createDoc(connection, groupId, changes);
    else if (operation === 'update' && changes && revision !== null) result = await updateDoc(connection, locate, revision, changes);
    else if (operation === 'remove' && revision !== null) result = await removeDoc(connection, locate, revision);
    else v2ServiceUnavailable();
    // 写操作提交前做最后一次会话存活确认，消除执行期被强制登出的窗口
    if (write) await requireSession(connection, claims);
    await connection.commit();
    committed = true;
    return result;
  } catch (error) {
    try { await connection.rollback(); } catch { /* Preserve the original outcome. */ }
    // 仅透传明确的客户端业务错误码，其余数据库/内部故障统一收敛为 503
    if (isError(error) && [400, 401, 403, 404, 409].includes(error.statusCode)) throw error;
    v2ServiceUnavailable();
  } finally {
    // 读操作已提交但关闭连接失败时抛 503；写操作已提交则不因归还连接异常掩盖成功结果
    try { await connection.close(); } catch { if (!write && committed) v2ServiceUnavailable(); }
  }
}

/**
 * 生成指定操作的 H3 路由处理器：
 * 设置 `Cache-Control: private, no-store`，检查草稿特性开关（关闭时返回 404），并用 `sendB23Error` 统一格式化错误响应。
 */
export function groupKnowledgeDocsHandler(operation: Operation) {
  const path = operation === 'list' || operation === 'create' ? groupDocsDraftPath : groupDocDraftPath;
  return defineEventHandler(async event => {
    setResponseHeader(event, 'Cache-Control', 'private, no-store');
    try {
      if (!groupDocsDraftEnabled()) v2NotFound();
      return await run(event, operation);
    } catch (error) {
      return sendB23Error(event, path, error);
    }
  });
}
