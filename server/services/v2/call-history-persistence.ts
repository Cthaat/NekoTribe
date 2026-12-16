/**
 * 通话终态事实的 Oracle 持久化、合规擦除与过期清理服务（v2）。
 * 核心机制：通过 `FOR UPDATE WAIT 2` 行锁绑定私聊会话与参与双方，校验数据库 UTC 时钟窗口（90 天保留期），
 * 并借助 `n_call_replay_suppression` 抑制表防止已擦除记录被队列重试重放恢复。
 * 上游由 `call-history-worker.ts` 消费 Redis 队列调用，所有写操作均在显式事务提交后才允许队列 ACK。
 */
import type { Connection } from 'oracledb';
import { v2Execute, v2One, type V2DbRecord } from '~/server/utils/v2';
import { chatUtcFormat, isChatUtc } from './chat-discovery-read';
import { requireRecordedCallHistory } from './call-history-schema';
import { callHistoryRetention, oracleCallClock } from './call-history-values';
import { decodeCallTerminal, type CallTerminalFact } from './call-terminal-fact';

// Exact Oracle integer text, independent of JavaScript's safe integer range.
/** 将 Oracle NUMBER 格式化为无前导空格的精确十进制整数文本，规避 JS 53 位安全整数精度限制。 */
const idFormat = 'FM9999999999999999999';

/** 表示通话历史持久化/擦除过程中发现证据缺失、参与者不匹配或并发状态不一致的内部冲突错误。 */
class CallHistoryConflict extends Error {
  constructor() { super('Call history evidence is unavailable or inconsistent'); }
}

/**
 * 行级锁定目标私聊会话（最多等待 2 秒），并校验主被叫双方 ID 与会话 `user_low_id`/`user_high_id` 严格一致。
 * 会话不存在时返回 `null`；若参与者不匹配或 `is_deleted` 非 0/1 则视为数据冲突抛错。
 */
async function lockedConversation(connection: Connection, fact: CallTerminalFact) {
  const row = await v2One(connection, `
    SELECT TO_CHAR(user_low_id, '${idFormat}') AS user_low_id,
           TO_CHAR(user_high_id, '${idFormat}') AS user_high_id, is_deleted
    FROM n_direct_conversations
    WHERE conversation_id = TO_NUMBER(:conversation_id) FOR UPDATE WAIT 2
  `, { conversation_id: fact.conversationId });
  if (!row) return null;
  // 使用 BigInt 比较避免大 ID 在 Number 转换中丢失低位精度
  const callerFirst = BigInt(fact.callerId) < BigInt(fact.calleeId);
  const [lowId, highId] = callerFirst ? [fact.callerId, fact.calleeId] : [fact.calleeId, fact.callerId];
  if (row.USER_LOW_ID !== lowId || row.USER_HIGH_ID !== highId ||
      (row.IS_DELETED !== 0 && row.IS_DELETED !== 1)) throw new CallHistoryConflict();
  return row;
}

/**
 * 基于数据库 UTC 时钟校验终态结束时间不晚于当前时间，并计算重放抑制截止时间（`ended_at + 90 天`）及是否已过保留期。
 */
async function eventWindow(connection: Connection, fact: CallTerminalFact) {
  const row = await v2One(connection, `
    SELECT TO_CHAR(${oracleCallClock}, '${chatUtcFormat}') AS now_utc,
           TO_CHAR(TO_TIMESTAMP(:ended_at, '${chatUtcFormat}') + ${callHistoryRetention},
                   '${chatUtcFormat}') AS reject_until
    FROM dual
  `, { ended_at: fact.endedAt });
  // 若终态结束时间超前于数据库当前时钟，视为时钟异常或伪造事实，拒绝落库
  if (!row || !isChatUtc(row.NOW_UTC) || !isChatUtc(row.REJECT_UNTIL) || fact.endedAt > row.NOW_UTC) {
    throw new CallHistoryConflict();
  }
  return { rejectUntil: row.REJECT_UNTIL, expired: row.REJECT_UNTIL <= row.NOW_UTC };
}

