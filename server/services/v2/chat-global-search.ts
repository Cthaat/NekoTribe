import type { Connection } from 'oracledb';
import type { H3Event } from 'h3';
import policy from '../../../specifications/requirements/chat-message-search.json';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2One, v2Ok, v2Rows, type V2DbRecord } from '~/server/utils/v2';
import {
  channelManagementRoles, channelMemberFrom, channelMemberEligibility,
  channelMessageEligibility, channelMessageUtc, readableChannelMessages
} from './chat-channel-visibility';
import {
  chatDiscoveryId, chatDiscoveryQuery, chatPositiveId, chatUtcFormat, isChatUtc,
  provenChannelClock, requireChatOffset, requireRecordedChatThreads
} from './chat-discovery-read';

const sourceRank = { channel: 2, direct: 1 } as const;
const rangeTimestamp = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function rangeUtc(raw: string | null): string | null {
  if (raw === null) return null;
  const match = rangeTimestamp.exec(raw);
  if (!match || match[0] !== raw) v2BadRequest('时间参数错误');
  const [, second, fraction = '', zone] = match;
  if (!second || !zone || !isChatUtc(second + '.000000Z')) v2BadRequest('时间参数错误');
  // The offset shifts the whole second. Keep the untouched microseconds.
  const instant = new Date(second + zone);
  if (Number.isNaN(instant.getTime())) v2BadRequest('时间参数错误');
  const utc = instant.toISOString().split('.')[0] + '.' + fraction.padEnd(6, '0') + 'Z';
  if (!isChatUtc(utc)) v2BadRequest('时间参数错误');
  return utc;
}

export function chatGlobalSearchQuery(event: H3Event) {
  const query = chatDiscoveryQuery(event,
    ['q', 'scope', 'sender_id', 'start_at', 'end_at', 'before_at', 'before_kind', 'before_id', 'limit']);
  const keyword = query.get('q')?.trim();
  if (!keyword || Buffer.byteLength(keyword, 'utf8') > policy.max_keyword_bytes) v2BadRequest('q 参数错误');

  const scope = query.get('scope') ?? 'all';
  if (scope !== 'all' && scope !== 'channel' && scope !== 'direct') v2BadRequest('scope 参数错误');

  const startAt = rangeUtc(query.get('start_at'));
  const endAt = rangeUtc(query.get('end_at'));
  if (startAt !== null && endAt !== null && startAt >= endAt) v2BadRequest('开始时间须早于结束时间');

  const beforeAt = query.get('before_at');
  const beforeKind = query.get('before_kind');
  const beforeId = query.has('before_id') ? chatDiscoveryId(query.get('before_id') ?? undefined) : null;
  let beforeRank: number | null = null;
  if (beforeAt !== null || beforeKind !== null || beforeId !== null) {
    if (!isChatUtc(beforeAt) || (beforeKind !== 'channel' && beforeKind !== 'direct') || beforeId === null) {
      v2BadRequest('分页参数错误');
    }
    beforeRank = sourceRank[beforeKind];
  }

  const senderId = query.has('sender_id') ? chatDiscoveryId(query.get('sender_id') ?? undefined) : null;
  const limit = query.has('limit') ? chatDiscoveryId(query.get('limit') ?? undefined) : 20;
  if (limit > 50) v2BadRequest('分页参数错误');
  return { keyword, scope, senderId, startAt, endAt, beforeAt, beforeRank, beforeId, limit };
}

const channelCtes = `
  membership AS (
    SELECT c.channel_id, c.group_id,
           SYS_EXTRACT_UTC(FROM_TZ(gm.joined_at, :member_offset)) AS joined_utc
    ${channelMemberFrom}
    WHERE ${channelMemberEligibility}
      AND (c.is_private = 0 OR gm.role IN (${channelManagementRoles}))
  ), eligible_channel AS (
    SELECT m.message_id, m.channel_id, m.author_id AS sender_id, m.content, ${channelMessageUtc} AS created_utc, m.thread_root_id
    FROM n_chat_messages m
    JOIN membership ON membership.channel_id = m.channel_id AND membership.group_id = m.group_id
    WHERE ${channelMessageEligibility}
  ), readable_channel AS (${readableChannelMessages})`;

const channelHits = `
  SELECT c.message_id, c.channel_id, CAST(NULL AS NUMBER) AS conversation_id, c.sender_id, c.content,
         c.created_utc,
         ${sourceRank.channel} AS source_rank
  FROM readable_channel c`;

// Same current participant, active account and two-way block conditions as
// direct_typing_peer. Stored messages from outside that pair are never visible.
const directHits = `
  SELECT m.message_id, CAST(NULL AS NUMBER) AS channel_id, m.conversation_id, m.sender_id, m.content,
         SYS_EXTRACT_UTC(FROM_TZ(m.created_at, :direct_offset)) AS created_utc,
         ${sourceRank.direct} AS source_rank
  FROM n_direct_conversations c
  JOIN n_users lo ON lo.user_id = c.user_low_id AND lo.is_active = 1 AND lo.status = 'active'
  JOIN n_users hi ON hi.user_id = c.user_high_id AND hi.is_active = 1 AND hi.status = 'active'
  JOIN n_direct_messages m ON m.conversation_id = c.conversation_id
    AND m.sender_id IN (c.user_low_id, c.user_high_id) AND m.is_deleted = 0
  WHERE c.is_deleted = 0 AND :user_id IN (c.user_low_id, c.user_high_id)
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = c.user_low_id AND b.target_user_id = c.user_high_id)
         OR (b.user_id = c.user_high_id AND b.target_user_id = c.user_low_id)
    )`;

