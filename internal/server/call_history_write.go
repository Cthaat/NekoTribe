// call_history_write.go 实现 B2.2 通话终态事实向 Oracle 的权威幂等写入（recordCallTerminal）：
// 在事务内校验保留期窗口、锁定单聊会话核对参与者、检查防重放抑制表与既有历史记录一致性，
// 并在 INSERT 中二次核对数据库 UTC 窗口，确保仅在确认提交或可安全丢弃时返回 nil 以授权 Redis ACK。
package server

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"time"
)

// callHistoryWindow 定义通话历史在 Oracle 中的 90 天保留窗口。
const callHistoryWindow = 90 * 24 * time.Hour

// errCallFactConflict 表示终态事实与数据库状态、时钟边界或既有记录冲突，须阻断 ACK 并交由人工/权威核查。
var errCallFactConflict = errors.New("call terminal needs authoritative review")

// 单聊会话行锁、防重放抑制查询、历史记录读取与带内联保留期窗口校验的插入 SQL。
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

// currentCallOracleTime 从当前数据库事务获取权威 UTC 毫秒级时钟。
func currentCallOracleTime(ctx context.Context, tx *sql.Tx) (time.Time, error) {
	var now string
	if err := tx.QueryRowContext(ctx, `SELECT TO_CHAR(`+callOracleUTC+`,'`+chatThreadOracleTimestamp+`') FROM dual`).Scan(&now); err != nil {
		return time.Time{}, err
	}
	return time.Parse(chatThreadCursorLayout, now)
}

// lockedCallConversation 锁定指定单聊会话行并返回规范顺序的双方用户 ID 及软删状态。
func lockedCallConversation(ctx context.Context, tx *sql.Tx, conv int64) (low, high int64, deleted bool, err error) {
	var soft int
	err = tx.QueryRowContext(ctx, callHistoryLockSQL, sql.Named("conversation_id", conv)).Scan(&low, &high, &soft)
	return low, high, soft != 0, err
}

// storedCallTerminal 按 call_id 读取 Oracle 已落库的通话事实，并将时间戳严格解析为整毫秒 UnixMillis 供幂等比对。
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

// replayUntil 计算已擦除通话的防重放抑制截止时间（ended_at + 90 天）。
func replayUntil(ended int64) string {
	return time.UnixMilli(ended).UTC().Add(callHistoryWindow).Format(chatThreadCursorLayout)
}

// recordCallTerminal 将单条 Redis 终态事实幂等落库至 Oracle：
// 返回 nil 即授权调用方 ACK Redis；任何事实冲突或未知提交错误都必须返回非空 error，使记录留在 pending 队列待重试校验。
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
	// 结束时间晚于 Oracle 时钟属于异常时钟漂移或伪造事实，阻断落库；超出 90 天窗口则可直接授权 ACK 丢弃。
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
	// 检查是否命中合规擦除留下的防重放抑制标记：截止时间一致说明属正常重试直接 ACK，不一致则报冲突。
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
	// 幂等检查：若该 call_id 已落库且字段完全等价则直接授权 ACK，存在任何字段分歧则报冲突。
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
		// 若等锁期间跨过 90 天窗口导致条件插入 0 行，重读数据库时钟确认已过窗口后授权 ACK，否则报冲突。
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
