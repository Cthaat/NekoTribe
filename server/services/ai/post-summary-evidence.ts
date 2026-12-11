import { createHash } from 'node:crypto';
import oracledb from 'oracledb';
import { readActiveSession, type AccessSessionClaims } from '~/server/utils/auth-session';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Conflict, v2Connection, v2NotFound, v2Unauthorized } from '~/server/utils/v2';
import type { H3Event } from 'h3';

export const postSummaryScopes = ['public', 'private', 'followers', 'mentioned'] as const;
export type PostSummaryScope = typeof postSummaryScopes[number];
const bodyLimit = 65536;
const snapshotLimit = 524288;
const commentsLimit = 20;
const opts = { outFormat: oracledb.OUT_FORMAT_OBJECT };

const rootSql = `SELECT p.visibility, p.content,
  TO_CHAR(p.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF9') AS source_version
  FROM n_posts p
  JOIN v_user_profile_public author ON author.user_id=p.author_id AND author.is_active=1
  JOIN n_post_stats s ON s.post_id=p.post_id
  WHERE p.post_id=:post_id AND p.post_type='post' AND p.is_deleted=0
    AND (p.author_id=:viewer OR (
      NOT EXISTS (SELECT 1 FROM n_user_blocks b
        WHERE (b.user_id=:viewer AND b.target_user_id=p.author_id)
           OR (b.target_user_id=:viewer AND b.user_id=p.author_id))
      AND (p.visibility='public'
        OR (p.visibility='followers' AND EXISTS (SELECT 1 FROM n_user_follows f
          WHERE f.follower_id=:viewer AND f.following_id=p.author_id AND f.status='active'))
        OR (p.visibility='mentioned' AND EXISTS (SELECT 1 FROM n_post_mentions m
          WHERE m.post_id=p.post_id AND m.mentioned_user_id=:viewer))
      )
    ))`;

function commentSql(sample: boolean): string {
  return `SELECT c.comment_id, c.content,
  TO_CHAR(c.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF9') AS source_version
    FROM v_post_comment_list_item c
    JOIN n_users author ON author.user_id=c.user_id AND author.is_active=1
    WHERE c.post_id=:post_id AND c.is_deleted=0
      AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
        WHERE (b.user_id=:viewer AND b.target_user_id=c.user_id)
           OR (b.target_user_id=:viewer AND b.user_id=c.user_id))
      ${sample ? '' : `AND c.comment_id IN (
        SELECT id FROM JSON_TABLE(:source_ids, '$[*]' COLUMNS(id NUMBER PATH '$'))
      )`}
    ORDER BY c.created_at DESC, c.comment_id DESC
    FETCH FIRST ${commentsLimit} ROWS ONLY`;
}

interface Evidence {
  id: number;
  version: string;
  digest: string;
  text: string;
}

export interface PostSummaryEvidence {
  root: Evidence;
  scope: PostSummaryScope;
  comments: Evidence[];
}

interface SnapshotBudget {
  bytes: number;
}

async function readEvidence(
  id: number, version: string, body: oracledb.Lob | null, prefixLimit: number,
  budget: SnapshotBudget, signal: AbortSignal
): Promise<Evidence> {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}$/.test(version)) v2ServiceUnavailable();
  const hash = createHash('sha256');
  let size = 0;
  let remaining = prefixLimit;
  let prefix = '';
  if (body !== null) {
    if (body.type !== oracledb.DB_TYPE_CLOB) v2ServiceUnavailable();
    body.pieceSize = 4096;
    body.setEncoding('utf8');
    let carry = '';
    for await (const chunk of body) {
      signal.throwIfAborted();
      if (typeof chunk !== 'string') v2ServiceUnavailable();
      let text = carry + chunk;
      carry = '';
      if (/[\uD800-\uDBFF]$/.test(text)) {
        carry = text.slice(-1);
        text = text.slice(0, -1);
      }
      if (!text.isWellFormed()) v2ServiceUnavailable();
      const bytes = Buffer.from(text, 'utf8');
      size += bytes.length;
      budget.bytes += bytes.length;
      if (size > bodyLimit || budget.bytes > snapshotLimit) v2ServiceUnavailable();
      hash.update(bytes);
      if (bytes.length <= remaining) {
        prefix += text;
        remaining -= bytes.length;
      } else if (remaining > 0) {
        // Back up from the byte boundary to a complete UTF-8 code point.
        let end = remaining;
        while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
        prefix += bytes.subarray(0, end).toString('utf8');
        remaining = 0;
      }
    }
    if (carry) v2ServiceUnavailable();
  }
  return { id, version, digest: hash.digest('hex'), text: prefix };
}

