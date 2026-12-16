// factor_management_repository.go 负责双因素认证（2FA）密钥、恢复码、受信设备及用户开关状态的 Oracle 原子事务持久化。
// 核心流程：以旧密文/启用状态为乐观锁条件更新密钥表 -> 按需原子核销恢复码 -> 清理旧恢复码并写入新恢复码或清空受信设备 -> 同步用户设置表并提交。
// 关键不变量：密钥变更与恢复码核销均基于受影响行数检查实现 CAS 并发控制，命中 0 行时分别返回 factorChanged 或 factorRecoveryUsed。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// 2FA 持久化语句集：setup 通过 MERGE 仅在未启用时写入待确认密钥；confirm/disable 以旧密文三元组与 enabled_at 作为乐观锁；
// 其余语句负责清空恢复码/受信设备、写入新恢复码哈希及同步 n_user_settings.two_factor_enabled。
const factorSetupSQL = `MERGE INTO n_user_two_factor_secrets target USING (SELECT :user_id AS user_id FROM dual) src ON (target.user_id = src.user_id) WHEN MATCHED THEN UPDATE SET secret_encrypted = :secret_encrypted, secret_iv = :secret_iv, secret_auth_tag = :secret_auth_tag, confirmed_at = NULL, enabled_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE target.enabled_at IS NULL WHEN NOT MATCHED THEN INSERT (user_id, secret_encrypted, secret_iv, secret_auth_tag) VALUES (:user_id, :secret_encrypted, :secret_iv, :secret_auth_tag)`
const factorConfirmSQL = `UPDATE n_user_two_factor_secrets SET confirmed_at = CURRENT_TIMESTAMP, enabled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND secret_encrypted = :old_encrypted AND secret_iv = :old_iv AND secret_auth_tag = :old_tag AND enabled_at IS NULL`
const factorDisableSQL = `UPDATE n_user_two_factor_secrets SET enabled_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND secret_encrypted = :old_encrypted AND secret_iv = :old_iv AND secret_auth_tag = :old_tag AND enabled_at IS NOT NULL`
const factorClearCodesSQL = `DELETE FROM n_user_two_factor_recovery_codes WHERE user_id = :user_id`
const factorClearDevicesSQL = `DELETE FROM n_user_two_factor_trusted_devices WHERE user_id = :user_id`
const factorSettingsSQL = `MERGE INTO n_user_settings target USING (SELECT :user_id AS user_id FROM dual) src ON (target.user_id = src.user_id) WHEN MATCHED THEN UPDATE SET two_factor_enabled = :enabled, updated_at = CURRENT_TIMESTAMP WHEN NOT MATCHED THEN INSERT (user_id, two_factor_enabled) VALUES (:user_id, :enabled)`
const factorRecoverySQL = `INSERT INTO n_user_two_factor_recovery_codes (recovery_code_id, user_id, code_hash) VALUES (seq_2fa_recovery_code_id.NEXTVAL, :user_id, :code_hash)`

// ApplyFactorMutation 在单事务内原子执行 2FA 的 setup、confirm 或 disable 持久化，并保证恢复码、受信设备与用户配置一致。
func (s OracleSessions) ApplyFactorMutation(ctx context.Context, user int64, m FactorMutation) (outcome int, err error) {
	// 防御性校验动作白名单及 confirm 必须提供完整的 10 条恢复码哈希。
	if m.Action != "setup" && m.Action != "confirm" && m.Action != "disable" {
		return 0, errSessionStore
	}
	if m.Action == "confirm" && len(m.RecoveryHashes) != 10 {
		return 0, errSessionStore
	}
	// 租借独立连接并通过命名返回值 defer 兜底回滚与关闭异常，避免部分失败被吞掉。
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return 0, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			outcome, err = 0, errSessionStore
		}
	}()
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return 0, errSessionStore
	}
	committed := false
	defer func() {
		if !committed {
			if e := tx.Rollback(); e != nil && !errors.Is(e, sql.ErrTxDone) {
				outcome, err = 0, errSessionStore
			}
		}
	}()
	exec := func(query string, args ...interface{}) (int64, error) {
		r, e := tx.ExecContext(ctx, query, args...)
		if e != nil {
			return 0, errSessionStore
		}
		n, e := r.RowsAffected()
		if e != nil || n < 0 {
			return 0, errSessionStore
		}
		return n, nil
	}
	// 1) 按动作更新主密钥表；confirm 与 disable 携带旧加密三元组实现乐观锁防并发覆写。
	query := factorSetupSQL
	args := []interface{}{sql.Named("user_id", user)}
	if m.Action == "setup" {
		args = append(args, sql.Named("secret_encrypted", m.New.Encrypted), sql.Named("secret_iv", m.New.IV), sql.Named("secret_auth_tag", m.New.Tag))
	} else {
		if m.Action == "confirm" {
			query = factorConfirmSQL
		} else {
			query = factorDisableSQL
		}
		args = append(args, sql.Named("old_encrypted", m.Expected.Encrypted), sql.Named("old_iv", m.Expected.IV), sql.Named("old_tag", m.Expected.Tag))
	}
	n, e := exec(query, args...)
	if e != nil || n > 1 {
		return 0, errSessionStore
	}
	// 受影响行数为 0 说明期间 2FA 状态或密钥已被并发操作改变，回滚并提示客户端重试。
	if n == 0 {
		return factorChanged, nil
	}
	// 2) 若通过恢复码关闭 2FA，先原子核销该恢复码；命中 0 行说明恢复码已被并发消费。
	if m.RecoveryID != 0 || m.UsesRecoveryCode {
		n, e = exec(consumeRecoverySQL, sql.Named("recovery_code_id", m.RecoveryID), sql.Named("user_id", user))
		if e != nil || n > 1 {
			return 0, errSessionStore
		}
		if n == 0 {
			return factorRecoveryUsed, nil
		}
	}
	// 3) 清理所有历史恢复码；confirm 写入新生成的 10 条恢复码，setup/disable 则同时清空全部受信设备。
	if _, e = exec(factorClearCodesSQL, sql.Named("user_id", user)); e != nil {
		return 0, errSessionStore
	}
	if m.Action == "confirm" {
		for _, hash := range m.RecoveryHashes {
			n, e = exec(factorRecoverySQL, sql.Named("user_id", user), sql.Named("code_hash", hash))
			if e != nil || n != 1 {
				return 0, errSessionStore
			}
		}
	} else {
		if _, e = exec(factorClearDevicesSQL, sql.Named("user_id", user)); e != nil {
			return 0, errSessionStore
		}
	}
	// 4) 同步 n_user_settings.two_factor_enabled 开关；disable 时仅更新既有设置行（允许设置行尚不存在）。
	query = factorSettingsSQL
	enabled := 0
	if m.Action == "confirm" {
		enabled = 1
	}
	args = []interface{}{sql.Named("user_id", user), sql.Named("enabled", enabled)}
	if m.Action == "disable" {
		query = `UPDATE n_user_settings SET two_factor_enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id`
		args = args[:1]
	}
	n, e = exec(query, args...)
	if e != nil || (m.Action != "disable" && n != 1) {
		return 0, errSessionStore
	}
	if tx.Commit() != nil {
		return 0, errSessionStore
	}
	committed = true
	return factorApplied, nil
}
