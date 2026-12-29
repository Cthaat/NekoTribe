import { randomUUID } from 'node:crypto';
import { documentVersion } from '../../../scripts/knowledge-index/group-doc-contract.mjs';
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

const maximumId = 999999999999999;
const integerToken = /^[1-9][0-9]{0,14}$/;
const utcFormat = 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"';
const opts = { outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit: false };
const docColumns = `doc_id, group_id, title, revision,
  TO_CHAR(created_at,'${utcFormat}') AS created_at, TO_CHAR(updated_at,'${utcFormat}') AS updated_at`;
const byId = 'FROM n_group_knowledge_docs WHERE group_id=:group_id AND doc_id=:doc_id';
const groupAudience = `SELECT g.owner_id, g.privacy, m.role, m.status
  FROM n_groups g LEFT JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:user_id
  WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0`;

type Operation = 'list' | 'detail' | 'create' | 'update' | 'remove';
type Locator = { group_id: number; doc_id: number };
interface MetadataRow {
  DOC_ID: number;
  GROUP_ID: number;
  REVISION: number;
  TITLE: string;
  CREATED_AT: string;
  UPDATED_AT: string;
}

function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maximumId;
}

function decimal(value: string | null | undefined): number {
  if (!value || !integerToken.test(value)) v2BadRequest();
  return Number(value);
}

function checkedText(value: unknown, maximumBytes: number): value is string {
  return typeof value === 'string' && value.isWellFormed() && /[^\p{White_Space}]/u.test(value) &&
    Buffer.byteLength(value, 'utf8') <= maximumBytes;
}

function query(event: H3Event, keys: string[]) {
  const params = getRequestURL(event).searchParams;
  const available = new Set(keys);
  for (const key of params.keys()) if (!available.delete(key)) v2BadRequest();
  return params;
}

