import type { Connection } from 'oracledb';
import type { H3Event } from 'h3';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2Ok, v2Rows, type V2DbRecord } from '~/server/utils/v2';
import { activeDirectParticipants, readableDirectConversation } from './chat-direct-visibility';
import { chatDiscoveryId, chatDiscoveryQuery, chatPositiveId, chatUtcFormat, isChatUtc } from './chat-discovery-read';
import { requireRecordedCallHistory } from './call-history-schema';
import { callHistoryRetention, isCallId, isCallMode, isCallOutcome, oracleCallClock } from './call-history-values';

export function callHistoryQuery(event: H3Event) {
  const query = chatDiscoveryQuery(event, ['limit', 'before_at', 'before_call_id']);
  const limit = query.has('limit') ? chatDiscoveryId(query.get('limit') ?? undefined) : 20;
  const beforeAt = query.get('before_at');
  const beforeCallId = query.get('before_call_id');
  if (limit > 50 || (beforeAt === null) !== (beforeCallId === null) ||
      (beforeAt !== null && (!isChatUtc(beforeAt) || !isCallId(beforeCallId)))) v2BadRequest('分页参数错误');
  return { limit, beforeAt, beforeCallId };
}

function mapCall(row: V2DbRecord) {
  const { CALL_ID: callId, CONVERSATION_ID: conversationId, PEER_ID: peerId, DIRECTION: direction,
    CALL_MODE: mode, OUTCOME: outcome, INVITED_AT: invitedAt, ANSWERED_AT: answeredAt, ENDED_AT: endedAt } = row;
  if (!isCallId(callId) || !chatPositiveId(conversationId) || !chatPositiveId(peerId) ||
      (direction !== 'incoming' && direction !== 'outgoing') || !isCallMode(mode) || !isCallOutcome(outcome) ||
      !isChatUtc(invitedAt) || !isChatUtc(endedAt) || (answeredAt !== null && !isChatUtc(answeredAt))) {
    v2ServiceUnavailable();
  }
  return {
    call_id: callId, conversation_id: conversationId, peer_id: peerId, direction, mode, outcome,
    invited_at: invitedAt, answered_at: answeredAt, ended_at: endedAt
  };
}

export async function v2ReadCallHistory(
  connection: Connection, userId: number, { limit, beforeAt, beforeCallId }: ReturnType<typeof callHistoryQuery>
) {
  try {
    await connection.execute('SET TRANSACTION READ ONLY');
    await requireRecordedCallHistory(connection);
    const rows = await v2Rows(connection, `
      WITH bounds AS (
        SELECT ${oracleCallClock} AS now_utc,
               TO_TIMESTAMP(:before_at, '${chatUtcFormat}') AS before_utc,
               NLSSORT(:before_call_id, 'NLS_SORT=BINARY') AS before_key
        FROM dual
      )
      SELECT page.call_id, page.conversation_id, page.peer_id, page.direction, page.call_mode, page.outcome,
             TO_CHAR(page.invited_at, '${chatUtcFormat}') AS invited_at,
             TO_CHAR(page.answered_at, '${chatUtcFormat}') AS answered_at,
             TO_CHAR(page.ended_at, '${chatUtcFormat}') AS ended_at
      FROM (
        SELECT h.call_id, h.conversation_id, h.call_mode, h.outcome, h.invited_at, h.answered_at, h.ended_at,
               CASE WHEN h.caller_id = :user_id THEN h.callee_id ELSE h.caller_id END AS peer_id,
               CASE WHEN h.caller_id = :user_id THEN 'outgoing' ELSE 'incoming' END AS direction,
               NLSSORT(h.call_id, 'NLS_SORT=BINARY') AS call_key
        FROM n_call_history h
        JOIN n_direct_conversations c ON c.conversation_id = h.conversation_id
        ${activeDirectParticipants}
        CROSS JOIN bounds b
        WHERE ${readableDirectConversation} AND :user_id IN (h.caller_id, h.callee_id)
          AND LEAST(h.caller_id, h.callee_id) = c.user_low_id AND GREATEST(h.caller_id, h.callee_id) = c.user_high_id
          AND h.ended_at > b.now_utc - ${callHistoryRetention} AND h.ended_at <= b.now_utc
          AND (b.before_utc IS NULL OR h.ended_at < b.before_utc OR
            (h.ended_at = b.before_utc AND NLSSORT(h.call_id, 'NLS_SORT=BINARY') < b.before_key))
        ORDER BY h.ended_at DESC, call_key DESC
      ) page WHERE ROWNUM <= :sample_size
      ORDER BY page.ended_at DESC, page.call_key DESC
    `, { user_id: userId, before_at: beforeAt, before_call_id: beforeCallId, sample_size: limit + 1 });
    const records = rows.slice(0, limit).map(mapCall);
    const hasNext = rows.length > limit;
    const last = records.at(-1);
    await connection.commit();
    return { ...v2Ok(records), meta: {
      has_next: hasNext, next_before: hasNext && last
        ? { before_at: last.ended_at, before_call_id: last.call_id }
        : null
    } };
  } catch {
    try { await connection.rollback(); } catch { /* Preserve the sanitized error. */ }
    v2ServiceUnavailable();
  }
}
