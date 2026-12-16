/**
 * 帖子摘要证据读取与一致性复核服务：在 Oracle 只读事务中基于当前用户权限与拉黑关系
 * 安全提取帖子正文与评论 CLOB，计算全文 SHA-256 与有界前缀，支持推理后二次比对以防源内容变更。
 */
import { createHash } from 'node:crypto';
import oracledb from 'oracledb';
import { readActiveSession, type AccessSessionClaims } from '~/server/utils/auth-session';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Conflict, v2Connection, v2NotFound, v2Unauthorized } from '~/server/utils/v2';
import type { H3Event } from 'h3';

/** 支持生成 AI 摘要的帖子可见性枚举白名单。 */
export const postSummaryScopes = ['public', 'private', 'followers', 'mentioned'] as const;
/** 帖子摘要可见性类型。 */
export type PostSummaryScope = typeof postSummaryScopes[number];
/** 单条正文/评论允许读取的最大 UTF-8 字节数（64 KiB）。 */
const bodyLimit = 65536;
/** 单次摘要快照所有正文与评论合计允许读取的最大 UTF-8 字节数（512 KiB）。 */
const snapshotLimit = 524288;
/** 单次摘要最多纳入的评论条数上限。 */
const commentsLimit = 20;
const opts = { outFormat: oracledb.OUT_FORMAT_OBJECT };

/**
 * 查询目标帖子可见性、正文及纳秒级 `updated_at` 源版本号。
 * SQL 内联校验作者激活、未删除、双方互未拉黑以及 `public`/`followers`/`mentioned`/本人访问权限。
 */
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

/**
 * 构造评论查询 SQL：首次采样按时间倒序取前 `commentsLimit` 条；
 * 复核阶段（`sample=false`）通过 `JSON_TABLE` 精确锁定上次采样的 `comment_id` 列表。
 */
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

/** 单条证据快照（帖子或评论），包含全文摘要和截断后的安全前缀文本。 */
interface Evidence {
  id: number;
  version: string;
  digest: string;
  text: string;
}

/** 帖子摘要完整证据集，涵盖主贴、可见性范围及参与摘要的评论列表。 */
export interface PostSummaryEvidence {
  root: Evidence;
  scope: PostSummaryScope;
  comments: Evidence[];
}

/** 单次快照读取过程中跨条共享的字节配额计数器。 */
interface SnapshotBudget {
  bytes: number;
}

/**
 * 流式消费 Oracle CLOB，同步完成格式校验、字节预算控制、全文 SHA-256 哈希和有界前缀截取。
 * 通过缓冲尾部 UTF-16 高代理项，避免分块边界拆断补充平面字符（如 Emoji）。
 */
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
      // 若当前分块以 UTF-16 高代理项结尾，则暂存到下一块拼接，防止破坏代理对合法性。
      if (/[\uD800-\uDBFF]$/.test(text)) {
        carry = text.slice(-1);
        text = text.slice(0, -1);
      }
      if (!text.isWellFormed()) v2ServiceUnavailable();
      const bytes = Buffer.from(text, 'utf8');
      size += bytes.length;
      budget.bytes += bytes.length;
      // 任一单条文本或整份快照超过预算上限即中止，防止超大 CLOB 耗尽内存。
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
    // 流结束后仍残留孤立高代理项，视为非法编码数据。
    if (carry) v2ServiceUnavailable();
  }
  return { id, version, digest: hash.digest('hex'), text: prefix };
}

/** 判断文本中是否存在至少一个非空白字符，用于过滤纯空白内容。 */
export function hasSummaryText(value: string): boolean {
  return /[^\p{White_Space}]/u.test(value);
}

/**
 * 在既有只读事务连接中查询帖子及可选评论证据。
 * 当传入 `expected` 时按固定评论 ID 集合重查，并保证在 `finally` 中释放所有未销毁的 CLOB 资源。
 */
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
  // 复核且原无评论，或首次采样未勾选评论/主贴无有效文本时直接返回主贴证据。
  if (ids ? ids.length === 0 : !includeComments || !hasSummaryText(root.text)) return result;

  signal.throwIfAborted();
  const { rows } = await connection.execute<{ COMMENT_ID: number; CONTENT: oracledb.Lob | null; SOURCE_VERSION: string }>(
    commentSql(ids === undefined), ids ? { ...binds, source_ids: JSON.stringify(ids) } : binds, opts);
  try {
    // 复核阶段若部分评论已被删除、拉黑或作者失活导致数量缺失，按不可见（404）处理。
    if (ids && rows?.length !== ids.length) v2NotFound();
    for (const comment of rows ?? []) {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(comment.COMMENT_ID) || comment.COMMENT_ID < 1 ||
          comment.COMMENT_ID > 999999999999999) v2ServiceUnavailable();
      const source = await readEvidence(comment.COMMENT_ID, comment.SOURCE_VERSION, comment.CONTENT, 2048, budget, signal);
      // 首次采样跳过纯空白评论；复核阶段则保留全部匹配项供逐字段比对。
      if (ids || hasSummaryText(source.text)) result.comments.push(source);
    }
  } finally {
    // 异常提前退出循环时显式销毁剩余 CLOB，避免 Oracle 会话句柄泄漏。
    for (const row of rows ?? []) {
      if (row.CONTENT && !row.CONTENT.destroyed) row.CONTENT.destroy();
    }
  }
  return result;
}

/**
 * 在 Oracle 只读一致性快照事务中验证会话活跃性并读取帖子摘要证据。
 * 若提供 `expected`，则逐项核对可见性、主贴及每条评论的 ID/版本/摘要/前缀，任何变更即抛 409 冲突。
 */
export async function readPostSummaryEvidence(
  event: H3Event, claims: AccessSessionClaims, id: number, includeComments: boolean,
  signal: AbortSignal, expected?: PostSummaryEvidence
): Promise<PostSummaryEvidence> {
  signal.throwIfAborted();
  const connection = await v2Connection(event).catch(() => v2ServiceUnavailable());
  let evidence: PostSummaryEvidence | undefined;
  let failed = false;
  try {
    // 开启事务级只读快照，确保会话校验、主贴与评论查询处于同一时间点视图。
    await connection.execute('SET TRANSACTION READ ONLY');
    const active = await readActiveSession(connection, claims);
    signal.throwIfAborted();
    if (!active) v2Unauthorized();
    evidence = await selectEvidence(connection, claims, id, includeComments, expected, signal);
    await connection.commit();
  } catch (error) {
    failed = true;
    if (signal.aborted) signal.throwIfAborted();
    // 仅透传 401/404 业务状态，其余底层数据库异常统一折叠为 503。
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
