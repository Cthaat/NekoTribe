// 本文件实现与 Nuxt 端保持二进制与语义兼容的 JWT 令牌签发/验签，以及 2FA 密钥的 AES-256-GCM 密封/解封。
// 上游由认证中间件、会话刷新及双因素认证处理器调用；本层仅做无状态密码学与声明契约校验，
// 会话数据库存活性、JTI 绑定、刷新令牌哈希轮换与吊销状态均由数据库会话仓库另行强制校验。
package auth

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// SealTwoFactorSecret 使用 SHA-256(refreshKey) 派生的 AES-256-GCM 密钥加密 2FA 秘钥，
// 返回与 Nuxt 端一致的 Base64 分离字段（密文、随机 IV、认证标签）。
// SealTwoFactorSecret writes the same AES-256-GCM representation as Nuxt.
func (manager *TokenManager) SealTwoFactorSecret(secret string) (encrypted, iv, tag string, err error) {
	if manager == nil || len(manager.refreshKey) == 0 {
		return "", "", "", ErrInvalidToken
	}
	key := sha256.Sum256(manager.refreshKey)
	block, e := aes.NewCipher(key[:])
	if e != nil {
		return "", "", "", ErrInvalidToken
	}
	gcm, e := cipher.NewGCM(block)
	if e != nil {
		return "", "", "", ErrInvalidToken
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, e = rand.Read(nonce); e != nil {
		return "", "", "", ErrInvalidToken
	}
	// gcm.Seal 输出为 ciphertext||tag，按 Overhead() 切分以便与 Nuxt 分列存储格式对齐。
	sealed := gcm.Seal(nil, nonce, []byte(secret), nil)
	n := len(sealed) - gcm.Overhead()
	return base64.StdEncoding.EncodeToString(sealed[:n]), base64.StdEncoding.EncodeToString(nonce), base64.StdEncoding.EncodeToString(sealed[n:]), nil
}

// OpenTwoFactorSecret 解密 Nuxt 兼容格式的 2FA 秘钥；任意解码或认证标签失败统一返回脱敏错误 ErrInvalidToken。
// OpenTwoFactorSecret reads Nuxt-compatible data; failures use a redacted error.
func (manager *TokenManager) OpenTwoFactorSecret(encrypted, iv, tag string) (string, error) {
	if manager == nil || len(manager.refreshKey) == 0 {
		return "", ErrInvalidToken
	}
	key := sha256.Sum256(manager.refreshKey)
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return "", ErrInvalidToken
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", ErrInvalidToken
	}
	nonce, err := base64.StdEncoding.DecodeString(iv)
	if err != nil || len(nonce) != gcm.NonceSize() {
		return "", ErrInvalidToken
	}
	data, err := base64.StdEncoding.DecodeString(encrypted)
	if err != nil {
		return "", ErrInvalidToken
	}
	authTag, err := base64.StdEncoding.DecodeString(tag)
	if err != nil || len(authTag) != gcm.Overhead() {
		return "", ErrInvalidToken
	}
	plain, err := gcm.Open(nil, nonce, append(data, authTag...), nil)
	if err != nil {
		return "", ErrInvalidToken
	}
	return string(plain), nil
}

// 令牌相关哨兵错误均刻意脱敏，不携带原始令牌、密钥或底层解析器诊断文本。
// Token errors deliberately omit the token, key, and parser diagnostic.
var ErrInvalidToken = errors.New("invalid token")
var ErrInvalidClaims = errors.New("invalid claims")
var ErrInvalidTokenConfiguration = errors.New("invalid token configuration")

// maxSafeInteger 对齐 JavaScript Number.MAX_SAFE_INTEGER（2^53 - 1），确保跨语言 ID 与时间戳无精度损失。
const maxSafeInteger = 9007199254740991

var decimalUserID = regexp.MustCompile(`^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$`)

