// twofactor_login.go 实现双因素认证（2FA）登录挑战创建、TOTP/恢复码验证及可信设备签发流程。
// 密码验证通过后由 beginTwoFactor 接管：若持有有效可信设备 Cookie 则直接免 2FA 登录，
// 否则下发 5 分钟一次性挑战并在 completeTwoFactor 中完成设备指纹绑定、动态口令/恢复码校验与会话签发。
package server

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// LoginChallenge 表示单次 2FA 登录挑战上下文，绑定设备指纹与已校验密码哈希快照以防并发改密。
type LoginChallenge struct {
	ID                                            string
	UserID                                        int64
	Username                                      string
	Remember                                      bool
	DeviceInfo, Fingerprint, IPAddress, UserAgent string
	ExpiresAt                                     time.Time
	verifiedPasswordHash                          string
}

// FactorSecret 表示用户 2FA 密钥的 AES-GCM 加密三元组及启用状态。
type FactorSecret struct {
	Encrypted, IV, Tag string
	Enabled            bool
}

// RecoveryCode 表示单条未使用的 2FA 一次性恢复码记录及其哈希。
type RecoveryCode struct {
	ID   int64
	Hash string
}

// TwoFactorRepository 定义 2FA 登录阶段所需的挑战创建/查询、密钥读取与恢复码读取接口。
type TwoFactorRepository interface {
	CreateLoginChallenge(context.Context, LoginChallenge) error
	FindLoginChallenge(context.Context, string) (LoginChallenge, bool, error)
	FindFactorSecret(context.Context, int64) (FactorSecret, bool, error)
	FindRecoveryCodes(context.Context, int64) ([]RecoveryCode, error)
}

// factorCompletion 承载 2FA 验证通过后待与会话创建原子提交的核销数据（挑战、密钥快照、恢复码及可选可信设备）。
type factorCompletion struct {
	challenge      LoginChallenge
	verifiedSecret FactorSecret
	recoveryCodeID *int64
	trustedKey     string
	trustedExpiry  time.Time
}

const factorChallengeExpired = "双因素验证已过期，请重新登录"
const trustedDeviceCookie = "nekotribe_trusted_device"
const trustedDeviceLifetime = 30 * 24 * time.Hour

// trustedDeviceKey 校验客户端可信设备 Cookie 格式（"td1_" + 64 位小写 hex），返回用于库表比对的 SHA-256 派生键。
func trustedDeviceKey(r *http.Request) string {
	cookie, err := r.Cookie(trustedDeviceCookie)
	if err != nil || len(cookie.Value) != 68 || !strings.HasPrefix(cookie.Value, "td1_") {
		return ""
	}
	value := cookie.Value[4:]
	if _, err := hex.DecodeString(value); err != nil || value != strings.ToLower(value) {
		return ""
	}
	return "td1_" + refreshHash(cookie.Value)
}

// truncateDevice 按 Unicode 字符数将设备描述或指纹截断至 200 字符上限，避免超长请求头触发数据库列宽错误。
func truncateDevice(value string) string {
	r := []rune(value)
	if len(r) > 200 {
		return string(r[:200])
	}
	return value
}

