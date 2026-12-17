import type { Connection } from 'oracledb';
import { v2Execute, v2One, type V2DbRecord } from '~/server/utils/v2';
import { chatUtcFormat, isChatUtc } from './chat-discovery-read';
import { requireRecordedCallHistory } from './call-history-schema';
import { callHistoryRetention, oracleCallClock } from './call-history-values';
import { decodeCallTerminal, type CallTerminalFact } from './call-terminal-fact';

// Exact Oracle integer text, independent of JavaScript's safe integer range.
const idFormat = 'FM9999999999999999999';

class CallHistoryConflict extends Error {
  constructor() { super('Call history evidence is unavailable or inconsistent'); }
}

async function lockedConversation(connection: Connection, fact: CallTerminalFact) {
  const row = await v2One(connection, `
    SELECT TO_CHAR(user_low_id, '${idFormat}') AS user_low_id,
           TO_CHAR(user_high_id, '${idFormat}') AS user_high_id, is_deleted
    FROM n_direct_conversations
    WHERE conversation_id = TO_NUMBER(:conversation_id) FOR UPDATE WAIT 2
  `, { conversation_id: fact.conversationId });
  if (!row) return null;
  const callerFirst = BigInt(fact.callerId) < BigInt(fact.calleeId);
  const [lowId, highId] = callerFirst ? [fact.callerId, fact.calleeId] : [fact.calleeId, fact.callerId];
  if (row.USER_LOW_ID !== lowId || row.USER_HIGH_ID !== highId ||
      (row.IS_DELETED !== 0 && row.IS_DELETED !== 1)) throw new CallHistoryConflict();
  return row;
}

async function eventWindow(connection: Connection, fact: CallTerminalFact) {
  const row = await v2One(connection, `
    SELECT TO_CHAR(${oracleCallClock}, '${chatUtcFormat}') AS now_utc,
           TO_CHAR(TO_TIMESTAMP(:ended_at, '${chatUtcFormat}') + ${callHistoryRetention},
                   '${chatUtcFormat}') AS reject_until
    FROM dual
  `, { ended_at: fact.endedAt });
  if (!row || !isChatUtc(row.NOW_UTC) || !isChatUtc(row.REJECT_UNTIL) || fact.endedAt > row.NOW_UTC) {
    throw new CallHistoryConflict();
  }
  return { rejectUntil: row.REJECT_UNTIL, expired: row.REJECT_UNTIL <= row.NOW_UTC };
}

function storedCall(connection: Connection, callId: string) {
  return v2One(connection, `
    SELECT TO_CHAR(conversation_id, '${idFormat}') AS conversation_id,
           TO_CHAR(caller_id, '${idFormat}') AS caller_id,
           TO_CHAR(callee_id, '${idFormat}') AS callee_id, call_mode, outcome,
           TO_CHAR(invited_at, '${chatUtcFormat}') AS invited_at,
           TO_CHAR(answered_at, '${chatUtcFormat}') AS answered_at,
           TO_CHAR(ended_at, '${chatUtcFormat}') AS ended_at
    FROM n_call_history WHERE call_id = :call_id
  `, { call_id: callId });
}

function sameCall(row: V2DbRecord, fact: CallTerminalFact): boolean {
  return row.CONVERSATION_ID === fact.conversationId && row.CALLER_ID === fact.callerId &&
    row.CALLEE_ID === fact.calleeId && row.CALL_MODE === fact.mode && row.OUTCOME === fact.outcome &&
    row.INVITED_AT === fact.invitedAt && row.ANSWERED_AT === fact.answeredAt && row.ENDED_AT === fact.endedAt;
}

async function matchingSuppression(connection: Connection, callId: string, rejectUntil: string) {
  const row = await v2One(connection, `
    SELECT TO_CHAR(reject_until, '${chatUtcFormat}') AS reject_until
    FROM n_call_replay_suppression WHERE call_id = :call_id
  `, { call_id: callId });
  if (row && row.REJECT_UNTIL !== rejectUntil) throw new CallHistoryConflict();
  return row !== null;
}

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

/** The queue can acknowledge only after this returns. A failed commit response
 * leaves the original bytes pending so a later attempt can prove the outcome. */
export function persistCallTerminal(connection: Connection, fact: CallTerminalFact) {
  return historyTransaction(connection, async () => {
    const conversation = await lockedConversation(connection, fact);
    const { rejectUntil, expired } = await eventWindow(connection, fact);
    const existing = await storedCall(connection, fact.callId);
    if (existing && !sameCall(existing, fact)) throw new CallHistoryConflict();
    if (!conversation || conversation.IS_DELETED === 1) return 'revoked';
    if (expired) return 'expired';
    if (await matchingSuppression(connection, fact.callId, rejectUntil)) {
      if (existing) throw new CallHistoryConflict();
      return 'suppressed';
    }
    if (existing) return 'already-recorded';

    const wrote = await v2Execute(connection, `
      INSERT INTO n_call_history (call_id, conversation_id, caller_id, callee_id, call_mode, outcome,
                                  invited_at, answered_at, ended_at)
      VALUES (:call_id, TO_NUMBER(:conversation_id), TO_NUMBER(:caller_id), TO_NUMBER(:callee_id), :call_mode, :outcome,
              TO_TIMESTAMP(:invited_at, '${chatUtcFormat}'), TO_TIMESTAMP(:answered_at, '${chatUtcFormat}'),
              TO_TIMESTAMP(:ended_at, '${chatUtcFormat}'))
    `, {
      call_id: fact.callId, conversation_id: fact.conversationId, caller_id: fact.callerId, callee_id: fact.calleeId,
      call_mode: fact.mode, outcome: fact.outcome, invited_at: fact.invitedAt, answered_at: fact.answeredAt, ended_at: fact.endedAt
    }, false);
    if (wrote !== 1) throw new CallHistoryConflict();
    return 'recorded';
  });
}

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

export function sweepExpiredCallHistory(connection: Connection) {
  return historyTransaction(connection, async () => {
    const clock = await v2One(connection, `SELECT TO_CHAR(${oracleCallClock}, '${chatUtcFormat}') AS now_utc FROM dual`);
    if (!clock || !isChatUtc(clock.NOW_UTC)) throw new CallHistoryConflict();
    const cutoff = `TO_TIMESTAMP(:now_utc, '${chatUtcFormat}') - ${callHistoryRetention}`;
    const until = `TO_TIMESTAMP(:now_utc, '${chatUtcFormat}')`;
    await v2Execute(connection, `
      DELETE FROM n_call_history WHERE ended_at <= ${cutoff} AND ROWID IN (
        SELECT rid FROM (SELECT ROWID AS rid FROM n_call_history
          WHERE ended_at <= ${cutoff} ORDER BY ended_at, call_id) WHERE ROWNUM <= 128
      )
    `, { now_utc: clock.NOW_UTC }, false);
    await v2Execute(connection, `
      DELETE FROM n_call_replay_suppression WHERE reject_until <= ${until} AND ROWID IN (
        SELECT rid FROM (SELECT ROWID AS rid FROM n_call_replay_suppression
          WHERE reject_until <= ${until} ORDER BY reject_until, call_id) WHERE ROWNUM <= 128
      )
    `, { now_utc: clock.NOW_UTC }, false);
  });
}
