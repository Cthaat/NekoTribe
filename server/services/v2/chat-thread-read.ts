import type { Connection } from 'oracledb';
import { getRequestURL, isError, type H3Event } from 'h3';
import { requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2Ok, v2Rows } from '~/server/utils/v2';
import { v2ChatThreadAccess, v2HydrateChatThreadMessages } from './chat';

const chatThreadsFeature = 'chat-threads' as SchemaFeature;
const utcPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/;
const utcFormat = 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"';

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !utcPattern.test(value) || value.startsWith('0000')) return false;
  // Date checks the civil second only. Preserve all six digits in the Oracle bind.
  const wholeSecond = value.slice(0, 19) + '.000Z';
  const date = new Date(wholeSecond);
  return !Number.isNaN(date.getTime()) && date.toISOString() === wholeSecond;
}

export function chatThreadId(raw: string | undefined): number {
  const id = Number(raw);
  if (!raw || !/^[1-9][0-9]*$/.test(raw) || !positiveId(id)) v2BadRequest('id 参数错误');
  return id;
}

export function chatThreadPage(event: H3Event) {
  const query = getRequestURL(event).searchParams;
  const allowed = new Set(['limit', 'before_at', 'before_id']);
  for (const key of query.keys()) {
    if (!allowed.delete(key)) v2BadRequest('分页参数错误');
  }
  const limit = query.has('limit') ? chatThreadId(query.get('limit') ?? undefined) : 20;
  const beforeAt = query.get('before_at');
  const beforeId = query.has('before_id') ? chatThreadId(query.get('before_id') ?? undefined) : null;
  if (limit > 50 || (beforeAt === null) !== (beforeId === null) ||
      (beforeAt !== null && !validUtc(beforeAt))) v2BadRequest('分页参数错误');
  return { limit, beforeAt, beforeId };
}

function provenChannelOffset(): string {
  const offset = process.env.NEKO_NUXT_CHAT_THREAD_UTC_OFFSET;
  // Admission is limited to sites that verified a common fixed offset and that
  // joined_at represents the current entitlement for this data set.
  if (process.env.NEKO_NUXT_CHAT_THREAD_JOIN_SOURCE !== 'verified-joined-at' ||
      !offset || !/^(?:[+-](?:0[0-9]|1[01]):[0-5][0-9]|-12:00|\+1[2-3]:[0-5][0-9]|\+14:00)$/.test(offset)) {
    v2ServiceUnavailable();
  }
  return offset;
}

export async function v2ReadChatThread(
  connection: Connection,
  userId: number,
  channelId: number,
  rootId: number,
  { limit, beforeAt, beforeId }: ReturnType<typeof chatThreadPage>
) {
  const offset = provenChannelOffset();
  try {
    await connection.execute('SET TRANSACTION READ ONLY');
    const access = await v2ChatThreadAccess(connection, userId, channelId);
    await requireFeatureSchema(connection, chatThreadsFeature);
    const recorded = await v2Rows(connection,
      `SELECT step_id FROM n_schema_migrations WHERE step_id IN (:root_step, :roster_step)`,
      { root_step: 'b22-chat-thread-root', roster_step: 'b22-chat-thread-roster' });
    if (recorded.length !== 2) v2ServiceUnavailable();
    const rows = await v2Rows(connection, `
      WITH eligible AS (
        SELECT m.message_id, m.thread_root_id, m.reply_to_message_id,
               SYS_EXTRACT_UTC(FROM_TZ(m.created_at, :utc_offset)) AS created_utc,
               SYS_EXTRACT_UTC(FROM_TZ(m.updated_at, :utc_offset)) AS updated_utc,
               CASE WHEN m.edited_at IS NOT NULL
                    THEN SYS_EXTRACT_UTC(FROM_TZ(m.edited_at, :utc_offset)) END AS edited_utc
        FROM n_chat_messages m
        WHERE m.channel_id = :channel_id AND m.group_id = :group_id AND m.is_deleted = 0
          AND m.created_at >= TO_TIMESTAMP(:joined_at, 'YYYY-MM-DD HH24:MI:SS.FF6')
          AND NOT EXISTS (
            SELECT 1 FROM n_user_blocks b
            WHERE (b.user_id = :viewer_id AND b.target_user_id = m.author_id)
               OR (b.user_id = m.author_id AND b.target_user_id = :viewer_id)
          )
      ), readable AS (
        SELECT e.* FROM eligible e
        WHERE e.thread_root_id IS NULL OR EXISTS (
          SELECT 1 FROM eligible parent
          WHERE parent.message_id = e.thread_root_id AND parent.thread_root_id IS NULL
        )
      ), thread_target AS (
        SELECT r.* FROM readable r WHERE r.message_id = :root_id AND r.thread_root_id IS NULL
      ), thread_page AS (
        SELECT * FROM (
          SELECT r.* FROM readable r JOIN thread_target t ON r.thread_root_id = t.message_id
          WHERE :before_at IS NULL OR r.created_utc < TO_TIMESTAMP(:before_at, '${utcFormat}')
             OR (r.created_utc = TO_TIMESTAMP(:before_at, '${utcFormat}') AND r.message_id < :before_id)
          ORDER BY r.created_utc DESC, r.message_id DESC
        ) WHERE ROWNUM <= :sample_size
      ), thread_selection AS (
        SELECT t.*, 0 AS row_kind FROM thread_target t
        UNION ALL
        SELECT p.*, 1 AS row_kind FROM thread_page p
      )
      SELECT s.message_id, s.row_kind, q.message_id AS quote_id,
             TO_CHAR(s.created_utc, '${utcFormat}') AS created_at,
             TO_CHAR(s.updated_utc, '${utcFormat}') AS updated_at,
             TO_CHAR(s.edited_utc, '${utcFormat}') AS edited_at,
             CASE WHEN s.row_kind = 0 THEN (
               SELECT COUNT(*) FROM readable r WHERE r.thread_root_id = :root_id
             ) ELSE 0 END AS reply_count
      FROM thread_selection s
      LEFT JOIN readable q ON q.message_id = s.reply_to_message_id
      ORDER BY s.row_kind, s.created_utc DESC, s.message_id DESC
    `, {
      channel_id: channelId, group_id: access.groupId, viewer_id: userId,
      root_id: rootId, joined_at: access.joinedAt, utc_offset: offset,
      before_at: beforeAt, before_id: beforeId, sample_size: limit + 1
    });

    if (rows.length === 0) {
      await connection.commit();
      return null;
    }

    const messages = rows.slice(0, limit + 1).map(row => {
      const { MESSAGE_ID: id, QUOTE_ID: quoteId, CREATED_AT: createdAt, UPDATED_AT: updatedAt,
        EDITED_AT: editedAt, REPLY_COUNT: count, ROW_KIND: kind } = row;
      if (!positiveId(id) || (quoteId !== null && !positiveId(quoteId)) ||
          !validUtc(createdAt) || !validUtc(updatedAt) || (editedAt !== null && !validUtc(editedAt)) ||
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
