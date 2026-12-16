/**
 * 聊天频道消息线程（Thread）读取服务模块。
 * 负责解析线程分页游标，并在 Oracle 只读事务快照中联合查询线程根消息与倒序回复页，
 * 严格执行成员入群时间窗口、双向拉黑过滤与消息水合一致性校验。
 */
import type { Connection } from 'oracledb';
import { isError, type H3Event } from 'h3';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2Ok, v2Rows } from '~/server/utils/v2';
import { v2ChatThreadAccess, v2HydrateChatThreadMessages } from './chat';
import { channelMessageEligibility, channelMessageUtc, readableChannelMessages } from './chat-channel-visibility';
import {
  chatDiscoveryId, chatDiscoveryQuery, chatPositiveId, chatUtcFormat, isChatUtc,
  provenChannelClock, requireRecordedChatThreads
} from './chat-discovery-read';

/**
 * 解析并校验线程详情接口的分页查询参数。
 * `limit` 默认 20、上限 50；`before_at` 与 `before_id` 必须成对出现或同时省略。
 */
export function chatThreadPage(event: H3Event) {
  const query = chatDiscoveryQuery(event, ['limit', 'before_at', 'before_id']);
  const limit = query.has('limit') ? chatDiscoveryId(query.get('limit') ?? undefined) : 20;
  const beforeAt = query.get('before_at');
  const beforeId = query.has('before_id') ? chatDiscoveryId(query.get('before_id') ?? undefined) : null;
  if (limit > 50 || (beforeAt === null) !== (beforeId === null) ||
      (beforeAt !== null && !isChatUtc(beforeAt))) v2BadRequest('分页参数错误');
  return { limit, beforeAt, beforeId };
}

/**
 * 读取指定频道内某条根消息及其线程回复分页列表。
 * 若频道/根消息不存在或当前用户无权访问，返回 `null`；若依赖或行不变量校验失败则抛出 503。
 */
