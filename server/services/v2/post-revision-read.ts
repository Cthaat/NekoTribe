// 本文件负责普通帖子编辑历史（Revisions）的分页只读查询。
// 核心流程：校验分页游标 -> 在数据库只读事务中验证作者或受派平台审核员身份 -> 按 90 天保留窗口降序拉取归档版本。
// 上游对接帖子修订历史读取路由，下游与 post-revision-write.ts 写入的 n_post_revisions 表及 moderation.ts 权限判断配合。

import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { getRequestURL, setResponseHeader, type H3Event } from 'h3';
import oracledb, { type Connection } from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Auth, v2BadRequest, v2NotFound, v2Ok, v2One } from '~/server/utils/v2';
import { hasPlatformModerationAccess } from './moderation';

// 帖子修订历史功能对应的数据库 schema 特性名
export const postRevisionsFeature = 'post-revisions' as SchemaFeature;

// n_post_revisions 查询结果的原始行结构
interface RevisionRow {
  REVISION_NO: number;
  CONTENT: string | null;
  MARKDOWN: string | null;
  ARCHIVED_AT: string;
}

/**
 * 严格解析修订历史分页查询参数：仅允许不重复的 `limit`（1~50，默认 20）与游标 `before_revision_no`。
 * 拒绝任何未知键、重复键、非纯正整数或超安全整数范围的参数。
 */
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

/**
 * 动态读取环境变量指定的审核员账号白名单文件（逗号分隔、忽略大小写）。
 * 强制校验绝对路径、文件体积 <= 64KB、1 秒超时且无空字节；任何读取失败均返回空集（fail-closed）。
 */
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

/**
 * 判断非作者用户是否有权以审核员身份查阅目标帖子的修订历史：
 * 需同时满足“具备平台审核权限”且“存在指派给自己、状态为 pending 或 flagged 的该帖审核工单”。
 */
async function canReviewTarget(connection: Connection, postId: number, userId: number): Promise<boolean> {
  if (!await hasPlatformModerationAccess(connection, userId, await currentReviewerAccounts())) return false;
  try {
    return !!await v2One(connection, `
      SELECT 1 FROM n_moderation_cases
      WHERE target_type = 'post' AND target_id = :post_id AND assigned_to = :viewer_id
        AND status IN ('pending', 'flagged') AND ROWNUM = 1
    `, { post_id: postId, viewer_id: userId });
  } catch (error) {
    // 审核工单表或列尚未迁移安装时按无审核权限处理，其它数据库异常继续上抛
    if (typeof error === 'object' && error !== null && 'errorNum' in error &&
        (error.errorNum === 904 || error.errorNum === 942)) return false;
    throw error;
  }
}

/**
 * 分页读取指定普通帖近 90 天内的编辑历史快照（按 `revision_no` 倒序）。
 * 全程运行在 `SET TRANSACTION READ ONLY` 只读事务内，保证权限检查与历史快照共享一致时间点；
 * 无权访问或帖子不存在统一返回 404，防止探测私密帖子存在性。
 */
export async function v2ReadPostRevisions(event: H3Event, connection: Connection, postId: number) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = v2Auth(event);
  const { limit, before_revision_no } = revisionQuery(event);
  // 开启只读事务以固定快照视图，并在首条查询内同时取回数据库 UTC 基准时间
  await connection.execute('SET TRANSACTION READ ONLY');
  try {
    const target = await v2One(connection, `
      SELECT author_id,
             TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP), 'YYYY-MM-DD HH24:MI:SS.FF9') AS snapshot_utc
      FROM n_posts
      WHERE post_id = :post_id AND post_type = 'post' AND is_deleted = 0
        AND fn_can_view_post(:viewer_id, post_id) = 1
    `, { post_id: postId, viewer_id: userId });
    // 仅作者本人或持有活跃审核工单的平台审核员可查阅历史版本，其余一律伪装为 404
    if (!target || (target.AUTHOR_ID !== userId && !await canReviewTarget(connection, postId, userId))) {
      v2NotFound('帖子不存在');
    }
    if (typeof target.SNAPSHOT_UTC !== 'string') v2ServiceUnavailable();

    await requireFeatureSchema(connection, postRevisionsFeature);
    // 多取 1 条（limit + 1）用于判断是否还有下一页，并强制将 CLOB 列按字符串直接拉取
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
    // 对数据库返回行进行契约完整性校验，防止损坏数据或驱动类型异常透出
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