/** 按 `call_id` 读取已持久化的通话历史记录，并将大整数 ID 与微秒时间戳格式化为精确文本。 */
function storedCall(connection: Connection, callId: string) {
  return v2One(connection, `
    SELECT TO_CHAR(conversation_id, '${idFormat}') AS conversation_id,
           TO_CHAR(caller_id, '${idFormat}') AS caller_id,
           TO_CHAR(callee_id, '${idFormat}') AS callee_id, mode, outcome,
           TO_CHAR(invited_at, '${chatUtcFormat}') AS invited_at,
           TO_CHAR(answered_at, '${chatUtcFormat}') AS answered_at,
           TO_CHAR(ended_at, '${chatUtcFormat}') AS ended_at
    FROM n_call_history WHERE call_id = :call_id
  `, { call_id: callId });
}

/** 逐字段比对库中既有记录与当前终态事实，用于判别重试是否完全幂等一致。 */
function sameCall(row: V2DbRecord, fact: CallTerminalFact): boolean {
  return row.CONVERSATION_ID === fact.conversationId && row.CALLER_ID === fact.callerId &&
    row.CALLEE_ID === fact.calleeId && row.MODE === fact.mode && row.OUTCOME === fact.outcome &&
    row.INVITED_AT === fact.invitedAt && row.ANSWERED_AT === fact.answeredAt && row.ENDED_AT === fact.endedAt;
}

/**
 * 查询 `call_id` 是否存在重放抑制记录；若存在但 `reject_until` 与本次事实推算不一致则抛出冲突。
 */
async function matchingSuppression(connection: Connection, callId: string, rejectUntil: string) {
  const row = await v2One(connection, `
    SELECT TO_CHAR(reject_until, '${chatUtcFormat}') AS reject_until
    FROM n_call_replay_suppression WHERE call_id = :call_id
  `, { call_id: callId });
  if (row && row.REJECT_UNTIL !== rejectUntil) throw new CallHistoryConflict();
  return row !== null;
}

/**
 * 通话历史写事务包装器：先确认 Schema 与迁移记录完整，执行后显式提交，任何错误均回滚并重抛。
 */
async function historyTransaction<T>(connection: Connection, action: () => Promise<T>): Promise<T> {
  try {
    await requireRecordedCallHistory(connection);
    const result = await action();
    await connection.commit();
    return result;
  } catch (error) {
    try { await connection.rollback(); } catch { /* The next retry must verify the outcome. */ }
    throw error;
  }
}

/**
 * 将单条通话终态事实幂等持久化到 Oracle，返回最终处置状态（`revoked`/`expired`/`suppressed`/`already-recorded`/`recorded`）。
 * 队列消费者必须等待本函数提交返回后才可 ACK，以确保故障重试可复验落库结果。
 */
/** The queue can acknowledge only after this returns. A failed commit response
 * leaves the original bytes pending so a later attempt can prove the outcome. */
export function persistCallTerminal(connection: Connection, fact: CallTerminalFact) {
  return historyTransaction(connection, async () => {
    const conversation = await lockedConversation(connection, fact);
    const { rejectUntil, expired } = await eventWindow(connection, fact);
    const existing = await storedCall(connection, fact.callId);
    // 同 call_id 已落库但字段不一致说明存在事实篡改或并发协议损坏
    if (existing && !sameCall(existing, fact)) throw new CallHistoryConflict();
    if (!conversation || conversation.IS_DELETED === 1) return 'revoked';
    if (expired) return 'expired';
    // 已进入重放抑制表说明该记录已被合规擦除，禁止再次写回（且库中不应再有残留行）
    if (await matchingSuppression(connection, fact.callId, rejectUntil)) {
      if (existing) throw new CallHistoryConflict();
      return 'suppressed';
    }
    if (existing) return 'already-recorded';

    const wrote = await v2Execute(connection, `
      INSERT INTO n_call_history (call_id, conversation_id, caller_id, callee_id, mode, outcome,
                                  invited_at, answered_at, ended_at)
      VALUES (:call_id, TO_NUMBER(:conversation_id), TO_NUMBER(:caller_id), TO_NUMBER(:callee_id), :mode, :outcome,
              TO_TIMESTAMP(:invited_at, '${chatUtcFormat}'), TO_TIMESTAMP(:answered_at, '${chatUtcFormat}'),
              TO_TIMESTAMP(:ended_at, '${chatUtcFormat}'))
    `, {
      call_id: fact.callId, conversation_id: fact.conversationId, caller_id: fact.callerId, callee_id: fact.calleeId,
      mode: fact.mode, outcome: fact.outcome, invited_at: fact.invitedAt, answered_at: fact.answeredAt, ended_at: fact.endedAt
    }, false);
    if (wrote !== 1) throw new CallHistoryConflict();
    return 'recorded';
  });
}