// TokenManager 仅负责令牌编解码、签名与基础声明校验；数据库会话状态、JTI 一致性与吊销检查由调用方负责。
// TokenManager signs/verifies token encoding only. Database session expiration,
// matching access JTI, refresh hash rotation and revocation are separate checks.
type TokenManager struct {
	accessKey  []byte
	refreshKey []byte
	clock      func() time.Time
}

// NewTokenManager 复制传入的访问/刷新签名密钥并绑定时间源，防止外部后续修改底层切片影响密钥安全。
func NewTokenManager(accessKey, refreshKey []byte, clock func() time.Time) (*TokenManager, error) {
	if len(accessKey) == 0 || len(refreshKey) == 0 || clock == nil {
		return nil, ErrInvalidTokenConfiguration
	}
	return &TokenManager{accessKey: append([]byte(nil), accessKey...), refreshKey: append([]byte(nil), refreshKey...), clock: clock}, nil
}

// String 与 GoString 屏蔽结构体内部字段，避免日志或格式化输出意外泄露私有签名密钥。
// Formatting must never expose the private signing keys.
func (manager *TokenManager) String() string   { return "TokenManager" }
func (manager *TokenManager) GoString() string { return "TokenManager" }

// key 按令牌种类选取对应的独立签名密钥，确保 access 与 refresh 令牌无法互相混用。
func (manager *TokenManager) key(kind Kind) []byte {
	if manager == nil {
		return nil
	}
	switch kind {
	case Access:
		return manager.accessKey
	case Refresh:
		return manager.refreshKey
	default:
		return nil
	}
}

// Verify 校验指定类型（Access/Refresh）的 HMAC JWT 并强制要求存在非空 jti 声明。
// Verify allows exactly the HMAC family accepted by Nuxt's current JWT library.
// It does not require exp or validate future iat: that compatibility is explicit
// in the common vectors, and never removes the mandatory database session check.
func (manager *TokenManager) Verify(token string, kind Kind) (Claims, error) {
	return manager.verify(token, kind, true)
}

// VerifyRefreshForRotation 校验用于轮换的刷新令牌，为兼容旧版无 jti 的刷新令牌而放宽 jti 必填要求；
// 安全性仍由调用方在数据库中强制比对刷新令牌哈希保证。
// Nuxt's refresh verifier does not require a jti. The database hash remains
// mandatory for every refresh, including older tokens without that claim.
func (manager *TokenManager) VerifyRefreshForRotation(token string) (Claims, error) {
	return manager.verify(token, Refresh, false)
}

// verify 执行 HMAC 签名验证、零容差时间边界检查与业务声明结构校验。
func (manager *TokenManager) verify(token string, kind Kind, requireJTI bool) (Claims, error) {
	key := manager.key(kind)
	if len(key) == 0 || manager.clock == nil {
		return Claims{}, ErrInvalidToken
	}
	// 限定仅接受 HS256/HS384/HS512 并保留原始 json.Number，由下方手工执行精确时间边界判定。
	parsed, err := jwt.ParseWithClaims(token, jwt.MapClaims{}, func(token *jwt.Token) (interface{}, error) {
		if _, ok := token.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, ErrInvalidToken
		}
		return key, nil
	}, jwt.WithValidMethods([]string{"HS256", "HS384", "HS512"}), jwt.WithJSONNumber(), jwt.WithoutClaimsValidation())
	if err != nil || !parsed.Valid {
		return Claims{}, ErrInvalidToken
	}
	payload, ok := parsed.Claims.(jwt.MapClaims)
	if !ok {
		return Claims{}, ErrInvalidToken
	}
	// NumericDate defaults to whole-second truncation in the JWT library.
	// Compare raw numeric claims to Nuxt's whole-second clock instead so that
	// fractional exp/nbf retain their zero-leeway boundary behavior.
	now := float64(manager.clock().Unix())
	for _, name := range []string{"exp", "nbf"} {
		value, exists := payload[name]
		if !exists {
			continue
		}
		number, ok := value.(json.Number)
		if !ok {
			return Claims{}, ErrInvalidToken
		}
		timestamp, err := number.Float64()
		if err != nil || math.IsNaN(timestamp) || math.IsInf(timestamp, 0) ||
			(name == "exp" && timestamp <= now) || (name == "nbf" && timestamp > now) {
			return Claims{}, ErrInvalidToken
		}
	}
	userID, ok := safeUserID(payload["userId"])
	if !ok {
		return Claims{}, ErrInvalidToken
	}
	name, _ := payload["userName"].(string)
	session, _ := payload["sessionId"].(string)
	jti, _ := payload["jti"].(string)
	tokenType, _ := payload["type"].(string)
	claims := Claims{UserID: userID, UserName: name, SessionID: session, JTI: jti, Kind: Kind(tokenType)}
	// 校验核心身份声明完整性，且令牌内声明的 type 必须与调用方期望的 kind 完全一致。
	if claims.UserID <= 0 || claims.UserID > maxSafeInteger || claims.SessionID == "" || (requireJTI && claims.JTI == "") || claims.Kind != kind {
		return Claims{}, ErrInvalidToken
	}
	return claims, nil
}

