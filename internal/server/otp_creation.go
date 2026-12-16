// 本文件负责 OTP 验证码的生成、持久化与投递流程（createOTP 端点及 Oracle 存储实现）。
// 核心步骤：校验账号/业务类型/发送渠道 -> 通过 Redis 发送限流器预占配额 -> 使用加密随机数生成 6 位验证码与 otp_ 标识 ->
// 计算 bcrypt 哈希并写入 n_auth_otp_events（有效期 300 秒）-> 调用邮件发送器投递明文验证码。
package server

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"golang.org/x/crypto/bcrypt"
	"math/big"
	"net/http"
	"strconv"
	"time"
)

// OTPEvent 表示一条待写入 n_auth_otp_events 的验证码事件记录。
type OTPEvent struct {
	Sequence                         int64
	Account, Kind, Channel, Hash, ID string
	Expires                          time.Time
}

// String 与 GoString 对结构体输出脱敏，防止验证码哈希或账号信息在日志与格式化输出中泄漏。
func (OTPEvent) String() string   { return "OTPEvent [redacted]" }
func (OTPEvent) GoString() string { return "OTPEvent [redacted]" }

// otpCreationStore 定义签发 OTP 所需的数据库序列获取与记录落库能力。
type otpCreationStore interface {
	NextOTPID(context.Context) (int64, error)
	InsertOTP(context.Context, OTPEvent) error
}

// otpMailSender 定义向目标邮箱发送明文 OTP 验证码的外部邮件投递接口。
type otpMailSender interface {
	SendOTP(context.Context, string, string) error
}

// OTP 事件主键序列查询与记录插入 SQL。
const nextOTPSQL = `SELECT seq_otp_event_id.NEXTVAL AS id FROM dual`
const insertOTPSQL = `INSERT INTO n_auth_otp_events (otp_event_id,account,otp_type,send_channel,verification_code_hash,verification_id,expires_at) VALUES (:otp_event_id,:account,:otp_type,:send_channel,:verification_code_hash,:verification_id,:expires_at)`

// NextOTPID 从 Oracle 序列 seq_otp_event_id 申请下一个事件主键 ID。
func (s OracleSessions) NextOTPID(ctx context.Context) (int64, error) {
	var id int64
	if err := s.DB.QueryRowContext(ctx, nextOTPSQL).Scan(&id); err != nil {
		return 0, errSessionStore
	}
	return id, nil
}

// InsertOTP 将已哈希的 OTP 事件记录持久化到 Oracle 表 n_auth_otp_events。
func (s OracleSessions) InsertOTP(ctx context.Context, e OTPEvent) error {
	_, err := s.execute(ctx, insertOTPSQL, sql.Named("otp_event_id", e.Sequence), sql.Named("account", e.Account), sql.Named("otp_type", e.Kind), sql.Named("send_channel", e.Channel), sql.Named("verification_code_hash", e.Hash), sql.Named("verification_id", e.ID), sql.Named("expires_at", e.Expires))
	return err
}

// createOTP 处理验证码签发请求：完成参数校验、限流预占、验证码生成入库与邮件投递，
// 成功时返回脱敏后的 verification_id 与毫秒精度 UTC 过期时间（不回传明文验证码）。
func createOTP(w http.ResponseWriter, r *http.Request, repository SessionRepository, config RefreshConfig) {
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
	// 仅允许注册、重置密码与换绑邮箱三类业务场景。
	if kind != "register" && kind != "password_reset" && kind != "change_email" {
		respond(w, 400, 40001, "type 参数错误", nil)
		return
	}
	// channel 缺省为 email；显式传入标量值时转为字符串后再校验。
	channel := "email"
	switch value := body["channel"].(type) {
	case string:
		channel = value
	case bool:
		channel = fmt.Sprint(value)
	case float64:
		channel = fmt.Sprint(value)
	}
	if channel != "email" && channel != "sms" {
		respond(w, 400, 40001, "channel 参数错误", nil)
		return
	}
	// 短信通道尚未接入，明确返回 501 Not Implemented。
	if channel == "sms" {
		respond(w, 501, 50101, "短信验证码暂不可用", nil)
		return
	}
	store, ok := repository.(otpCreationStore)
	// 注册与换绑邮箱场景强制校验新邮箱格式；重置密码允许兼容历史邮箱账号格式。
	if kind != "password_reset" && !validNewEmail(account) {
		respond(w, 400, 40001, "邮箱格式错误", nil)
		return
	}
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 发送限流器缺失、报错或返回越界等待秒数时按 fail-closed 返回 503。
	if config.OTPSendLimiter == nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	retry, err := config.OTPSendLimiter.ReserveOTP(r.Context(), account)
	if err != nil || retry < 0 || retry > 3600 {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	// 命中冷却期或小时窗口上限时通过 Retry-After 头告知客户端需等待的秒数。
	if retry > 0 {
		w.Header().Set("Retry-After", strconv.FormatInt(retry, 10))
		respond(w, 429, 42901, "验证码发送过于频繁，请稍后重试", nil)
		return
	}
	// 使用 crypto/rand 生成 6 位数字验证码（000000~999999）以及带 otp_ 前缀的唯一验证 ID。
	number, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	code := fmt.Sprintf("%06d", number.Int64())
	id, err := randomUUID()
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	id = "otp_" + id
	// 验证码有效期固定 300 秒（5 分钟），按毫秒截断以与前端/数据库时间格式对齐。
	expiry := config.clock().UTC().Truncate(time.Millisecond).Add(300 * time.Second)
	seq, err := store.NextOTPID(r.Context())
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 仅将 bcrypt（cost=10）哈希落库，不保存明文验证码。
	hash, err := bcrypt.GenerateFromPassword([]byte(code), 10)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 先落库再发信，确保用户收到邮件时服务端已存在可校验记录。
	if err = store.InsertOTP(r.Context(), OTPEvent{Sequence: seq, Account: account, Kind: kind, Channel: channel, Hash: string(hash), ID: id, Expires: expiry}); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if config.otpMailer == nil || config.otpMailer.SendOTP(r.Context(), account, code) != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	respond(w, 200, 200, "success", map[string]string{"account": account, "verification_id": id, "expires_at": expiry.Format("2006-01-02T15:04:05.000Z")})
}