export async function v2ReadChatThread(
  connection: Connection,
  userId: number,
  channelId: number,
  rootId: number,
  { limit, beforeAt, beforeId }: ReturnType<typeof chatThreadPage>
) {
  // 必须具备已证明的频道与成员时区偏移，才能正确界定成员入群可见窗口。
  const { channelOffset, memberOffset } = provenChannelClock();
  try {
    // 使用只读事务保证权限校验、根消息/回复分页查询与后续水合看到同一数据库快照。
    await connection.execute('SET TRANSACTION READ ONLY');
    const access = await v2ChatThreadAccess(connection, userId, channelId);
    await requireRecordedChatThreads(connection);
    // 单条 SQL 联合返回根消息（row_kind = 0）和按游标倒序多取 1 条的回复页（row_kind = 1），
    // 并左连接 readable 以过滤不可见的被引用消息 ID。
    const rows = await v2Rows(connection, `
      WITH membership AS (
        SELECT SYS_EXTRACT_UTC(FROM_TZ(TO_TIMESTAMP(:joined_at, 'YYYY-MM-DD HH24:MI:SS.FF6'),
                               :member_offset)) AS joined_utc FROM dual
      ), eligible_channel AS (
        SELECT m.message_id, m.channel_id, m.group_id, m.thread_root_id, m.reply_to_message_id,
               ${channelMessageUtc} AS created_utc,
               SYS_EXTRACT_UTC(FROM_TZ(m.updated_at, :channel_offset)) AS updated_utc,
               CASE WHEN m.edited_at IS NOT NULL
                    THEN SYS_EXTRACT_UTC(FROM_TZ(m.edited_at, :channel_offset)) END AS edited_utc
        FROM n_chat_messages m CROSS JOIN membership
        WHERE m.channel_id = :channel_id AND m.group_id = :group_id AND ${channelMessageEligibility}
      ), readable AS (${readableChannelMessages}
      ), thread_target AS (
        SELECT r.* FROM readable r WHERE r.message_id = :root_id AND r.thread_root_id IS NULL
      ), thread_page AS (
        SELECT * FROM (
          SELECT r.* FROM readable r JOIN thread_target t ON r.thread_root_id = t.message_id
          WHERE :before_at IS NULL OR r.created_utc < TO_TIMESTAMP(:before_at, '${chatUtcFormat}')
             OR (r.created_utc = TO_TIMESTAMP(:before_at, '${chatUtcFormat}') AND r.message_id < :before_id)
          ORDER BY r.created_utc DESC, r.message_id DESC
        ) WHERE ROWNUM <= :sample_size
      ), thread_selection AS (
        SELECT t.*, 0 AS row_kind FROM thread_target t
        UNION ALL
        SELECT p.*, 1 AS row_kind FROM thread_page p
      )
      SELECT s.message_id, s.row_kind, q.message_id AS quote_id,
             TO_CHAR(s.created_utc, '${chatUtcFormat}') AS created_at,
             TO_CHAR(s.updated_utc, '${chatUtcFormat}') AS updated_at,
             TO_CHAR(s.edited_utc, '${chatUtcFormat}') AS edited_at,
             CASE WHEN s.row_kind = 0 THEN (
               SELECT COUNT(*) FROM readable r WHERE r.thread_root_id = :root_id
             ) ELSE 0 END AS reply_count
      FROM thread_selection s
      LEFT JOIN readable q ON q.message_id = s.reply_to_message_id
      ORDER BY s.row_kind, s.created_utc DESC, s.message_id DESC
    `, {
      channel_id: channelId, group_id: access.groupId, user_id: userId,
      root_id: rootId, joined_at: access.joinedAt, channel_offset: channelOffset, member_offset: memberOffset,
      before_at: beforeAt, before_id: beforeId, sample_size: limit + 1
    });

    // 根消息不可读或不存在时，返回 null 交由上层统一响应 404。
    if (rows.length === 0) {
      await connection.commit();
      return null;
    }

    // rows 包含 1 条根消息 + 最多 limit + 1 条回复；截取前 limit + 1 行（即根 + 当前页回复）做严格字段校验。
    const messages = rows.slice(0, limit + 1).map(row => {
      const { MESSAGE_ID: id, QUOTE_ID: quoteId, CREATED_AT: createdAt, UPDATED_AT: updatedAt,
        EDITED_AT: editedAt, REPLY_COUNT: count, ROW_KIND: kind } = row;
      if (!chatPositiveId(id) || (quoteId !== null && !chatPositiveId(quoteId)) ||
          !isChatUtc(createdAt) || !isChatUtc(updatedAt) || (editedAt !== null && !isChatUtc(editedAt)) ||
          typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 ||
          (kind !== 0 && kind !== 1)) v2ServiceUnavailable();
      return { id, quoteId, createdAt, updatedAt, editedAt, count, kind };
    });
    // 批量水合消息正文、发送者资料、附件以及可见引用消息，复核水合结果与快照中的引用 ID 严格一致。
    const hydrated = await v2HydrateChatThreadMessages(
      connection, userId, access, messages.map(row => row.id),
      [...new Set(messages.flatMap(row => row.quoteId === null ? [] : [row.quoteId]))]
    );
    const mapped = messages.map(row => {
      const message = hydrated.get(row.id);
      if (!message || (message.reply_to?.message_id ?? null) !== row.quoteId) v2ServiceUnavailable();
      return {
        ...message, created_at: row.createdAt, updated_at: row.updatedAt,
        edited_at: row.editedAt, deleted_at: null,
        thread_root_id: row.kind === 0 ? null : rootId, thread_reply_count: row.count
      };
    });
    // 校验首条必为请求的根消息，其余回复均归属该根消息。
    const [root, ...replies] = mapped;
    if (!root || root.message_id !== rootId || root.thread_root_id !== null ||
        replies.some(row => row.thread_root_id !== rootId)) v2ServiceUnavailable();
    // 仅当总行数超过 1（根）+ limit（当前页回复）时才存在下一页回复。
    const hasNext = rows.length > limit + 1;
    const last = replies.at(-1);
    if (hasNext && !last) v2ServiceUnavailable();
    await connection.commit();
    return { ...v2Ok({ root, replies }), meta: {
      has_next: hasNext,
      next_before: hasNext && last ? { before_at: last.created_at, before_id: last.message_id } : null
    } };
  } catch (error) {
    try { await connection.rollback(); } catch { /* Keep the dependency error sanitized. */ }
    // 仅放行约定的 404/40401（频道或目标不存在/无权限）为 null，其余数据库/依赖故障均脱敏为 503。
    if (isError(error) && error.statusCode === 404) {
      const data = error.data;
      if (typeof data === 'object' && data !== null && 'code' in data && data.code === 40401) return null;
    }
    v2ServiceUnavailable();
  }
}