export function hasSummaryText(value: string): boolean {
  return /[^\p{White_Space}]/u.test(value);
}

async function selectEvidence(
  connection: oracledb.Connection, claims: AccessSessionClaims, id: number,
  includeComments: boolean, expected: PostSummaryEvidence | undefined, signal: AbortSignal
): Promise<PostSummaryEvidence> {
  const binds = { post_id: id, viewer: claims.userId };
  const { rows: roots } = await connection.execute<{ VISIBILITY: PostSummaryScope; CONTENT: oracledb.Lob | null; SOURCE_VERSION: string }>(
    rootSql, binds, opts);
  const row = roots?.[0];
  if (!row) v2NotFound();
  if (!postSummaryScopes.includes(row.VISIBILITY)) v2ServiceUnavailable();
  signal.throwIfAborted();
  const budget = { bytes: 0 };
  const root = await readEvidence(id, row.SOURCE_VERSION, row.CONTENT, 16384, budget, signal);
  const result: PostSummaryEvidence = { root, scope: row.VISIBILITY, comments: [] };
  const ids = expected?.comments.map(comment => comment.id);
  if (ids ? ids.length === 0 : !includeComments || !hasSummaryText(root.text)) return result;

  signal.throwIfAborted();
  const { rows } = await connection.execute<{ COMMENT_ID: number; CONTENT: oracledb.Lob | null; SOURCE_VERSION: string }>(
    commentSql(ids === undefined), ids ? { ...binds, source_ids: JSON.stringify(ids) } : binds, opts);
  try {
    if (ids && rows?.length !== ids.length) v2NotFound();
    for (const comment of rows ?? []) {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(comment.COMMENT_ID) || comment.COMMENT_ID < 1 ||
          comment.COMMENT_ID > 999999999999999) v2ServiceUnavailable();
      const source = await readEvidence(comment.COMMENT_ID, comment.SOURCE_VERSION, comment.CONTENT, 2048, budget, signal);
      if (ids || hasSummaryText(source.text)) result.comments.push(source);
    }
  } finally {
    for (const row of rows ?? []) {
      if (row.CONTENT && !row.CONTENT.destroyed) row.CONTENT.destroy();
    }
  }
  return result;
}

export async function readPostSummaryEvidence(
  event: H3Event, claims: AccessSessionClaims, id: number, includeComments: boolean,
  signal: AbortSignal, expected?: PostSummaryEvidence
): Promise<PostSummaryEvidence> {
  signal.throwIfAborted();
  const connection = await v2Connection(event).catch(() => v2ServiceUnavailable());
  let evidence: PostSummaryEvidence | undefined;
  let failed = false;
  try {
    await connection.execute('SET TRANSACTION READ ONLY');
    const active = await readActiveSession(connection, claims);
    signal.throwIfAborted();
    if (!active) v2Unauthorized();
    evidence = await selectEvidence(connection, claims, id, includeComments, expected, signal);
    await connection.commit();
  } catch (error) {
    failed = true;
    if (signal.aborted) signal.throwIfAborted();
    if (error instanceof Error && 'statusCode' in error &&
        (error.statusCode === 401 || error.statusCode === 404)) throw error;
    v2ServiceUnavailable();
  } finally {
    try { await connection.close(); } catch { if (!failed) v2ServiceUnavailable(); }
  }
  signal.throwIfAborted();
  if (!evidence) v2ServiceUnavailable();
  if (expected && (evidence.scope !== expected.scope || evidence.root.digest !== expected.root.digest ||
      evidence.root.version !== expected.root.version || evidence.root.text !== expected.root.text ||
      evidence.comments.some((item, index) => item.id !== expected.comments[index]?.id ||
        item.digest !== expected.comments[index]?.digest || item.version !== expected.comments[index]?.version ||
        item.text !== expected.comments[index]?.text))) v2Conflict('来源已变更');
  return evidence;
}