// beginTwoFactor 在主密码校验通过且账号启用了 2FA 时介入登录流程：
// 优先尝试用可信设备 Cookie 跳过 2FA 直接签发会话；否则实时复检 Schema 并创建 5 分钟有效期的登录挑战。
func beginTwoFactor(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, store LoginRepository, user LoginAccount, account, staleMessage string, remember bool, config RefreshConfig, success loginSuccessResponse) {
	factor, ok := store.(TwoFactorRepository)
	if !ok {
		respond(w, 503, 50301, "双因素登录暂不可用", nil)
		return
	}
	fingerprint := truncateDevice(headerDefault(r, "X-Device-Fingerprint"))
	info := truncateDevice(headerDefault(r, "X-Device-Info"))
	ip := requestIP(r, config.TrustProxy)
	agent := headerDefault(r, "User-Agent")
	// 若客户端携带有效可信设备 Cookie 且服务端核验通过，直接签发登录态结束流程。
	if key := trustedDeviceKey(r); key != "" &&
		issueLogin(w, r, codec, store, user, staleMessage, config, loginSessionOptions{requiredKey: key, success: success}) {
		return
	}
	// Nuxt rechecks readiness before creating a challenge, after the trusted
	// device lookup. Never assume an earlier successful check is still current.
	if err := store.CheckTwoFactorSchema(r.Context()); err != nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	id, err := randomUUID()
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	challenge := LoginChallenge{ID: "2fa_" + id, UserID: user.UserID, Username: user.Username, Remember: remember, DeviceInfo: info, Fingerprint: fingerprint, IPAddress: ip, UserAgent: agent, ExpiresAt: config.clock().UTC().Truncate(time.Millisecond).Add(5 * time.Minute)}
	challenge.verifiedPasswordHash = user.PasswordHash
	if err = factor.CreateLoginChallenge(r.Context(), challenge); err != nil {
		// 若在创建挑战前密码已被并发修改，拒绝生成挑战并返回过期提示。
		if errors.Is(err, errLoginCredentialsChanged) {
			respond(w, 401, 40101, staleMessage, nil)
			return
		}
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	success.send(w, "two factor required", map[string]interface{}{"two_factor_required": true, "challenge_id": challenge.ID, "account": account, "expires_at": challenge.ExpiresAt.Format("2006-01-02T15:04:05.000Z")})
}

// completeTwoFactor 处理 2FA 挑战提交（POST /api/v2/auth/two-factor/challenges[/{id}]）：
// 校验设备指纹一致 -> 解密密钥执行 TOTP 校验（非 6 位数字时回退一次性恢复码）-> 按需生成 30 天可信设备凭证并原子签发会话。
func completeTwoFactor(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, pathID string) {
	body, valid := readLoginBody(r)
	if !valid {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	// URL 路径中的 challenge_id 优先覆盖请求体字段。
	challengeID := loginString(body["challenge_id"])
	if pathID != "" {
		challengeID = pathID
	}
	code := loginString(body["code"])
	if challengeID == "" {
		respond(w, 400, 40001, "challenge_id 不能为空", nil)
		return
	}
	if code == "" {
		respond(w, 400, 40001, "code 不能为空", nil)
		return
	}
	store, ok := repository.(LoginRepository)
	if !ok {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	factor, ok := repository.(TwoFactorRepository)
	if !ok {
		respond(w, 503, 50301, "双因素登录暂不可用", nil)
		return
	}
	if err := store.CheckTwoFactorSchema(r.Context()); err != nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	challenge, found, err := factor.FindLoginChallenge(r.Context(), challengeID)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 严格比对发起挑战与提交验证码时的设备指纹，防止挑战 ID 跨设备劫持。
	storedFingerprint := challenge.Fingerprint
	if storedFingerprint == "" {
		storedFingerprint = "unknown"
	}
	if !found || storedFingerprint != truncateDevice(headerDefault(r, "X-Device-Fingerprint")) {
		respond(w, 401, 40101, factorChallengeExpired, nil)
		return
	}
	// Nuxt rechecks immediately before loading the 2FA secret. A previous
	// readiness result is not cached and cannot authorize a later schema state.
	if err := store.CheckTwoFactorSchema(r.Context()); err != nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	secret, found, err := factor.FindFactorSecret(r.Context(), challenge.UserID)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found || !secret.Enabled {
		respond(w, 422, 42201, "双因素认证尚未启用", nil)
		return
	}
	plain, err := codec.OpenTwoFactorSecret(secret.Encrypted, secret.IV, secret.Tag)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 先执行 TOTP 动态口令校验；若未匹配且输入不是 6 位纯数字，再尝试匹配未使用的恢复码。
	normalized := normalizeFactorCode(code)
	matched, err := verifyTOTP(plain, normalized, config.clock())
	if err != nil {
		respond(w, 400, 40001, "双因素密钥格式错误", nil)
		return
	}
	completion := &factorCompletion{challenge: challenge, verifiedSecret: secret}
	if !matched && !isSixDigits(normalized) {
		codes, err := factor.FindRecoveryCodes(r.Context(), challenge.UserID)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		for _, candidate := range codes {
			if matchesLoginPassword(candidate.Hash, normalized) {
				completion.recoveryCodeID = &candidate.ID
				matched = true
				break
			}
		}
	}
	if !matched {
		respond(w, 401, 40101, "双因素验证码错误", nil)
		return
	}
	// 仅在用户勾选记住设备且存在非 unknown 的设备指纹时签发 30 天可信设备 Cookie（库中只存哈希）。
	proof := ""
	if challenge.Remember && challenge.Fingerprint != "" && challenge.Fingerprint != "unknown" {
		var bytes [32]byte
		if _, err = rand.Read(bytes[:]); err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		proof = "td1_" + hex.EncodeToString(bytes[:])
		completion.trustedKey = "td1_" + refreshHash(proof)
		completion.trustedExpiry = config.clock().UTC().Add(trustedDeviceLifetime)
	}
	user := LoginAccount{UserID: challenge.UserID, Username: challenge.Username, PasswordHash: challenge.verifiedPasswordHash}
	issueLogin(w, r, codec, store, user, factorChallengeExpired, config,
		loginSessionOptions{issuedProof: proof, completion: completion})
}

// normalizeFactorCode 移除用户输入中的空白字符与连字符并转为大写，兼容带分隔符的 TOTP/恢复码格式。
func normalizeFactorCode(code string) string {
	return strings.ToUpper(strings.Map(func(r rune) rune {
		if jsTrimSpace(r) || r == '-' {
			return -1
		}
		return r
	}, code))
}

// isSixDigits 判断归一化后的验证码是否为标准 6 位 ASCII 数字。
func isSixDigits(code string) bool {
	if len(code) != 6 {
		return false
	}
	for _, c := range code {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// verifyTOTP 基于 RFC 6238（Base32 密钥 + HMAC-SHA1 + 30 秒步长）验证 6 位动态口令。
// 允许前后各偏移 1 个时间步（±30 秒）以容忍客户端时钟漂移，并使用常量时间比对防计时侧信道。
func verifyTOTP(secret, code string, now time.Time) (bool, error) {
	if !isSixDigits(code) {
		return false, nil
	}
	// 清理空白与末尾 '=' 填充后执行手工 Base32 解码。
	clean := strings.ToUpper(strings.Map(func(r rune) rune {
		if jsTrimSpace(r) {
			return -1
		}
		return r
	}, strings.TrimRight(secret, "=")))
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
	var key []byte
	var accumulator uint32
	bits := 0
	for _, r := range clean {
		index := strings.IndexRune(alphabet, r)
		if index < 0 {
			return false, errors.New("invalid factor secret")
		}
		accumulator = (accumulator << 5) | uint32(index)
		bits += 5
		if bits >= 8 {
			key = append(key, byte(accumulator>>uint(bits-8)))
			bits -= 8
		}
	}
	// 在 [-1, 0, +1] 三个 30 秒窗口内计算动态截断 6 位码并做常量时间比对。
	for offset := int64(-1); offset <= 1; offset++ {
		step := now.Unix()/30 + offset
		if step < 0 {
			step = 0
		}
		var counter [8]byte
		binary.BigEndian.PutUint64(counter[:], uint64(step))
		mac := hmac.New(sha1.New, key)
		_, _ = mac.Write(counter[:])
		sum := mac.Sum(nil)
		i := sum[len(sum)-1] & 15
		value := binary.BigEndian.Uint32(sum[i:i+4]) & 0x7fffffff
		expected := fmt.Sprintf("%06d", value%1000000)
		if subtle.ConstantTimeCompare([]byte(expected), []byte(code)) == 1 {
			return true, nil
		}
	}
	return false, nil
}
