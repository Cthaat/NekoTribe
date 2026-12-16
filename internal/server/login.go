// login.go 负责主账号密码登录流程、请求体解析、2FA 分流以及 JWT 会话与认证 Cookie 的签发编排。
// 核心流程：解析 JSON/表单请求 -> 查号并验证活跃状态与 bcrypt 密码 -> 检查 2FA 状态（开启则进入 2FA 挑战，否则签发会话）-> 落库会话、种 Cookie 并触发新设备/异地告警。
// 关键不变量：LoginAccount 覆写格式化方法脱敏以防泄露密码哈希；会话入库时携带已验证的密码哈希快照，防止并发改密期间签发无效会话。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"golang.org/x/crypto/bcrypt"
)

// LoginAccount deliberately has no String method exposing its password hash.
// LoginAccount 表示登录查询到的核心账号凭据，已覆写 String/GoString 脱敏防止密码哈希意外打印到日志。
type LoginAccount struct {
	UserID                         int64
	Username, PasswordHash, Status string
	Active                         bool
}

func (LoginAccount) String() string   { return "LoginAccount [redacted]" }
func (LoginAccount) GoString() string { return "LoginAccount [redacted]" }

// LoginSession 描述待落库的登录会话全量上下文，包含双 Token 标识、设备与客户端元信息以及事务内核验所需的凭证快照。
type LoginSession struct {
	UserID                                                                                 int64
	SessionID, AccessJTI, RefreshHash, DeviceInfo, DeviceFingerprint, IPAddress, UserAgent string
	AccessExpiresAt, RefreshExpiresAt                                                      time.Time
	regionChanged                                                                          bool
	verifiedPasswordHash                                                                   string
	trustedDeviceKey                                                                       string
	factorCompletion                                                                       *factorCompletion
}

// SelfUser 为登录响应中返回给当前用户的完整自画像视图（含私密联系信息与关系标志）。
type SelfUser struct {
	UserID          int64            `json:"user_id"`
	Username        string           `json:"username"`
	DisplayName     string           `json:"display_name"`
	AvatarURL       string           `json:"avatar_url"`
	Bio             string           `json:"bio"`
	Location        string           `json:"location"`
	Website         string           `json:"website"`
	IsVerified      int64            `json:"is_verified"`
	FollowersCount  int64            `json:"followers_count"`
	FollowingCount  int64            `json:"following_count"`
	PostsCount      int64            `json:"posts_count"`
	LikesCount      int64            `json:"likes_count"`
	Relationship    SelfRelationship `json:"relationship"`
	OnlineStatus    string           `json:"online_status"`
	LastSeenAt      *string          `json:"last_seen_at"`
	Email           string           `json:"email"`
	Phone           string           `json:"phone"`
	BirthDate       *string          `json:"birth_date"`
	EmailVerifiedAt *string          `json:"email_verified_at"`
	IsActive        int64            `json:"is_active"`
	Status          string           `json:"status"`
	CreatedAt       string           `json:"created_at"`
	UpdatedAt       string           `json:"updated_at"`
}
// SelfRelationship 描述当前登录用户相对于自身的社交关系标志位集合。
type SelfRelationship struct {
	IsSelf      bool   `json:"is_self"`
	IsFollowing bool   `json:"is_following"`
	IsBlocked   bool   `json:"is_blocked"`
	IsBlocking  bool   `json:"is_blocking"`
	Relation    string `json:"relation"`
}

// LoginRepository 定义登录认证链路依赖的仓储操作集合（账号查询、2FA 检查、会话写入、自画像与登录告警记录）。
type LoginRepository interface {
	LookupLogin(context.Context, string) (LoginAccount, bool, error)
	CheckTwoFactorSchema(context.Context) error
	TwoFactorEnabled(context.Context, int64) (bool, error)
	InsertLoginSession(context.Context, LoginSession) (loginHistory, error)
	UpdateLastLogin(context.Context, int64) error
	SelfProfile(context.Context, int64) (SelfUser, bool, error)
	RecordLoginAlert(context.Context, LoginSession) (LoginAlertDelivery, error)
	NotificationByID(context.Context, int64, int64) (NotificationItem, bool, error)
}

// readLoginBody 限长读取 1 MiB 以内的登录请求体，兼容表单与 JSON 对象并拒绝纯文本或非对象 JSON。
func readLoginBody(r *http.Request) (map[string]interface{}, bool) {
	b, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	if err != nil || len(b) > 1<<20 {
		return nil, false
	}
	var body map[string]interface{}
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/x-www-form-urlencoded") {
		body = parseLoginForm(b)
		if body == nil {
			return nil, false
		}
	} else if strings.HasPrefix(r.Header.Get("Content-Type"), "text/") || json.Unmarshal(b, &body) != nil || body == nil {
		return nil, false
	}
	return body, true
}

