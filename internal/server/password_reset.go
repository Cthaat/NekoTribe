// 本文件实现基于邮箱 OTP 验证码的密码重置流程（passwordReset 端点及 Oracle 原子事务 ResetPasswordAtomic）。
// 安全不变量：验证 OTP 后在单个数据库事务内以 CAS 方式一次性消耗验证码、更新新密码 bcrypt 哈希，
// 并级联吊销该账号所有活跃会话、未消费的双因素挑战与受信任设备，防止旧凭据残留。
package server

import (
	"context"
	"database/sql"
	"net/http"

	"golang.org/x/crypto/bcrypt"
)

// passwordResetStore 定义重置密码所需的 OTP 查询与原子重置事务能力。
type passwordResetStore interface {
	FindOTP(context.Context, string, string, string) (string, bool, error)
	ResetPasswordAtomic(context.Context, string, string, string, string) (int, error)
}

// ResetPasswordAtomic 的执行结果状态枚举：已提交、OTP 已失效/被抢先消耗、目标用户不存在。
const (
	resetCommitted = iota
	resetExpired
	resetUserMissing
)

// 原子重置密码事务涉及的 5 条 SQL：
// 1. CAS 消费 OTP（将哈希覆写为 '!consumed!' 并立即令 expires_at 失效，杜绝并发重放）；
// 2. 按邮箱更新用户密码哈希；
// 3. 级联吊销该用户的全部登录会话、未完成 2FA 挑战与 2FA 信任设备。
const claimResetOTPSQL = `UPDATE n_auth_otp_events SET verified_at = CURRENT_TIMESTAMP, expires_at = CURRENT_TIMESTAMP, verification_code_hash = '!consumed!' WHERE account = :account AND otp_type = 'password_reset' AND verification_id = :verification_id AND verification_code_hash = :code_hash AND expires_at > CURRENT_TIMESTAMP`
const resetPasswordSQL = `UPDATE n_users SET password_hash = :password_hash WHERE email = :email`
const revokeResetSessionsSQL = `UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND revoked_at IS NULL`
const invalidateResetChallengesSQL = `UPDATE n_auth_two_factor_challenges SET consumed_at = CURRENT_TIMESTAMP WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND consumed_at IS NULL`
const revokeResetDevicesSQL = `UPDATE n_user_two_factor_trusted_devices SET revoked_at = CURRENT_TIMESTAMP WHERE user_id IN (SELECT user_id FROM n_users WHERE email = :email) AND revoked_at IS NULL`

// ResetPasswordAtomic 在独占连接事务内原子执行「消费 OTP -> 更新密码 -> 吊销会话与 2FA 信任状态」；
// 若 OTP 已被并发消费或过期返回 resetExpired，若邮箱无对应用户返回 resetUserMissing 并由 defer 回滚 OTP 消费。
func (s OracleSessions) ResetPasswordAtomic(ctx context.Context, email, id, codeHash, newHash string) (outcome int, err error) {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return 0, errSessionStore
	}
	// 显式检查归还连接时的错误，防止连接损坏掩盖事务状态。
	defer func() {
		if conn.Close() != nil {
			outcome, err = 0, errSessionStore
		}
	}()
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return 0, errSessionStore
	}
	defer tx.Rollback()
	// 以 verification_code_hash = :code_hash 与未过期条件做 CAS 占用，避免并发重置请求重复使用同一验证码。
	result, e := tx.ExecContext(ctx, claimResetOTPSQL, sql.Named("account", email), sql.Named("verification_id", id), sql.Named("code_hash", codeHash))
	if e != nil {
		return 0, errSessionStore
	}
	count, e := result.RowsAffected()
	if e != nil || count > 1 {
		return 0, errSessionStore
	}
	if count == 0 {
		return resetExpired, nil
	}
	result, e = tx.ExecContext(ctx, resetPasswordSQL, sql.Named("password_hash", newHash), sql.Named("email", email))
	if e != nil {
		return 0, errSessionStore
	}
	count, e = result.RowsAffected()
	if e != nil || count > 1 {
		return 0, errSessionStore
	}
	if count == 0 {
		return resetUserMissing, nil
	}
	// 密码更新后立即作废旧会话、挂起的 2FA 挑战和受信任设备，强制所有端重新认证。
	for _, statement := range []string{revokeResetSessionsSQL, invalidateResetChallengesSQL, revokeResetDevicesSQL} {
		if _, e = tx.ExecContext(ctx, statement, sql.Named("email", email)); e != nil {
			return 0, errSessionStore
		}
	}
	if e = tx.Commit(); e != nil {
		return 0, errSessionStore
	}
	return resetCommitted, nil
}

// passwordReset 处理密码重置 HTTP 请求：校验必填字段与新密码策略、校验 OTP 并扣减防爆破尝试配额、
// 生成新密码 bcrypt 哈希后调用 ResetPasswordAtomic 完成原子更新与会话吊销。
func passwordReset(w http.ResponseWriter, r *http.Request, repository SessionRepository, limiter OTPAttemptLimiter) {
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	values := make(map[string]string, 4)
	for _, key := range []string{"email", "verification_id", "code", "new_password"} {
		values[key] = loginString(body[key])
		if values[key] == "" {
			respond(w, 400, 40001, key+" 不能为空", nil)
			return
		}
	}
	if !validNewPassword(values["new_password"]) {
		respond(w, 400, 40001, "密码至少需要6个字符", nil)
		return
	}
	store, ok := repository.(passwordResetStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	hash, found, err := store.FindOTP(r.Context(), values["email"], "password_reset", values["verification_id"])
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 400, 40001, "验证码不存在或已过期", nil)
		return
	}
	// 比对验证码前必须通过尝试次数限流守卫，防止绕过 /otp/verify 直接爆破密码重置接口。
	if !requireOTPAttempt(w, r, limiter, values["verification_id"]) {
		return
	}
	if !matchesLoginPassword(hash, values["code"]) {
		respond(w, 401, 40101, "验证码错误", nil)
		return
	}
	// Go bcrypt 实现拒绝超过 72 字节的输入；按经典 bcrypt 语义截断至 72 字节以保持与前端/Node bcrypt 兼容。
	password := []byte(values["new_password"])
	if len(password) > 72 {
		password = password[:72]
	}
	newHash, err := bcrypt.GenerateFromPassword(password, 10)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	outcome, err := store.ResetPasswordAtomic(r.Context(), values["email"], values["verification_id"], hash, string(newHash))
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if outcome == resetExpired {
		respond(w, 400, 40001, "验证码不存在或已过期", nil)
		return
	}
	if outcome == resetUserMissing {
		respond(w, 404, 40401, "用户不存在", nil)
		return
	}
	if outcome != resetCommitted {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	respond(w, 200, 200, "password reset success", nil)
}