function provenDirectOffset(): string {
  // The current schema has no per-viewer deletion authority. During draft
  // acceptance require proof that neither the data nor its writers carry that state.
  if (process.env.NEKO_NUXT_CHAT_SEARCH_DIRECT_POLICY !== 'verified-no-personal-removal') v2ServiceUnavailable();
  return requireChatOffset(process.env.NEKO_NUXT_CHAT_SEARCH_DIRECT_UTC_OFFSET);
}

function searchHit(row: V2DbRecord) {
  const { MESSAGE_ID: messageId, CHANNEL_ID: channelId, CONVERSATION_ID: conversationId,
    SENDER_ID: senderId, CONTENT: content, CREATED_AT: createdAt, SOURCE_RANK: rank } = row;
  if (!chatPositiveId(messageId) || !chatPositiveId(senderId) ||
      typeof content !== 'string' || !isChatUtc(createdAt)) v2ServiceUnavailable();
  const common = { message_id: messageId, sender_id: senderId, content, created_at: createdAt };
  if (rank === sourceRank.channel && chatPositiveId(channelId) && conversationId === null) {
    return { ...common, kind: 'channel' as const, channel_id: channelId, conversation_id: null };
  }
  if (rank === sourceRank.direct && channelId === null && chatPositiveId(conversationId)) {
    return { ...common, kind: 'direct' as const, channel_id: null, conversation_id: conversationId };
  }
  v2ServiceUnavailable();
}

export async function v2SearchChatMessages(
  connection: Connection, userId: number, query: ReturnType<typeof chatGlobalSearchQuery>
) {
  const includeChannel = query.scope !== 'direct';
  const includeDirect = query.scope !== 'channel';
  const channelClock = includeChannel ? provenChannelClock() : null;
  const sourceBindings = {
    ...(channelClock ? { channel_offset: channelClock.channelOffset, member_offset: channelClock.memberOffset } : {}),
    ...(includeDirect ? { direct_offset: provenDirectOffset() } : {})
  };
  const sources = [includeChannel ? channelHits : '', includeDirect ? directHits : ''].filter(Boolean).join('\nUNION ALL\n');
  try {
    await connection.execute('SET TRANSACTION READ ONLY');
    if (includeChannel) {
      await requireRecordedChatThreads(connection);
    } else if (!await v2One(connection,
      "SELECT 1 FROM dual WHERE USER = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')")) {
      v2ServiceUnavailable();
    }

    const rows = await v2Rows(connection, `
      WITH ${includeChannel ? channelCtes + ',' : ''}
      hits AS (${sources}),
      bounds AS (
        SELECT TO_TIMESTAMP(:start_at, '${chatUtcFormat}') AS start_utc,
               TO_TIMESTAMP(:end_at, '${chatUtcFormat}') AS end_utc,
               TO_TIMESTAMP(:before_at, '${chatUtcFormat}') AS before_utc
        FROM dual
      )
      SELECT m.message_id, m.channel_id, m.conversation_id, m.sender_id, m.content, m.source_rank,
             TO_CHAR(m.created_utc, '${chatUtcFormat}') AS created_at
      FROM (
        SELECT h.* FROM hits h CROSS JOIN bounds b
        WHERE 1 = 1
          ${policy.sql.keyword.replaceAll('{message}', 'h')}
          AND (:sender_id IS NULL OR h.sender_id = :sender_id)
          AND (b.start_utc IS NULL OR h.created_utc >= b.start_utc)
          AND (b.end_utc IS NULL OR h.created_utc < b.end_utc)
          AND (b.before_utc IS NULL OR h.created_utc < b.before_utc OR
            (h.created_utc = b.before_utc AND (h.source_rank < :before_rank OR
              (h.source_rank = :before_rank AND h.message_id < :before_id))))
        ORDER BY h.created_utc DESC, h.source_rank DESC, h.message_id DESC
      ) m WHERE ROWNUM <= :sample_size
      ORDER BY m.created_utc DESC, m.source_rank DESC, m.message_id DESC
    `, {
      ...sourceBindings, user_id: userId, search_keyword: query.keyword, sender_id: query.senderId,
      start_at: query.startAt, end_at: query.endAt, before_at: query.beforeAt, before_rank: query.beforeRank,
      before_id: query.beforeId, sample_size: query.limit + 1
    });
    const page = rows.slice(0, query.limit).map(searchHit);
    const hasNext = rows.length > query.limit;
    const last = page.at(-1);
    await connection.commit();
    return { ...v2Ok(page), meta: {
      has_next: hasNext,
      next_before: hasNext && last
        ? { before_at: last.created_at, before_kind: last.kind, before_id: last.message_id }
        : null
    } };
  } catch {
    try { await connection.rollback(); } catch { /* Preserve the sanitized error. */ }
    v2ServiceUnavailable();
  }
}
