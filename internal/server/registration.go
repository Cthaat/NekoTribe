// registration.go 实现新用户邮箱注册的 HTTP 处理器与 Oracle 事务落库逻辑。
// 注册流程强依赖已验证且未消费的一次性注册 OTP，并在同一事务内完成 OTP 核销与用户写入，防止重放与并发冲突。
package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"

	"golang.org/x/crypto/bcrypt"
)

// RegistrationRecord 表示待写入 n_users 表的新用户注册记录。
type RegistrationRecord struct {
	UserID                                                                      int64
	Email, Username, PasswordHash, DisplayName, Bio, Location, Phone, BirthDate string
}

// String 与 GoString 对注册记录脱敏，避免日志泄露密码哈希、手机号或邮箱信息。
func (RegistrationRecord) String() string   { return "RegistrationRecord [redacted]" }
func (RegistrationRecord) GoString() string { return "RegistrationRecord [redacted]" }

// registrationStore 抽象用户注册流程所需的数据库查询、序列分配、原子落库与资料回查能力。
type registrationStore interface {
	VerifiedRegistrationOTP(context.Context, string, string) (bool, error)
	RegistrationExists(context.Context, string, string) (bool, error)
	NextRegistrationID(context.Context) (int64, error)
	InsertRegistration(context.Context, RegistrationRecord, string) error
	SelfProfile(context.Context, int64) (SelfUser, bool, error)
}

// 注册相关 SQL：通过 expires_at > created_at 区分未被消费的 OTP，核销时将 expires_at 置回 created_at 使其失效。
const registrationOTPMatchSQL = `WHERE account = :account AND otp_type = 'register' AND verification_id = :verification_id
  AND expires_at > CURRENT_TIMESTAMP AND expires_at > created_at AND verified_at IS NOT NULL`
const verifiedRegistrationOTPSQL = `SELECT verified_at FROM n_auth_otp_events ` + registrationOTPMatchSQL
const claimRegistrationOTPSQL = `UPDATE n_auth_otp_events SET expires_at = created_at ` + registrationOTPMatchSQL
const registrationExistsSQL = `SELECT COUNT(*) AS total FROM n_users WHERE email = :email OR username = :username`
const nextRegistrationIDSQL = `SELECT seq_user_id.NEXTVAL AS id FROM dual`
const insertRegistrationSQL = `INSERT INTO n_users (user_id,email,username,password_hash,display_name,bio,location,phone,birth_date,email_verified_at,status) VALUES (:user_id,:email,:username,:password_hash,:display_name,:bio,:location,:phone,CASE WHEN :birth_date IS NULL THEN NULL ELSE TO_DATE(:birth_date, 'YYYY-MM-DD') END,CURRENT_TIMESTAMP,'active')`

// 领域错误：分别标识注册 OTP 已被消费/过期（422）和并发唯一键冲突（409）。
var errRegistrationOTPMissing = errors.New("registration OTP is no longer available")
var errRegistrationConflict = errors.New("registration account already exists")

// VerifiedRegistrationOTP 检查指定邮箱与 verification_id 对应的注册 OTP 是否已通过校验且仍在有效期内。
func (s OracleSessions) VerifiedRegistrationOTP(ctx context.Context, email, id string) (bool, error) {
	var verified sql.NullTime
	err := s.DB.QueryRowContext(ctx, verifiedRegistrationOTPSQL, sql.Named("account", email), sql.Named("verification_id", id)).Scan(&verified)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, errSessionStore
	}
	return verified.Valid, nil
}

// RegistrationExists 查询邮箱或用户名是否已被现有用户占用。
func (s OracleSessions) RegistrationExists(ctx context.Context, email, username string) (bool, error) {
	var total int64
	err := s.DB.QueryRowContext(ctx, registrationExistsSQL, sql.Named("email", email), sql.Named("username", username)).Scan(&total)
	if err != nil {
		return false, errSessionStore
	}
	return total > 0, nil
}

// NextRegistrationID 从 Oracle 序列 seq_user_id 分配新的用户主键 ID。
func (s OracleSessions) NextRegistrationID(ctx context.Context) (int64, error) {
	var id int64
	if err := s.DB.QueryRowContext(ctx, nextRegistrationIDSQL).Scan(&id); err != nil {
		return 0, errSessionStore
	}
	return id, nil
}

// nullableRegistration 将空字符串映射为 SQL NULL，用于可选资料列写入。
func nullableRegistration(v string) interface{} {
	if v == "" {
		return nil
	}
	return v
}

