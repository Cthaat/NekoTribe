/**
 * 通话历史分页读取服务（v2）。
 * 在 Oracle 只读事务中按 `(ended_at DESC, call_id BINARY DESC)` 游标查询当前用户在 90 天保留期内、
 * 所属私聊会话未删除且双方账号活跃、无双向拉黑关系的通话记录。
 * 所有返回行均经过严格格式校验，发现底层异常或脏数据时统一降级为 503。
 */
import type { Connection } from 'oracledb';
import type { H3Event } from 'h3';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2Ok, v2Rows, type V2DbRecord } from '~/server/utils/v2';
import { activeDirectParticipants, readableDirectConversation } from './chat-direct-visibility';
import { chatDiscoveryId, chatDiscoveryQuery, chatPositiveId, chatUtcFormat, isChatUtc } from './chat-discovery-read';
import { requireRecordedCallHistory } from './call-history-schema';
import { callHistoryRetention, isCallId, isCallMode, isCallOutcome, oracleCallClock } from './call-history-values';

/**
 * 解析并校验通话历史列表的查询参数。
 * 仅允许 `limit`（默认 20，最大 50）、`before_at` 与 `before_call_id`；游标两字段必须成对出现且格式合法。
 */
export function callHistoryQuery(event: H3Event) {
  const query = chatDiscoveryQuery(event, ['limit', 'before_at', 'before_call_id']);
  const limit = query.has('limit') ? chatDiscoveryId(query.get('limit') ?? undefined) : 20;
  const beforeAt = query.get('before_at');
  const beforeCallId = query.get('before_call_id');
  // 禁止只传半个游标或非法时间/UUID 格式，确保键集分页无歧义
  if (limit > 50 || (beforeAt === null) !== (beforeCallId === null) ||
      (beforeAt !== null && (!isChatUtc(beforeAt) || !isCallId(beforeCallId)))) v2BadRequest('分页参数错误');
  return { limit, beforeAt, beforeCallId };
}

/**
 * 校验并映射单条数据库通话历史行；任一字段不满足契约（ID、方向、模式、结果或微秒 UTC）即触发 503。
 */
function mapCall(row: V2DbRecord) {
  const { CALL_ID: callId, CONVERSATION_ID: conversationId, PEER_ID: peerId, DIRECTION: direction,
    MODE: mode, OUTCOME: outcome, INVITED_AT: invitedAt, ANSWERED_AT: answeredAt, ENDED_AT: endedAt } = row;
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

/**
 * 在只读事务快照内读取指定用户的通话历史，并生成 `next_before` 游标分页元信息。
 * 采用 `limit + 1` 探针判断是否存在下一页，且使用 `NLS_SORT=BINARY` 保证同微秒下的 `call_id` 排序稳定。
 */
export async function v2ReadCallHistory(
  connection: Connection, userId: number, { limit, beforeAt, beforeCallId }: ReturnType<typeof callHistoryQuery>
) {
  try {
    // 使用只读事务保证 Schema 校验与历史列表读取处于同一一致快照
    await connection.execute('SET TRANSACTION READ ONLY');
    await requireRecordedCallHistory(connection);
    const rows = await v2Rows(connection, `
      WITH bounds AS (
        SELECT ${oracleCallClock} AS now_utc,
               TO_TIMESTAMP(:before_at, '${chatUtcFormat}') AS before_utc,
               NLSSORT(:before_call_id, 'NLS_SORT=BINARY') AS before_key
        FROM dual
      )
      SELECT page.call_id, page.conversation_id, page.peer_id, page.direction, page.mode, page.outcome,
             TO_CHAR(page.invited_at, '${chatUtcFormat}') AS invited_at,
             TO_CHAR(page.answered_at, '${chatUtcFormat}') AS answered_at,
             TO_CHAR(page.ended_at, '${chatUtcFormat}') AS ended_at
      FROM (
        SELECT h.call_id, h.conversation_id, h.mode, h.outcome, h.invited_at, h.answered_at, h.ended_at,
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
    // 多取 1 条用于准确判定 has_next，实际仅返回前 limit 条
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