// login 处理账号密码登录请求：依次校验入参、查询账号状态、比对 bcrypt 密码，通过后进入主认证收尾流程。
func login(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	account := loginString(body["account"])
	password := loginString(body["password"])
	if account == "" {
		respond(w, 400, 40001, "account 不能为空", nil)
		return
	}
	if password == "" {
		respond(w, 400, 40001, "password 不能为空", nil)
		return
	}
	store, ok := repository.(LoginRepository)
	if !ok {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	user, found, err := store.LookupLogin(r.Context(), account)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 账号不存在与密码错误统一返回相同文案和 401，降低账号枚举风险；非激活/封禁账号返回 403。
	if !found {
		respond(w, 401, 40101, "账号或密码错误", nil)
		return
	}
	if !user.Active || user.Status != "active" {
		respond(w, 403, 40301, "账号不可用", nil)
		return
	}
	if !matchesLoginPassword(user.PasswordHash, password) {
		respond(w, 401, 40101, "账号或密码错误", nil)
		return
	}
	remember, _ := body["remember_me"].(bool)
	finishPrimaryLogin(w, r, codec, store, user, account, "账号或密码错误", remember, config, nil)
}

// loginSuccessResponse 允许特定登录入口自定义成功响应包装，未提供时默认输出 HTTP 200 JSON。
type loginSuccessResponse func(http.ResponseWriter, string, any)

func (success loginSuccessResponse) send(w http.ResponseWriter, message string, data any) {
	if success != nil {
		success(w, message, data)
		return
	}
	respond(w, 200, 200, message, data)
}

// finishPrimaryLogin 在主身份校验完成后统一分流：先检查 2FA 表结构及开启状态，开启则发起 2FA 挑战，否则直接签发会话。
func finishPrimaryLogin(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, store LoginRepository, user LoginAccount,
	account, staleMessage string, remember bool, config RefreshConfig, success loginSuccessResponse) {
	if err := store.CheckTwoFactorSchema(r.Context()); err != nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	enabled, err := store.TwoFactorEnabled(r.Context(), user.UserID)
	if err != nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return
	}
	if enabled {
		beginTwoFactor(w, r, codec, store, user, account, staleMessage, remember, config, success)
		return
	}
	issueLogin(w, r, codec, store, user, staleMessage, config, loginSessionOptions{success: success})
}

// matchesLoginPassword 遵循 bcrypt 72 字节输入截断语义执行密码哈希校验，与旧端校验行为保持一致。
func matchesLoginPassword(hash, password string) bool {
	passwordBytes := []byte(password)
	if len(passwordBytes) > 72 {
		passwordBytes = passwordBytes[:72]
	}
	return bcrypt.CompareHashAndPassword([]byte(hash), passwordBytes) == nil
}

// parseLoginForm 将 URL 编码表单转换为与 JSON 对象结构兼容的键值 map（单值降维为字符串，多值保留切片）。
func parseLoginForm(raw []byte) map[string]interface{} {
	values, err := url.ParseQuery(string(raw))
	if err != nil {
		return nil
	}
	result := map[string]interface{}{}
	for k, v := range values {
		if len(v) == 1 {
			result[k] = v[0]
		} else {
			result[k] = v
		}
	}
	return result
}
// loginString 按前端 JS 语义宽松提取并裁剪字符串、数值或布尔字段。
func loginString(value interface{}) string {
	switch v := value.(type) {
	case string:
		return strings.TrimFunc(v, jsTrimSpace)
	case float64:
		return jsNumberString(v)
	case bool:
		return fmt.Sprint(v)
	default:
		return ""
	}
}
// jsNumberString 将 float64 转换为与 JavaScript String(num) 一致的文本表示。
func jsNumberString(value float64) string {
	if value == 0 {
		return "0"
	}
	if math.IsNaN(value) {
		return "NaN"
	}
	if math.IsInf(value, 1) {
		return "Infinity"
	}
	if math.IsInf(value, -1) {
		return "-Infinity"
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return ""
	}
	return string(encoded)
}
// jsTrimSpace 判断字符是否属于 ECMAScript 规范定义的空白字符集（含不间断空格、行分隔符及 BOM）。
func jsTrimSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff':
		return true
	}
	return r >= '\u2000' && r <= '\u200a'
}
// headerDefault 读取指定请求头，缺失或为空时回退为 "unknown"。
func headerDefault(r *http.Request, name string) string {
	if v := r.Header.Get(name); v != "" {
		return v
	}
	return "unknown"
}
// requestIP 提取客户端真实 IP：仅当 trustProxy 开启时信任 X-Forwarded-For 的首个地址，否则取连接对端地址。
func requestIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if forwarded := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-For"), ",")[0]); forwarded != "" {
			return forwarded
		}
	}
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && ip != "" {
		return ip
	}
	if net.ParseIP(r.RemoteAddr) != nil {
		return r.RemoteAddr
	}
	return "unknown"
}