// InsertRegistration 在单一事务内先原子消费注册 OTP，再插入新用户记录。
// 若插入触发 Oracle 唯一索引冲突（ORA-00001），回滚后复查冲突来源以返回明确的 409 领域错误。
func (s OracleSessions) InsertRegistration(ctx context.Context, r RegistrationRecord, verificationID string) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()
	// 1. 原子消费 OTP（将 expires_at 设为 created_at），防止同一 verification_id 被并发复用。
	claim, err := tx.ExecContext(ctx, claimRegistrationOTPSQL, sql.Named("account", r.Email), sql.Named("verification_id", verificationID))
	if err != nil {
		return errSessionStore
	}
	count, err := claim.RowsAffected()
	if err != nil || count > 1 || count < 0 {
		return errSessionStore
	}
	if count == 0 {
		return errRegistrationOTPMissing
	}
	// 2. 插入新用户并标记邮箱已验证与 active 状态。
	inserted, err := tx.ExecContext(ctx, insertRegistrationSQL,
		sql.Named("user_id", r.UserID), sql.Named("email", r.Email), sql.Named("username", r.Username),
		sql.Named("password_hash", r.PasswordHash), sql.Named("display_name", r.DisplayName),
		sql.Named("bio", nullableRegistration(r.Bio)), sql.Named("location", nullableRegistration(r.Location)),
		sql.Named("phone", nullableRegistration(r.Phone)), sql.Named("birth_date", nullableRegistration(r.BirthDate)))
	if err != nil {
		// 若命中 ORA-00001 唯一约束冲突，先回滚再确认是否为邮箱/用户名并发抢注。
		var unique interface{ ErrorCode() string }
		if errors.As(err, &unique) && unique.ErrorCode() == "ORA-00001" && tx.Rollback() == nil {
			if exists, err := s.RegistrationExists(ctx, r.Email, r.Username); err == nil && exists {
				return errRegistrationConflict
			}
		}
		return errSessionStore
	}
	if count, err := inserted.RowsAffected(); err != nil || count != 1 || tx.Commit() != nil {
		return errSessionStore
	}
	return nil
}

// registrationString 将可选注册字段按 JS 风格转换为字符串，未提供或非标量类型统一视为空串。
func registrationString(v interface{}) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return jsNumberString(x)
	case bool:
		return fmt.Sprint(x)
	default:
		return ""
	}
}

// register 处理用户注册 HTTP 请求：校验必填项、服务条款、格式、OTP 状态与唯一性，
// 使用 bcrypt（兼容 72 字节截断）加密密码并落库，最后回查规范化后的个人资料返回。
func register(w http.ResponseWriter, r *http.Request, repository SessionRepository, config RefreshConfig) {
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	// 校验所有核心必填字段非空。
	values := make(map[string]string, 6)
	for _, key := range []string{"email", "username", "password", "confirm_password", "display_name", "verification_id"} {
		values[key] = loginString(body[key])
		if values[key] == "" {
			respond(w, 400, 40001, key+" 不能为空", nil)
			return
		}
	}
	if agree, ok := body["agree_to_terms"].(bool); !ok || !agree {
		respond(w, 400, 40001, "必须同意服务条款", nil)
		return
	}
	if values["password"] != values["confirm_password"] {
		respond(w, 400, 40001, "两次输入的密码不一致", nil)
		return
	}
	if !validNewPassword(values["password"]) {
		respond(w, 400, 40001, "密码至少需要6个字符", nil)
		return
	}
	store, ok := repository.(registrationStore)
	if !validNewEmail(values["email"]) {
		respond(w, 400, 40001, "邮箱格式错误", nil)
		return
	}
	if !validRegistrationName(values["username"]) {
		respond(w, 400, 40001, "用户名至少需要2个字符", nil)
		return
	}
	if !validRegistrationName(values["display_name"]) {
		respond(w, 400, 40001, "昵称至少需要2个字符", nil)
		return
	}
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 在开销较高的 bcrypt 计算前先快速校验 OTP 已通过且账号未被占用。
	valid, err := store.VerifiedRegistrationOTP(r.Context(), values["email"], values["verification_id"])
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !valid {
		respond(w, 422, 42201, "请先完成验证码校验", nil)
		return
	}
	exists, err := store.RegistrationExists(r.Context(), values["email"], values["username"])
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if exists {
		respond(w, 409, 40901, "邮箱或用户名已被注册", nil)
		return
	}
	id, err := store.NextRegistrationID(r.Context())
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// Go bcrypt 对超 72 字节输入会报错，这里按 bcryptjs/传统 bcrypt 语义截断至前 72 字节。
	password := []byte(values["password"])
	if len(password) > 72 {
		password = password[:72]
	}
	hash, err := bcrypt.GenerateFromPassword(password, 10)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	record := RegistrationRecord{UserID: id, Email: values["email"], Username: values["username"], PasswordHash: string(hash), DisplayName: values["display_name"], Bio: registrationString(body["bio"]), Location: registrationString(body["location"]), Phone: registrationString(body["phone"]), BirthDate: registrationString(body["birth_date"])}
	err = store.InsertRegistration(r.Context(), record, values["verification_id"])
	switch {
	case errors.Is(err, errRegistrationOTPMissing):
		respond(w, 422, 42201, "请先完成验证码校验", nil)
		return
	case errors.Is(err, errRegistrationConflict):
		respond(w, 409, 40901, "邮箱或用户名已被注册", nil)
		return
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 注册成功后回查完整用户资料并对头像地址应用存储 URL 策略。
	profile, found, err := store.SelfProfile(r.Context(), id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "用户不存在", nil)
		return
	}
	profile.AvatarURL, err = normalizeAvatarURL(config.Storage, profile.AvatarURL)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	respond(w, 200, 200, "registration success", map[string]interface{}{"user": profile})
}
