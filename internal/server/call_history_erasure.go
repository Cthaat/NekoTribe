// call_history_erasure.go 实现 B2.2 通话历史记录的合规擦除与保留期定时清理：
// 擦除流程在目标通话仍处于 90 天保留期内时同步写入防重放抑制表（n_call_replay_suppression），
// 防止 Redis 异步队列重试将已删除通话重新写回 Oracle；后台清理则分批删除超期历史与过期抑制标记。
package server

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// insertCallSuppressionSQL 与 eraseCallHistorySQL 分别用于写入防重放抑制截止时间及按会话与 call_id 精确删除历史记录。
const insertCallSuppressionSQL = `INSERT INTO n_call_replay_suppression(call_id,reject_until)
 VALUES (:call_id,TO_TIMESTAMP(:reject_until,'` + chatThreadOracleTimestamp + `'))`
const eraseCallHistorySQL = `DELETE FROM n_call_history WHERE call_id=:call_id AND conversation_id=:conversation_id`

// EraseApprovedCallHistory 供已授权管理流程在调用方事务中安全擦除指定通话记录：
// 锁定单聊会话并校验调用方提供的预期结束时间与库内事实一致；若尚在 90 天保留窗口内，
// 先写入或幂等确认 n_call_replay_suppression 抑制记录，再删除 n_call_history 对应行。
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
	// 行锁单聊会话，串行化同一会话下的写入与擦除并获取规范有序的双方用户 ID。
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
	// 若历史记录尚存在，必须核对会话 ID、结束时间与双方参与者完全匹配，避免误删他条记录。
	if present && (callDBID(existing.Conversation) != conv || existing.Ended != expectedEndedMS ||
		min(callDBID(existing.Caller), callDBID(existing.Callee)) != low || max(callDBID(existing.Caller), callDBID(existing.Callee)) != high) {
		return errCallFactConflict
	}
	id := sql.Named("call_id", callID)
	// 未超过 90 天保留窗口时，必须确保存在与之匹配的防重放抑制记录以阻断延迟重放；已过期则无需抑制。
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
	// 记录已不存在且抑制标记已对齐（或已过期）时，视为幂等重试成功。
	if !present {
		return nil
	}
	return writeOneChatRow(ctx, tx, eraseCallHistorySQL, id, sql.Named("conversation_id", conv))
}

// 按 ROWID 每次最多删除 128 条超期历史与已过期的防重放抑制记录，控制单事务撤销段与行锁范围；
// 外层再次附加时间条件，防止子查询扫描与删除之间的并发边界误差。
const purgeCallHistorySQL = `DELETE FROM n_call_history WHERE ROWID IN
 (SELECT rid FROM (SELECT ROWID AS rid FROM n_call_history WHERE ended_at<=TO_TIMESTAMP(:cutoff,'` + chatThreadOracleTimestamp + `')
 ORDER BY ended_at,call_id) WHERE ROWNUM<=128) AND ended_at<=TO_TIMESTAMP(:cutoff,'` + chatThreadOracleTimestamp + `')`
const purgeCallSuppressionSQL = `DELETE FROM n_call_replay_suppression WHERE ROWID IN
 (SELECT rid FROM (SELECT ROWID AS rid FROM n_call_replay_suppression WHERE reject_until<=TO_TIMESTAMP(:stamp,'` + chatThreadOracleTimestamp + `')
 ORDER BY reject_until,call_id) WHERE ROWNUM<=128) AND reject_until<=TO_TIMESTAMP(:stamp,'` + chatThreadOracleTimestamp + `')`

// purgeCallHistory 在单次事务中按 Oracle 当前 UTC 时钟分批清理超过 90 天窗口的历史通话及已失效的抑制记录。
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