// loginSessionOptions 承载签发登录会话时的 2FA 与可信设备扩展选项。
type loginSessionOptions struct {
	requiredKey string
	issuedProof string
	completion  *factorCompletion
	success     loginSuccessResponse
}

// issueLogin 生成并签发 access/refresh 双 JWT、写入数据库会话、设置认证 Cookie 并在新设备或异地登录时投递告警。
// 返回值指示是否已向 ResponseWriter 写出最终响应；仅当可信设备校验失败需回退到 2FA 挑战时返回 false。
func issueLogin(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, store LoginRepository, user LoginAccount, staleMessage string, config RefreshConfig, options loginSessionOptions) bool {
	// 为本次会话生成独立的 session_id 及 access/refresh JTI，并分别签发 JWT。
	id, err := randomUUID()
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	id = "sess_" + id
	accessJTI, err := randomUUID()
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	refreshJTI, err := randomUUID()
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	claims := auth.Claims{UserID: user.UserID, UserName: user.Username, SessionID: id, JTI: accessJTI, Kind: auth.Access}
	access, err := codec.Sign(claims, int64(config.AccessSeconds))
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	claims.Kind = auth.Refresh
	claims.JTI = refreshJTI
	refresh, err := codec.Sign(claims, int64(config.RefreshSeconds))
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	now := config.clock().UTC().Truncate(time.Millisecond)
	session := LoginSession{UserID: user.UserID, SessionID: id, AccessJTI: accessJTI, RefreshHash: refreshHash(refresh), DeviceInfo: headerDefault(r, "X-Device-Info"), DeviceFingerprint: headerDefault(r, "X-Device-Fingerprint"), IPAddress: requestIP(r, config.TrustProxy), UserAgent: headerDefault(r, "User-Agent"), AccessExpiresAt: now.Add(time.Duration(config.AccessSeconds) * time.Second), RefreshExpiresAt: now.Add(time.Duration(config.RefreshSeconds) * time.Second)}
	// 附带已验证密码哈希、可信设备键及 2FA 完成凭证，在单事务行锁下完成校验、落库与历史设备查询。
	session.verifiedPasswordHash = user.PasswordHash
	session.trustedDeviceKey = options.requiredKey
	session.factorCompletion = options.completion
	history, err := store.InsertLoginSession(r.Context(), session)
	if err != nil {
		// 按错误类别区分响应：历史查询不可用返回 503；可信设备失效返回 false 交由上游降级 2FA；并发改密或凭证失效返回 401。
		if errors.Is(err, errLoginHistoryUnavailable) {
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
			return true
		}
		if errors.Is(err, errTrustedDeviceUnavailable) {
			return false
		}
		if errors.Is(err, errLoginCredentialsChanged) || errors.Is(err, errFactorCompletionUnavailable) {
			respond(w, 401, 40101, staleMessage, nil)
			return true
		}
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	if err = store.UpdateLastLogin(r.Context(), user.UserID); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	profile, found, err := store.SelfProfile(r.Context(), user.UserID)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	if !found {
		respond(w, 404, 40401, "用户不存在", nil)
		return true
	}
	profile.AvatarURL, err = normalizeAvatarURL(config.Storage, profile.AvatarURL)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	// 写入 HttpOnly + SameSite=Lax 的双令牌 Cookie，并在签发了可信设备证明时一并种下可信设备 Cookie。
	for _, c := range []struct {
		name, value string
		age         int
	}{{"access_token", access, config.AccessSeconds}, {"refresh_token", refresh, config.RefreshSeconds}} {
		http.SetCookie(w, &http.Cookie{Name: c.name, Value: c.value, Path: "/", MaxAge: c.age, HttpOnly: true, Secure: config.CookieSecure, SameSite: http.SameSiteLaxMode})
	}
	if options.issuedProof != "" {
		http.SetCookie(w, &http.Cookie{Name: trustedDeviceCookie, Value: options.issuedProof, Path: "/", MaxAge: int(trustedDeviceLifetime / time.Second), HttpOnly: true, Secure: config.CookieSecure, SameSite: http.SameSiteLaxMode})
	}
	// 结合本次会话前读取的历史记录判断是否命中新设备或异地登录，命中时触发告警投递（不阻断登录成功）。
	session.regionChanged = config.loginRegions.changed(history.previousIP, session.IPAddress)
	if !history.knownDevice || session.regionChanged {
		deliverLoginAlert(r.Context(), store, config, session)
	}
	const iso = "2006-01-02T15:04:05.000Z"
	options.success.send(w, "login success", map[string]interface{}{"two_factor_required": false, "user": profile, "tokens": map[string]string{"session_id": id, "access_token": access, "refresh_token": refresh, "access_token_expires_at": session.AccessExpiresAt.Format(iso), "refresh_token_expires_at": session.RefreshExpiresAt.Format(iso)}})
	return true
}
