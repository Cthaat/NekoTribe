// email_change.go 负责已登录用户更换绑定邮箱的 HTTP 处理与 Oracle 原子换绑事务。
// 核心流程：鉴权触活会话 -> 校验新邮箱格式与占用 -> 查验并限流核对 change_email OTP -> 单事务内原子消费验证码、更新邮箱并回读 UTC 验证时间。
// 关键不变量：OTP 消费语句附带原始哈希与未过期条件并将哈希覆写为 '!consumed!' 防重放；并发邮箱唯一冲突（ORA-00001）回滚并返回 409。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	oracleErrors "github.com/oracle/go-oracledb/v26/oracle/errors"
)

// emailChangeData 表示换绑邮箱成功后返回给客户端的新邮箱及 UTC 格式验证时间戳。
type emailChangeData struct {
	Email      string `json:"email"`
	VerifiedAt string `json:"email_verified_at"`
}

// 原子换绑事务的业务结果枚举：提交成功、OTP 过期/已消耗、用户缺失、邮箱唯一键冲突。
const (
	emailCommitted = iota
	emailExpired
	emailUserMissing
	emailConflict
)

// emailChangeStore 定义换绑邮箱所需的查重、OTP 查询与原子换绑仓储能力。
type emailChangeStore interface {
	EmailInUse(context.Context, int64, string) (bool, error)
	FindOTP(context.Context, string, string, string) (string, bool, error)
	ChangeEmailAtomic(context.Context, int64, string, string, string) (emailChangeData, int, error)
}

// 换绑邮箱相关 SQL：排除自身查重、原子核销未过期 OTP、更新用户邮箱以及按 UTC ISO-8601 回读验证时间。
const emailInUseSQL = `SELECT COUNT(*) FROM n_users WHERE email = :email AND user_id != :user_id`
const claimEmailOTPSQL = `UPDATE n_auth_otp_events SET verified_at = CURRENT_TIMESTAMP, expires_at = CURRENT_TIMESTAMP, verification_code_hash = '!consumed!' WHERE account = :account AND otp_type = 'change_email' AND verification_id = :verification_id AND verification_code_hash = :code_hash AND expires_at > CURRENT_TIMESTAMP`
const updateEmailSQL = `UPDATE n_users SET email = :email, email_verified_at = CURRENT_TIMESTAMP WHERE user_id = :user_id`
const readEmailSQL = `SELECT email, TO_CHAR(FROM_TZ(email_verified_at, SESSIONTIMEZONE) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS email_verified_at FROM n_users WHERE user_id = :user_id`

// EmailInUse 检查目标邮箱是否已被除当前用户外的其他账号占用。
func (s OracleSessions) EmailInUse(ctx context.Context, user int64, email string) (bool, error) {
	var count int64
	if err := s.DB.QueryRowContext(ctx, emailInUseSQL, sql.Named("email", email), sql.Named("user_id", user)).Scan(&count); err != nil || count < 0 {
		return false, errSessionStore
	}
	return count > 0, nil
}

