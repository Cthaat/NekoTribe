package server

import (
	"context"
	"database/sql"
)

const callOracleUTC = `SYS_EXTRACT_UTC(SYSTIMESTAMP)`
const callRetention = `INTERVAL '90' DAY`

const readCallHistorySQL = `WITH ` + chatReadDirectAudienceCTE + `, clock AS (SELECT ` + callOracleUTC + ` AS stamp FROM dual)
SELECT h.call_id,h.conversation_id,
 CASE WHEN h.caller_id=:viewer_id THEN h.callee_id ELSE h.caller_id END,
 CASE WHEN h.caller_id=:viewer_id THEN 'outgoing' ELSE 'incoming' END,
 h.mode,h.outcome,
 TO_CHAR(h.invited_at,'` + chatThreadOracleTimestamp + `'),
 TO_CHAR(h.answered_at,'` + chatThreadOracleTimestamp + `'),
 TO_CHAR(h.ended_at,'` + chatThreadOracleTimestamp + `')
FROM n_call_history h JOIN direct_audience a ON a.conversation_id=h.conversation_id
 CROSS JOIN clock c
WHERE ((h.caller_id=a.user_low_id AND h.callee_id=a.user_high_id)
 OR (h.caller_id=a.user_high_id AND h.callee_id=a.user_low_id))
 AND h.ended_at<=c.stamp AND h.ended_at>c.stamp-` + callRetention + `
 AND (:before_id IS NULL OR h.ended_at<TO_TIMESTAMP(:before_at,'` + chatThreadOracleTimestamp + `')
 OR (h.ended_at=TO_TIMESTAMP(:before_at,'` + chatThreadOracleTimestamp + `')
  AND NLSSORT(h.call_id,'NLS_SORT=BINARY')<NLSSORT(:before_id,'NLS_SORT=BINARY')))
ORDER BY h.ended_at DESC,NLSSORT(h.call_id,'NLS_SORT=BINARY') DESC FETCH FIRST :sample_count ROWS ONLY`

func (s OracleSessions) ReadCallHistory(ctx context.Context, viewer int64, page callHistoryPage, cfg callHistoryConfig) ([]callHistoryEntry, error) {
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, errSessionStore
	}
	defer tx.Rollback()
	if err := readyB22Catalog(ctx, tx, cfg.catalog, "call-history"); err != nil {
		return nil, err
	}
	return collectChatRows(ctx, tx, readCallHistorySQL, []any{
		sql.Named("viewer_id", viewer), sql.Named("before_id", nullablePostString(page.before.ID)),
		sql.Named("before_at", nullablePostString(page.before.At)), sql.Named("sample_count", page.limit+1),
	}, func(row *sql.Rows) (callHistoryEntry, error) {
		var entry callHistoryEntry
		var answered sql.NullString
		err := row.Scan(&entry.ID, &entry.Conversation, &entry.Peer, &entry.Direction, &entry.Mode, &entry.Outcome,
			&entry.InvitedAt, &answered, &entry.EndedAt)
		if err != nil || !webRTCClientID.MatchString(entry.ID) || !usableChatReadID(entry.Conversation) ||
			!usableChatReadID(entry.Peer) || !validChatReadCursorTime(entry.InvitedAt) || !validChatReadCursorTime(entry.EndedAt) ||
			answered.Valid && !validChatReadCursorTime(answered.String) {
			return callHistoryEntry{}, errSessionStore
		}
		entry.AnsweredAt = nullableString(answered)
		return entry, nil
	})
}