// Sign 以 HS256 签发与 Nuxt 一致的 camelCase 声明 JWT，调用方需预先分配好会话 ID 与 JTI。
// Sign issues the same camelCase claims and default HS256 encoding as Nuxt.
// The caller supplies already allocated session/JTI identities, not user input.
func (manager *TokenManager) Sign(claims Claims, lifetimeSeconds int64) (string, error) {
	key := manager.key(claims.Kind)
	if len(key) == 0 || manager.clock == nil || !validClaims(claims) {
		return "", ErrInvalidClaims
	}
	now := manager.clock().Unix()
	// 防止时间戳加减越界超出 JavaScript 安全整数范围。
	if now < 0 || now > maxSafeInteger || lifetimeSeconds <= 0 || lifetimeSeconds > maxSafeInteger-now {
		return "", ErrInvalidClaims
	}
	payload := jwt.MapClaims{"userId": claims.UserID, "userName": claims.UserName,
		"sessionId": claims.SessionID, "type": string(claims.Kind), "jti": claims.JTI,
		"iat": now, "exp": now + lifetimeSeconds}
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, payload).SignedString(key)
	if err != nil {
		return "", ErrInvalidClaims
	}
	return token, nil
}

// validClaims 校验签发前声明具备合法正整数 UserID、非空 SessionID/JTI 及受支持的令牌类型。
func validClaims(claims Claims) bool {
	return claims.UserID > 0 && claims.UserID <= maxSafeInteger && claims.SessionID != "" && claims.JTI != "" &&
		(claims.Kind == Access || claims.Kind == Refresh)
}

// safeUserID 将 JWT 中可能为数值或数字字符串的 userId 解析为正安全整数（1 ~ 2^53-1）。
func safeUserID(value interface{}) (int64, bool) {
	var text string
	switch number := value.(type) {
	case json.Number:
		text = string(number)
	case string:
		text = strings.Trim(number, " \t\r\n\f\v")
		if !decimalUserID.MatchString(text) {
			return 0, false
		}
	default:
		return 0, false
	}
	number, err := strconv.ParseFloat(text, 64)
	if err != nil || math.IsNaN(number) || math.IsInf(number, 0) || number <= 0 || number > maxSafeInteger || math.Trunc(number) != number {
		return 0, false
	}
	return int64(number), true
}

// Kind 表示令牌用途类型，区分短期访问令牌与长期刷新令牌。
type Kind string

const (
	Access  Kind = "access"
	Refresh Kind = "refresh"
)

// Claims 是 JWT 载荷解码后的强类型身份与会话声明结构。
type Claims struct {
	UserID    int64
	UserName  string
	SessionID string
	JTI       string
	Kind      Kind
}
