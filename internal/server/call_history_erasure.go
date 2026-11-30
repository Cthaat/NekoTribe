package server

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

const insertCallSuppressionSQL = `INSERT INTO n_call_replay_suppression(call_id,reject_until)
 VALUES (:call_id,TO_TIMESTAMP(:reject_until,'` + chatThreadOracleTimestamp + `'))`
const eraseCallHistorySQL = `DELETE FROM n_call_history WHERE call_id=:call_id AND conversation_id=:conversation_id`

// EraseApprovedCallHistory is for the existing authorized management process.
// The caller supplies its previously verified call identity and terminal time
// to permit an exact retry, and owns both authorization and Commit.
func EraseApprovedCallHistory(ctx context.Context, tx *sql.Tx, cfg RefreshConfig, conv int64, callID string, expectedEndedMS int64) error {
	if !usableChatReadID(conv) || !webRTCClientID.MatchString(callID) || expectedEndedMS <= 0 {
		return errCallFactConflict
	}
	if err := readyB22Catalog(ctx, tx, cfg.callHistory.catalog, "call-history"); err != nil {
		return err
	}
	low, high, _, err := lockedCallConversation(ctx, tx, conv)
	if err != nil {
		return err
	}
	now, err := currentCallOracleTime(ctx, tx)
	if err != nil {
		return err
	}
	if time.UnixMilli(expectedEndedMS).After(now) {
		return errCallFactConflict
	}
	until := replayUntil(expectedEndedMS)
	if !validChatReadCursorTime(until) {
		return errCallFactConflict
	}
	expired := until <= now.UTC().Format(chatThreadCursorLayout)
	existing, err := storedCallTerminal(ctx, tx, callID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	present := err == nil
	if present && (callDBID(existing.Conversation) != conv || existing.Ended != expectedEndedMS ||
		min(callDBID(existing.Caller), callDBID(existing.Callee)) != low || max(callDBID(existing.Caller), callDBID(existing.Callee)) != high) {
		return errCallFactConflict
	}
	id := sql.Named("call_id", callID)
	if !expired {
		var marked string
		err = tx.QueryRowContext(ctx, callHistoryMarkerSQL, id).Scan(&marked)
		switch {
		case err == nil && marked != until:
			return errCallFactConflict
		case err == nil:
		case present && errors.Is(err, sql.ErrNoRows):
			if err := writeOneChatRow(ctx, tx, insertCallSuppressionSQL, id, sql.Named("reject_until", until)); err != nil {
				return err
			}
		default:
			return err
		}
	}
	if !present {
		return nil
	}
	return writeOneChatRow(ctx, tx, eraseCallHistorySQL, id, sql.Named("conversation_id", conv))
}

const purgeCallHistorySQL = `DELETE FROM n_call_history WHERE ROWID IN
 (SELECT rid FROM (SELECT ROWID AS rid FROM n_call_history WHERE ended_at<=TO_TIMESTAMP(:cutoff,'` + chatThreadOracleTimestamp + `')
 ORDER BY ended_at,call_id) WHERE ROWNUM<=128) AND ended_at<=TO_TIMESTAMP(:cutoff,'` + chatThreadOracleTimestamp + `')`
const purgeCallSuppressionSQL = `DELETE FROM n_call_replay_suppression WHERE ROWID IN
 (SELECT rid FROM (SELECT ROWID AS rid FROM n_call_replay_suppression WHERE reject_until<=TO_TIMESTAMP(:stamp,'` + chatThreadOracleTimestamp + `')
 ORDER BY reject_until,call_id) WHERE ROWNUM<=128) AND reject_until<=TO_TIMESTAMP(:stamp,'` + chatThreadOracleTimestamp + `')`

func (s OracleSessions) purgeCallHistory(ctx context.Context, cfg callHistoryConfig) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := readyB22Catalog(ctx, tx, cfg.catalog, "call-history"); err != nil {
		return err
	}
	now, err := currentCallOracleTime(ctx, tx)
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, purgeCallHistorySQL, sql.Named("cutoff", now.Add(-callHistoryWindow).Format(chatThreadCursorLayout))); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, purgeCallSuppressionSQL, sql.Named("stamp", now.Format(chatThreadCursorLayout))); err != nil {
		return err
	}
	return tx.Commit()
}
