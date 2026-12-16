// 本文件负责 OTP 验证码核验流程（verifyOTP 端点及 Oracle 查询/标记实现）。
// 核心步骤：校验请求参数 -> 查询最新一条未过期 OTP 的哈希 -> 预占防爆破尝试配额 ->
// 执行 bcrypt 校验 -> 回写 verified_at 并读取数据库确认时间返回给客户端。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"
)

// otpVerificationStore 定义验证码核验阶段所需的查询、标记已验证与回读验证时间接口。
type otpVerificationStore interface {
	FindOTP(context.Context, string, string, string) (string, bool, error)
	MarkOTPVerified(context.Context, string) error
	OTPVerifiedAt(context.Context, string) (*time.Time, error)
}

// 查询未过期最新 OTP 哈希、写入验证时间戳以及回读 verified_at 的 Oracle SQL。
const findOTPSQL = `SELECT verification_code_hash FROM n_auth_otp_events WHERE account = :account AND otp_type = :otp_type AND verification_id = :verification_id AND expires_at > CURRENT_TIMESTAMP ORDER BY created_at DESC FETCH FIRST 1 ROWS ONLY`
const markOTPSQL = `UPDATE n_auth_otp_events SET verified_at = CURRENT_TIMESTAMP WHERE verification_id = :verification_id`
const readOTPSQL = `SELECT verified_at FROM n_auth_otp_events WHERE verification_id = :verification_id`

// FindOTP 按账号、业务类型与 verification_id 查找未过期的最新一条 OTP 哈希；
// 记录不存在或已过期时返回 ("", false, nil)，数据库异常返回 errSessionStore。
func (s OracleSessions) FindOTP(ctx context.Context, account, kind, id string) (string, bool, error) {
	var hash sql.NullString
	err := s.DB.QueryRowContext(ctx, findOTPSQL, sql.Named("account", account), sql.Named("otp_type", kind), sql.Named("verification_id", id)).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errSessionStore
	}
	return hash.String, true, nil
}

// MarkOTPVerified 将指定 verification_id 的 verified_at 标记为数据库当前时间。
func (s OracleSessions) MarkOTPVerified(ctx context.Context, id string) error {
	_, err := s.execute(ctx, markOTPSQL, sql.Named("verification_id", id))
	return err
}

// OTPVerifiedAt 回读数据库记录的 verified_at 时间戳；未找到或字段为 NULL 时返回 (nil, nil)。
func (s OracleSessions) OTPVerifiedAt(ctx context.Context, id string) (*time.Time, error) {
	var at sql.NullTime
	err := s.DB.QueryRowContext(ctx, readOTPSQL, sql.Named("verification_id", id)).Scan(&at)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errSessionStore
	}
	if !at.Valid {
		return nil, nil
	}
	return &at.Time, nil
}

// verifyOTP 处理前端提交的验证码校验请求：先验证记录存在且未过期，再消耗一次尝试配额并比对 bcrypt 哈希，
// 通过后标记已验证并返回 UTC 毫秒格式的 verified_at。
func verifyOTP(w http.ResponseWriter, r *http.Request, repository SessionRepository, config RefreshConfig) {
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	account := loginString(body["account"])
	if account == "" {
		respond(w, 400, 40001, "account 不能为空", nil)
		return
	}
	kind := loginString(body["type"])
	if kind == "" {
		respond(w, 400, 40001, "type 不能为空", nil)
		return
	}
	if kind != "register" && kind != "password_reset" && kind != "change_email" {
		respond(w, 400, 40001, "type 参数错误", nil)
		return
	}
	id := loginString(body["verification_id"])
	if id == "" {
		respond(w, 400, 40001, "verification_id 不能为空", nil)
		return
	}
	code := loginString(body["code"])
	if code == "" {
		respond(w, 400, 40001, "code 不能为空", nil)
		return
	}
	store, ok := repository.(otpVerificationStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 先确认存在有效未过期的验证码记录，避免无效 verification_id 污染尝试次数限流键。
	hash, found, err := store.FindOTP(r.Context(), account, kind, id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 400, 40001, "验证码不存在或已过期", nil)
		return
	}
	// 必须在执行 bcrypt 比对之前扣减尝试次数，防止并发或重复猜测绕过 5 次上限。
	if !requireOTPAttempt(w, r, config.OTPAttemptLimiter, id) {
		return
	}
	if !matchesLoginPassword(hash, code) {
		respond(w, 401, 40101, "验证码错误", nil)
		return
	}
	if err = store.MarkOTPVerified(r.Context(), id); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	at, err := store.OTPVerifiedAt(r.Context(), id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 若回读未取到数据库时间戳（例如测试桩或极端竞态），回退到服务端时钟兜底。
	if at == nil {
		now := config.clock()
		at = &now
	}
	respond(w, 200, 200, "success", map[string]interface{}{"account": account, "verified": true, "verified_at": at.UTC().Format("2006-01-02T15:04:05.000Z")})
}