/**
 * 内部合规擦除事务：根据经审批流程校验过的原始终态 JSON，删除通话历史并在保留期内登记重放抑制。
 * 若会话已不存在则要求库中也不能有残留行；若仍在保留期内且尚未抑制，先插抑制记录再删历史行以防队列重放复活。
 */
/** Internal transaction for an existing approved management process. The
 * process must establish authorization and supply the verified original fact. */
export function eraseApprovedCallHistory(connection: Connection, originalTerminal: string) {
  const fact = decodeCallTerminal(originalTerminal);
  if (!fact) throw new CallHistoryConflict();
  return historyTransaction(connection, async () => {
    const conversation = await lockedConversation(connection, fact);
    const { rejectUntil, expired } = await eventWindow(connection, fact);
    const existing = await storedCall(connection, fact.callId);
    if (existing && !sameCall(existing, fact)) throw new CallHistoryConflict();
    if (!conversation) {
      if (existing) throw new CallHistoryConflict();
      return;
    }
    // 未超 90 天保留期时必须写入抑制记录，阻止 Redis 中尚未 ACK 的原始终态消息重新插入
    if (!expired && !await matchingSuppression(connection, fact.callId, rejectUntil)) {
      if (!existing) throw new CallHistoryConflict();
      const wrote = await v2Execute(connection, `
        INSERT INTO n_call_replay_suppression (call_id, reject_until)
        VALUES (:call_id, TO_TIMESTAMP(:reject_until, '${chatUtcFormat}'))
      `, { call_id: fact.callId, reject_until: rejectUntil }, false);
      if (wrote !== 1) throw new CallHistoryConflict();
    }
    if (existing) {
      const removed = await v2Execute(connection, `
        DELETE FROM n_call_history WHERE call_id = :call_id AND conversation_id = TO_NUMBER(:conversation_id)
      `, { call_id: fact.callId, conversation_id: fact.conversationId }, false);
      if (removed !== 1) throw new CallHistoryConflict();
    }
  });
}

/**
 * 定时清理超过 90 天保留期的通话历史与已过期的重放抑制记录。
 * 通过 ROWID + `ROWNUM <= 128` 分批删除，避免长事务或大范围行锁影响在线读写。
 */
export function sweepExpiredCallHistory(connection: Connection) {
  return historyTransaction(connection, async () => {
    const clock = await v2One(connection, `SELECT TO_CHAR(${oracleCallClock}, '${chatUtcFormat}') AS now_utc FROM dual`);
    if (!clock || !isChatUtc(clock.NOW_UTC)) throw new CallHistoryConflict();
    const cutoff = `TO_TIMESTAMP(:now_utc, '${chatUtcFormat}') - ${callHistoryRetention}`;
    const until = `TO_TIMESTAMP(:now_utc, '${chatUtcFormat}')`;
    // 按 ended_at 与 call_id 确定性排序，每批最多清理 128 条过期通话记录
    await v2Execute(connection, `
      DELETE FROM n_call_history WHERE ended_at <= ${cutoff} AND ROWID IN (
        SELECT rid FROM (SELECT ROWID AS rid FROM n_call_history
          WHERE ended_at <= ${cutoff} ORDER BY ended_at, call_id) WHERE ROWNUM <= 128
      )
    `, { now_utc: clock.NOW_UTC }, false);
    // 同步分批清理已过失效时间的重放抑制记录
    await v2Execute(connection, `
      DELETE FROM n_call_replay_suppression WHERE reject_until <= ${until} AND ROWID IN (
        SELECT rid FROM (SELECT ROWID AS rid FROM n_call_replay_suppression
          WHERE reject_until <= ${until} ORDER BY reject_until, call_id) WHERE ROWNUM <= 128
      )
    `, { now_utc: clock.NOW_UTC }, false);
  });
}
