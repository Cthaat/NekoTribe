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

export function chatThreadPage(event: H3Event) {
  const query = chatDiscoveryQuery(event, ['limit', 'before_at', 'before_id']);
  const limit = query.has('limit') ? chatDiscoveryId(query.get('limit') ?? undefined) : 20;
  const beforeAt = query.get('before_at');
  const beforeId = query.has('before_id') ? chatDiscoveryId(query.get('before_id') ?? undefined) : null;
  if (limit > 50 || (beforeAt === null) !== (beforeId === null) ||
      (beforeAt !== null && !isChatUtc(beforeAt))) v2BadRequest('分页参数错误');
  return { limit, beforeAt, beforeId };
}

export async function v2ReadChatThread(
  connection: Connection,
  userId: number,
  channelId: number,
  rootId: number,
  { limit, beforeAt, beforeId }: ReturnType<typeof chatThreadPage>
) {
  const { channelOffset, memberOffset } = provenChannelClock();
  try {
    await connection.execute('SET TRANSACTION READ ONLY');
    const access = await v2ChatThreadAccess(connection, userId, channelId);
    await requireRecordedChatThreads(connection);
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

    if (rows.length === 0) {
      await connection.commit();
      return null;
    }

    const messages = rows.slice(0, limit + 1).map(row => {
      const { MESSAGE_ID: id, QUOTE_ID: quoteId, CREATED_AT: createdAt, UPDATED_AT: updatedAt,
        EDITED_AT: editedAt, REPLY_COUNT: count, ROW_KIND: kind } = row;
      if (!chatPositiveId(id) || (quoteId !== null && !chatPositiveId(quoteId)) ||
          !isChatUtc(createdAt) || !isChatUtc(updatedAt) || (editedAt !== null && !isChatUtc(editedAt)) ||
          typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 ||
          (kind !== 0 && kind !== 1)) v2ServiceUnavailable();
      return { id, quoteId, createdAt, updatedAt, editedAt, count, kind };
    });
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
    const [root, ...replies] = mapped;
    if (!root || root.message_id !== rootId || root.thread_root_id !== null ||
        replies.some(row => row.thread_root_id !== rootId)) v2ServiceUnavailable();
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
    if (isError(error) && error.statusCode === 404) {
      const data = error.data;
      if (typeof data === 'object' && data !== null && 'code' in data && data.code === 40401) return null;
    }
    v2ServiceUnavailable();
  }
}
