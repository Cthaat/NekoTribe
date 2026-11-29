package server

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"time"
)

const callHistoryWindow = 90 * 24 * time.Hour

var errCallFactConflict = errors.New("call terminal needs authoritative review")

const callHistoryLockSQL = `SELECT user_low_id,user_high_id,is_deleted FROM n_direct_conversations
 WHERE conversation_id=:conversation_id FOR UPDATE`
const callHistoryMarkerSQL = `SELECT TO_CHAR(reject_until,'` + chatThreadOracleTimestamp + `') FROM n_call_replay_suppression WHERE call_id=:call_id`
const callHistoryFactSQL = `SELECT conversation_id,caller_id,callee_id,mode,outcome,
 TO_CHAR(invited_at,'` + chatThreadOracleTimestamp + `'),TO_CHAR(answered_at,'` + chatThreadOracleTimestamp + `'),
 TO_CHAR(ended_at,'` + chatThreadOracleTimestamp + `') FROM n_call_history WHERE call_id=:call_id`
const callHistoryInsertSQL = `INSERT INTO n_call_history
 (call_id,conversation_id,caller_id,callee_id,mode,outcome,invited_at,answered_at,ended_at)
 SELECT :call_id,:conversation_id,:caller_id,:callee_id,:mode,:outcome,
 TO_TIMESTAMP(:invited,'` + chatThreadOracleTimestamp + `'),TO_TIMESTAMP(:answered,'` + chatThreadOracleTimestamp + `'), t.ended_at
 FROM (SELECT TO_TIMESTAMP(:ended,'` + chatThreadOracleTimestamp + `') AS ended_at,` + callOracleUTC + ` AS stamp FROM dual) t
 WHERE t.ended_at <= t.stamp AND t.ended_at > t.stamp-` + callRetention

func currentCallOracleTime(ctx context.Context, tx *sql.Tx) (time.Time, error) {
	var now string
	if err := tx.QueryRowContext(ctx, `SELECT TO_CHAR(`+callOracleUTC+`,'`+chatThreadOracleTimestamp+`') FROM dual`).Scan(&now); err != nil {
		return time.Time{}, err
	}
	return time.Parse(chatThreadCursorLayout, now)
}

func lockedCallConversation(ctx context.Context, tx *sql.Tx, conv int64) (low, high int64, deleted bool, err error) {
	var soft int
	err = tx.QueryRowContext(ctx, callHistoryLockSQL, sql.Named("conversation_id", conv)).Scan(&low, &high, &soft)
	return low, high, soft != 0, err
}

func storedCallTerminal(ctx context.Context, tx *sql.Tx, id string) (callTerminal, error) {
	fact := callTerminal{ID: id}
	var conv, caller, callee int64
	var invited, ended string
	var answered sql.NullString
	err := tx.QueryRowContext(ctx, callHistoryFactSQL, sql.Named("call_id", id)).Scan(&conv, &caller, &callee, &fact.Mode,
		&fact.Outcome, &invited, &answered, &ended)
	if err != nil {
		return fact, err
	}
	millis := func(text string) (int64, error) {
		t, err := time.Parse(chatThreadCursorLayout, text)
		if err != nil || t.Nanosecond()%int(time.Millisecond) != 0 {
			return 0, errCallFactConflict
		}
		return t.UnixMilli(), nil
	}
	fact.Conversation, fact.Caller, fact.Callee = strconv.FormatInt(conv, 10), strconv.FormatInt(caller, 10), strconv.FormatInt(callee, 10)
	if fact.Invited, err = millis(invited); err != nil {
		return fact, err
	}
	if fact.Ended, err = millis(ended); err != nil {
		return fact, err
	}
	if answered.Valid {
		value, err := millis(answered.String)
		if err != nil {
			return fact, err
		}
		fact.Answered = &value
	}
	return fact, nil
}

func replayUntil(ended int64) string {
	return time.UnixMilli(ended).UTC().Add(callHistoryWindow).Format(chatThreadCursorLayout)
}

// A nil error authorizes ACK. Failed or ambiguous commits leave Redis pending
// and the next retry must verify the exact committed facts before ACK.
func (s OracleSessions) recordCallTerminal(ctx context.Context, cfg callHistoryConfig, fact callTerminal) error {
	if !fact.valid() {
		return errCallFactConflict
	}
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
	ended := time.UnixMilli(fact.Ended).UTC()
	if ended.After(now) {
		return errCallFactConflict
	}
	if !ended.After(now.Add(-callHistoryWindow)) {
		return nil
	}
	low, high, deleted, err := lockedCallConversation(ctx, tx, callDBID(fact.Conversation))
	if errors.Is(err, sql.ErrNoRows) {
		// This deployment has proved conversation IDs are never reused.
		return nil
	}
	if err != nil {
		return err
	}
	caller, callee := callDBID(fact.Caller), callDBID(fact.Callee)
	if deleted || min(caller, callee) != low || max(caller, callee) != high {
		return errCallFactConflict
	}
	id := sql.Named("call_id", fact.ID)
	var until string
	err = tx.QueryRowContext(ctx, callHistoryMarkerSQL, id).Scan(&until)
	switch {
	case err == nil:
		if until != replayUntil(fact.Ended) {
			return errCallFactConflict
		}
		return nil
	case !errors.Is(err, sql.ErrNoRows):
		return err
	}
	existing, err := storedCallTerminal(ctx, tx, fact.ID)
	switch {
	case err == nil:
		if !existing.same(fact) {
			return errCallFactConflict
		}
		return nil
	case !errors.Is(err, sql.ErrNoRows):
		return err
	}
	var answer any
	if fact.Answered != nil {
		answer = callDBTime(*fact.Answered)
	}
	rows, err := postTxExecute(ctx, tx, callHistoryInsertSQL, id, sql.Named("conversation_id", callDBID(fact.Conversation)),
		sql.Named("caller_id", caller), sql.Named("callee_id", callee), sql.Named("mode", fact.Mode), sql.Named("outcome", fact.Outcome),
		sql.Named("invited", callDBTime(fact.Invited)), sql.Named("answered", answer), sql.Named("ended", callDBTime(fact.Ended)))
	if err != nil {
		return err
	}
	if rows == 0 {
		// An expiry can cross while we wait for the conversation lock.
		// The INSERT rechecks Oracle UTC in the statement before writing.
		fresh, err := currentCallOracleTime(ctx, tx)
		if err != nil {
			return err
		}
		if !ended.After(fresh.Add(-callHistoryWindow)) {
			return nil
		}
		return errCallFactConflict
	}
	if rows != 1 {
		return errCallFactConflict
	}
	return tx.Commit()
}