async function docBody(event: H3Event): Promise<Record<string, unknown>> {
  try {
    if (getHeader(event, 'Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') v2BadRequest();
    const bytes = await readBoundedBody(event.node.req, 400000);
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(raw, (key: string, field: unknown, info?: { source?: string }) => {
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

function metadata(row: MetadataRow) {
  const { DOC_ID: id, GROUP_ID: groupId, REVISION: revision, TITLE: title, CREATED_AT: createdAt, UPDATED_AT: updatedAt } = row;
  if (!validId(id) || !validId(groupId) || !validId(revision) || !checkedText(title, 256) ||
      typeof createdAt !== 'string' || typeof updatedAt !== 'string') v2ServiceUnavailable();
  return { doc_id: id, group_id: groupId, title, revision, created_at: createdAt, updated_at: updatedAt };
}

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
    if (value.type !== oracledb.DB_TYPE_CLOB || !Number.isSafeInteger(value.length) ||
        value.length < 1 || value.length > 65536) v2ServiceUnavailable();
    const content = await value.getData();
    if (!checkedText(content, 65536)) v2ServiceUnavailable();
    return { ...data, content };
  } finally {
    if (!value.destroyed) await value.close();
  }
}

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

async function requireSession(connection: oracledb.Connection, claims: AccessSessionClaims) {
  if (!await readActiveSession(connection, claims)) v2Unauthorized();
}

async function requireOwner(connection: oracledb.Connection, groupId: number, claims: AccessSessionClaims, write: boolean) {
  const binds = { group_id: groupId, user_id: claims.userId };
  if (write) {
    const group = await v2One(connection, groupMembershipLockSql, { group_id: groupId });
    await requireSession(connection, claims);
    if (!group || group.IS_ACTIVE !== 1 || group.IS_DELETED !== 0) v2NotFound();
    await v2One(connection, groupMembershipReadSql, binds);
    // Transfer and dissolution take the same group then membership locks.
    await requireSession(connection, claims);
  }
  const audience = await v2One(connection, groupAudience, binds);
  if (!audience || (audience.PRIVACY !== 'public' &&
      audience.STATUS !== 'active' && audience.STATUS !== 'muted')) v2NotFound();
  if (audience.OWNER_ID !== claims.userId || audience.ROLE !== 'owner' || audience.STATUS !== 'active') v2Forbidden();
}

async function enqueueDocument(
  connection: oracledb.Connection, doc: Awaited<ReturnType<typeof readDocument>>, op: 'upsert' | 'delete'
) {
  const { group_id, doc_id, revision, title, content } = doc;
  const result = await connection.execute(`INSERT INTO n_knowledge_index_outbox
    (event_id, group_id, doc_id, revision, op, version_digest)
    VALUES (:event_id, :group_id, :doc_id, :revision, :operation, :version_digest)`, {
    event_id: randomUUID().replaceAll('-', ''), group_id, doc_id, revision, operation: op,
    version_digest: documentVersion(group_id, doc_id, revision, title, content)
  }, opts);
  if (result.rowsAffected !== 1) v2ServiceUnavailable();
}

async function savedDocument(connection: oracledb.Connection, locate: Locator) {
  // Hash the stored snapshot, including unchanged fields of a partial PATCH.
  const doc = await readDocument(connection, locate, v2ServiceUnavailable);
  await enqueueDocument(connection, doc, 'upsert');
  return v2Ok(doc);
}

async function createDoc(
  connection: oracledb.Connection, groupId: number, changes: Awaited<ReturnType<typeof parseWrite>>
) {
  const { title, content } = changes;
  if (title === null || content === null) v2BadRequest();
  const docId = await v2NextId(connection, 'seq_group_knowledge_docs');
  if (!validId(docId)) v2ServiceUnavailable();
  const row = await v2One(connection, `SELECT TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP),'${utcFormat}') AS stamp FROM dual`);
  if (typeof row?.STAMP !== 'string') v2ServiceUnavailable();
  const locator = { group_id: groupId, doc_id: docId };
  const result = await connection.execute(`INSERT INTO n_group_knowledge_docs
    (group_id, doc_id, title, content, revision, created_at, updated_at)
    VALUES (:group_id,:doc_id,:title,:content,1,TO_TIMESTAMP(:stamp,'${utcFormat}'),TO_TIMESTAMP(:stamp,'${utcFormat}'))`,
    { ...locator, title, content: { type: oracledb.CLOB, val: content }, stamp: row.STAMP }, opts);
  if (result.rowsAffected !== 1) v2ServiceUnavailable();
  return savedDocument(connection, locator);
}

async function lockRevision(
  connection: oracledb.Connection, locate: Locator, revision: number, claims: AccessSessionClaims
) {
  const row = await v2One(connection, 'SELECT revision ' + byId + ' FOR UPDATE', locate);
  await requireSession(connection, claims);
  if (!row) v2NotFound();
  if (!validId(row.REVISION)) v2ServiceUnavailable();
  if (row.REVISION !== revision) v2Conflict('文档版本冲突');
}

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
  return savedDocument(connection, locate);
}

async function removeDoc(connection: oracledb.Connection, locate: Locator, revision: number) {
  const doc = await readDocument(connection, locate, v2ServiceUnavailable);
  const result = await connection.execute('DELETE ' + byId + ' AND revision=:revision', { ...locate, revision }, opts);
  if (result.rowsAffected !== 1) v2ServiceUnavailable();
  await enqueueDocument(connection, doc, 'delete');
  return v2Ok({ doc_id: locate.doc_id });
}

async function run(event: H3Event, operation: Operation) {
  const { userId, sessionId, jti, type } = v2Auth(event);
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
    if (!write) await connection.execute('SET TRANSACTION READ ONLY');
    await requireSession(connection, claims);
    await requireOwner(connection, groupId, claims, write);
    await requireGroupKnowledgeDocsSchema(connection);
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
    if (write) await requireSession(connection, claims);
    await connection.commit();
    committed = true;
    return result;
  } catch (error) {
    try { await connection.rollback(); } catch { /* Preserve the original outcome. */ }
    if (isError(error) && [400, 401, 403, 404, 409].includes(error.statusCode)) throw error;
    v2ServiceUnavailable();
  } finally {
    try { await connection.close(); } catch { if (!write && committed) v2ServiceUnavailable(); }
  }
}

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
