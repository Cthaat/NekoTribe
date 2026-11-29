import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { getRequestURL, setResponseHeader, type H3Event } from 'h3';
import oracledb, { type Connection } from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Auth, v2BadRequest, v2NotFound, v2Ok, v2One } from '~/server/utils/v2';
import { hasPlatformModerationAccess } from './moderation';

export const postRevisionsFeature = 'post-revisions' as SchemaFeature;

interface RevisionRow {
  REVISION_NO: number;
  CONTENT: string | null;
  MARKDOWN: string | null;
  ARCHIVED_AT: string;
}

function revisionQuery(event: H3Event) {
  const query = getRequestURL(event).searchParams;
  const values = { limit: 20, before_revision_no: null as number | null };
  const seen = new Set<string>();
  for (const [key, raw] of query) {
    if ((key !== 'limit' && key !== 'before_revision_no') ||
        seen.has(key) || !/^[1-9][0-9]*$/.test(raw)) v2BadRequest('分页参数错误');
    seen.add(key);
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || (key === 'limit' && id > 50)) v2BadRequest('分页参数错误');
    values[key] = id;
  }
  return values;
}

async function currentReviewerAccounts(): Promise<ReadonlySet<string>> {
  const path = process.env.NEKO_UNREAD_MODERATOR_ACCOUNTS_FILE;
  const maxBytes = 64 * 1024;
  try {
    if (path && isAbsolute(path)) {
      const file = await stat(path);
      if (file.isFile() && file.size <= maxBytes) {
        const text = await readFile(path, { encoding: 'utf8', signal: AbortSignal.timeout(1000) });
        if (Buffer.byteLength(text) <= maxBytes && !text.includes('\0')) {
          return new Set(text.split(',').map(account => account.trim().toLowerCase()).filter(Boolean));
        }
      }
    }
  } catch {
    // Unavailable live policy grants no reviewer access.
  }
  return new Set();
}

async function canReviewTarget(connection: Connection, postId: number, userId: number): Promise<boolean> {
  if (!await hasPlatformModerationAccess(connection, userId, await currentReviewerAccounts())) return false;
  try {
    return !!await v2One(connection, `
      SELECT 1 FROM n_moderation_cases
      WHERE target_type = 'post' AND target_id = :post_id AND assigned_to = :viewer_id
        AND status IN ('pending', 'flagged') AND ROWNUM = 1
    `, { post_id: postId, viewer_id: userId });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'errorNum' in error &&
        (error.errorNum === 904 || error.errorNum === 942)) return false;
    throw error;
  }
}

export async function v2ReadPostRevisions(event: H3Event, connection: Connection, postId: number) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = v2Auth(event);
  const { limit, before_revision_no } = revisionQuery(event);
  await connection.execute('SET TRANSACTION READ ONLY');
  try {
    const target = await v2One(connection, `
      SELECT author_id,
             TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP), 'YYYY-MM-DD HH24:MI:SS.FF9') AS snapshot_utc
      FROM n_posts
      WHERE post_id = :post_id AND post_type = 'post' AND is_deleted = 0
        AND fn_can_view_post(:viewer_id, post_id) = 1
    `, { post_id: postId, viewer_id: userId });
    if (!target || (target.AUTHOR_ID !== userId && !await canReviewTarget(connection, postId, userId))) {
      v2NotFound('帖子不存在');
    }
    if (typeof target.SNAPSHOT_UTC !== 'string') v2ServiceUnavailable();

    await requireFeatureSchema(connection, postRevisionsFeature);
    const result = await connection.execute<RevisionRow>(`
      SELECT revision_no, content, markdown,
             TO_CHAR(archived_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS archived_at
      FROM (
        SELECT revision_no, content, markdown, archived_at
        FROM n_post_revisions
        WHERE post_id = :post_id
          AND (:before_revision_no IS NULL OR revision_no < :before_revision_no)
          AND archived_at > TO_TIMESTAMP(:snapshot_utc, 'YYYY-MM-DD HH24:MI:SS.FF9') - INTERVAL '90' DAY
        ORDER BY revision_no DESC
      ) WHERE ROWNUM <= :sample_size
      ORDER BY revision_no DESC
    `, { post_id: postId, before_revision_no, snapshot_utc: target.SNAPSHOT_UTC, sample_size: limit + 1 }, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      fetchTypeHandler: metadata => ['CONTENT', 'MARKDOWN'].includes(metadata.name)
        ? { type: oracledb.STRING }
        : undefined
    });

    const rows = result.rows ?? [];
    if (rows.some(row => !Number.isSafeInteger(row.REVISION_NO) || row.REVISION_NO < 1 ||
        (row.CONTENT !== null && typeof row.CONTENT !== 'string') ||
        (row.MARKDOWN !== null && typeof row.MARKDOWN !== 'string') ||
        typeof row.ARCHIVED_AT !== 'string')) v2ServiceUnavailable();
    const page = rows.slice(0, limit).map(row => ({
      revision_no: row.REVISION_NO,
      content: row.CONTENT,
      markdown: row.MARKDOWN,
      archived_at: row.ARCHIVED_AT
    }));
    const hasNext = rows.length > limit;
    await connection.commit();
    return v2Ok(page, 'post revisions listed', {
      has_next: hasNext,
      next_before_revision_no: hasNext ? page[page.length - 1]!.revision_no : null
    });
  } catch (error) {
    try { await connection.rollback(); } catch { /* Preserve the original refusal. */ }
    throw error;
  }
}