// ChangeEmailAtomic 在单一事务内原子消费 OTP、更新用户邮箱并回读 UTC 验证时间；
// 通过命名返回值配合 defer 捕获回滚或连接关闭故障，确保不会对上层谎报成功。
func (s OracleSessions) ChangeEmailAtomic(ctx context.Context, user int64, email, id, hash string) (data emailChangeData, outcome int, err error) {
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return data, 0, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			data, outcome, err = emailChangeData{}, 0, errSessionStore
		}
	}()
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return data, 0, errSessionStore
	}
	committed := false
	defer func() {
		if !committed {
			if e := tx.Rollback(); e != nil && !errors.Is(e, sql.ErrTxDone) {
				data, outcome, err = emailChangeData{}, 0, errSessionStore
			}
		}
	}()
	// 1) 按邮箱、verification_id、原始哈希及未过期条件 CAS 消费验证码，防止并发重复提交。
	result, e := tx.ExecContext(ctx, claimEmailOTPSQL, sql.Named("account", email), sql.Named("verification_id", id), sql.Named("code_hash", hash))
	if e != nil {
		return data, 0, errSessionStore
	}
	count, e := result.RowsAffected()
	if e != nil || count < 0 || count > 1 {
		return data, 0, errSessionStore
	}
	if count == 0 {
		return data, emailExpired, nil
	}
	// 2) 更新用户邮箱；若并发被他人抢先注册/换绑触发唯一约束（ORA-00001），回滚事务并返回冲突结果。
	result, e = tx.ExecContext(ctx, updateEmailSQL, sql.Named("email", email), sql.Named("user_id", user))
	if e != nil {
		var oracleError oracleErrors.SQLError
		if errors.As(e, &oracleError) && oracleError.ErrorCode() == "ORA-00001" {
			return data, emailConflict, nil
		}
		return data, 0, errSessionStore
	}
	count, e = result.RowsAffected()
	if e != nil || count < 0 || count > 1 {
		return data, 0, errSessionStore
	}
	if count == 0 {
		return data, emailUserMissing, nil
	}
	// 3) 同事务回读最新邮箱与 UTC 验证时间戳并校验一致性，确认无误后提交并刷新未读缓存。
	var readEmail sql.NullString
	var at sql.NullString
	if e = tx.QueryRowContext(ctx, readEmailSQL, sql.Named("user_id", user)).Scan(&readEmail, &at); e != nil || !readEmail.Valid || readEmail.String != email || !at.Valid || at.String == "" {
		return data, 0, errSessionStore
	}
	data = emailChangeData{Email: email, VerifiedAt: at.String}
	if e = tx.Commit(); e != nil {
		return emailChangeData{}, 0, errSessionStore
	}
	committed = true
	unreadCommitted(ctx, user)
	return data, emailCommitted, nil
}

// changeEmail 处理用户更换邮箱 HTTP 请求，串联令牌鉴权、参数/占用校验、OTP 限流核验及原子换绑提交。
func changeEmail(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, limiter OTPAttemptLimiter) {
	// 校验访问令牌并触活当前会话。
	token := accessToken(r)
	if token == "" {
		respond(w, 401, 40101, "请先登录", nil)
		return
	}
	claims, e := codec.Verify(token, auth.Access)
	if e != nil {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	if count, e := repository.Touch(r.Context(), claims); e != nil || count != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	// 校验三个必填字符串字段非空。
	values := make(map[string]string, 3)
	for _, key := range []string{"new_email", "verification_id", "code"} {
		values[key] = loginString(body[key])
		if values[key] == "" {
			respond(w, 400, 40001, key+" 不能为空", nil)
			return
		}
	}
	store, ok := repository.(emailChangeStore)
	if !validNewEmail(values["new_email"]) {
		respond(w, 400, 40001, "邮箱格式错误", nil)
		return
	}
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 预检邮箱占用与有效 OTP；命中后再计入 OTP 尝试限流并比对验证码哈希，避免无效 ID 消耗配额或跳过暴力破解防护。
	used, e := store.EmailInUse(r.Context(), claims.UserID, values["new_email"])
	if e != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if used {
		respond(w, 409, 40901, "邮箱已被使用", nil)
		return
	}
	hash, found, e := store.FindOTP(r.Context(), values["new_email"], "change_email", values["verification_id"])
	if e != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 400, 40001, "验证码不存在或已过期", nil)
		return
	}
	if !requireOTPAttempt(w, r, limiter, values["verification_id"]) {
		return
	}
	if !matchesLoginPassword(hash, values["code"]) {
		respond(w, 401, 40101, "验证码错误", nil)
		return
	}
	// 执行最终原子换绑，并将并发窗口内的过期/冲突/用户缺失状态映射为对应 HTTP 响应。
	data, outcome, e := store.ChangeEmailAtomic(r.Context(), claims.UserID, values["new_email"], values["verification_id"], hash)
	if e != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	switch outcome {
	case emailExpired:
		respond(w, 400, 40001, "验证码不存在或已过期", nil)
	case emailUserMissing:
		respond(w, 404, 40401, "用户不存在", nil)
	case emailConflict:
		respond(w, 409, 40901, "邮箱已被使用", nil)
	case emailCommitted:
		respond(w, 200, 200, "success", data)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
}
