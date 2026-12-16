// refresh.go 定义服务运行期汇总配置 RefreshConfig 与 Refresh Token 轮换（Rotation）流程。
// 负责从 Cookie/表单/JSON 中按兼容规则提取刷新令牌，验签后签发新令牌对并通过原子哈希比对防止重放。
package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// Rotation contains only server-generated identifiers and hashes, never tokens.
type Rotation struct {
	UserID                                 int64
	SessionID, OldHash, NewHash, AccessJTI string
	AccessExpiresAt, RefreshExpiresAt      time.Time
}

// RefreshRepository 定义刷新令牌原子轮换的存储契约，返回实际更新的会话行数（正常应为 1）。
type RefreshRepository interface {
	Rotate(context.Context, Rotation) (int64, error)
}

// RefreshConfig 聚合 HTTP 路由运行期所需的会话参数、存储策略、功能开关、实时事件通道、限流器及外部依赖。
// 该结构体包含敏感凭据与内部句柄，已通过 String/GoString 脱敏以防止误打印到日志。
type RefreshConfig struct {
	b23Schema                     *b23SchemaChoice
	knowledgeDocsEnabled          bool
	searchPreview                 []byte
	unreadSummary                 bool
	unreadCacheEnabled            bool
	unreadSamples                 *unreadSampleCache
	unreadPolicy                  func() (string, error)
	callHistory                   callHistoryConfig
	chatGlobalSearch              chatGlobalSearchConfig
	chatThread                    chatThreadConfig
	Admission                     admissionStore
	loginRegions                  loginRegionMap
	AccessSeconds, RefreshSeconds int
	CookieSecure                  bool
	TrustProxy                    bool
	Storage                       StorageURLPolicy
	bookmarkCatalog               *schemaCatalog
	bookmarkCollections           bool
	postRevisions                 postRevisionsConfig
	LocalStorage                  LocalStorageConfig
	NotificationEvents            NotificationEventSource
	ChatChannelEvents             chatChannelSource
	DirectEvents                  directEventPublisher
	NotificationPublisher         NotificationEventPublisher
	PresencePublisher             presencePublisher
	ModerationAllowAll            string
	ModerationAdminAccounts       string
	AIModelConfig                 string
	aiModelFile                   *aiModelFile
	aiTranslation                 *aiTranslationConfig
	postSummaryEnabled            bool
	postSummaryApprovalFile       string
	channelDigestEnabled          bool
	channelDigestApprovalFile     string
	sentiment                     *sentimentClient
	userProvider                  userProviderSettings
	webRTCIce                     webRTCIceConfig
	linkPreview                   *linkPreviewService
	passkeys                      *passkeyEngine
	githubOAuth                   *githubOAuthProvider
	metricsToken                  string
	AIModelQuotaLimiter           AIModelQuotaLimiter
	aiCredential                  func(string) (string, error)
	otpMailer                     otpMailSender
	OTPSendLimiter                OTPSendLimiter
	OTPAttemptLimiter             OTPAttemptLimiter
	clock                         func() time.Time
}

// String 与 GoString 对配置对象进行脱敏，避免格式化输出泄露令牌、凭据或内部策略。
func (RefreshConfig) String() string   { return "RefreshConfig [redacted]" }
func (RefreshConfig) GoString() string { return "RefreshConfig [redacted]" }

// defaults 补齐未显式配置的默认令牌有效期（Access 15 分钟、Refresh 30 天）与系统时钟函数。
func (c RefreshConfig) defaults() RefreshConfig {
	if c.AccessSeconds == 0 {
		c.AccessSeconds = 900
	}
	if c.RefreshSeconds == 0 {
		c.RefreshSeconds = 2592000
	}
	if c.clock == nil {
		c.clock = time.Now
	}
	return c
}

// refreshHash 计算刷新令牌的 SHA-256 十六进制摘要，数据库仅持久化该摘要而非明文令牌。
func refreshHash(token string) string {
	hash := sha256.Sum256([]byte(token))
	return hex.EncodeToString(hash[:])
}

// randomUUID 使用加密安全随机源生成 RFC 4122 v4 UUID，用作会话与令牌的唯一 JTI。
func randomUUID() (string, error) {
	var value [16]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", err
	}
	// 设置版本号（v4）与变体位（RFC 4122）。
	value[6] = value[6]&0x0f | 0x40
	value[8] = value[8]&0x3f | 0x80
	s := hex.EncodeToString(value[:])
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:], nil
}

// refreshToken 按优先级从请求提取 refresh_token：优先读取 Cookie，其次解析非 text/* 的表单或 JSON 请求体。
// 请求体大小限制在 1 MiB 且必须为合法 UTF-8，确保与上游 H3/v2Body 解析边界一致。
func refreshToken(r *http.Request) string {
	// 1. 优先从 HttpOnly Cookie 中提取，兼容经过百分号编码的 Cookie 值。
	if cookie, err := r.Cookie("refresh_token"); err == nil && cookie.Value != "" {
		value, err := url.PathUnescape(cookie.Value)
		if err != nil {
			value = cookie.Value
		}
		return strings.TrimFunc(value, jsTrimSpace)
	}
	// H3 readBody returns text/* as a string; v2Body requires an object.
	mediaType, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	if strings.HasPrefix(mediaType, "text/") {
		return ""
	}
	const maxBodyBytes = 1 << 20
	b, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes+1))
	if err != nil || len(b) > maxBodyBytes || !utf8.Valid(b) {
		return ""
	}
	// 2. 表单提交要求 refresh_token 唯一出现，且所有键值均满足合法 UTF-8。
	if mediaType == "application/x-www-form-urlencoded" {
		values, err := url.ParseQuery(string(b))
		if err != nil || len(values["refresh_token"]) != 1 {
			return ""
		}
		for name, fields := range values {
			if !utf8.ValidString(name) {
				return ""
			}
			for _, field := range fields {
				if !utf8.ValidString(field) {
					return ""
				}
			}
		}
		return strings.TrimFunc(values.Get("refresh_token"), jsTrimSpace)
	}
	// 3. 默认按 JSON 对象解析并提取字符串字段 refresh_token。
	var body map[string]json.RawMessage
	if json.Unmarshal(b, &body) != nil {
		return ""
	}
	var token string
	if json.Unmarshal(body["refresh_token"], &token) != nil {
		return ""
	}
	return strings.TrimFunc(token, jsTrimSpace)
}

// refreshCurrent 处理当前会话的令牌刷新请求：校验旧 refresh token、签发全新令牌对、原子替换会话哈希并回写 Cookie。
func refreshCurrent(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	unauthorized := func() { respond(w, 401, 40101, "未认证或 token 无效", nil) }
	token := refreshToken(r)
	if token == "" {
		unauthorized()
		return
	}
	// 验签并确认令牌类型可用于轮换，但不依赖客户端声称的过期状态覆盖服务端检查。
	claims, err := codec.VerifyRefreshForRotation(token)
	if err != nil {
		unauthorized()
		return
	}
	store, ok := repository.(RefreshRepository)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 为即将签发的 Access 与 Refresh 令牌分别分配独立 JTI。
	accessJTI, err := randomUUID()
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	refreshJTI, err := randomUUID()
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	accessClaims := claims
	accessClaims.Kind, accessClaims.JTI = auth.Access, accessJTI
	refreshClaims := claims
	refreshClaims.Kind, refreshClaims.JTI = auth.Refresh, refreshJTI
	access, err := codec.Sign(accessClaims, int64(config.AccessSeconds))
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	newRefresh, err := codec.Sign(refreshClaims, int64(config.RefreshSeconds))
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 截断至毫秒精度，确保数据库持久化时间与响应体中的 ISO-8601 时间完全一致。
	now := config.clock().UTC().Truncate(time.Millisecond)
	rotation := Rotation{UserID: claims.UserID, SessionID: claims.SessionID, OldHash: refreshHash(token), NewHash: refreshHash(newRefresh), AccessJTI: accessJTI,
		AccessExpiresAt: now.Add(time.Duration(config.AccessSeconds) * time.Second), RefreshExpiresAt: now.Add(time.Duration(config.RefreshSeconds) * time.Second)}
	count, err := store.Rotate(r.Context(), rotation)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 影响行数非 1 表示会话已过期、被吊销或旧 refresh token 已被并发轮换，拒绝放行。
	if count != 1 {
		unauthorized()
		return
	}
	// 轮换落库成功后，同步刷新浏览器的 access_token 与 refresh_token HttpOnly Cookie。
	for _, cookie := range []struct {
		name, value string
		maxAge      int
	}{{"access_token", access, config.AccessSeconds}, {"refresh_token", newRefresh, config.RefreshSeconds}} {
		http.SetCookie(w, &http.Cookie{Name: cookie.name, Value: cookie.value, Path: "/", MaxAge: cookie.maxAge, HttpOnly: true, Secure: config.CookieSecure, SameSite: http.SameSiteLaxMode})
	}
	const iso = "2006-01-02T15:04:05.000Z"
	respond(w, 200, 200, "success", map[string]string{"session_id": claims.SessionID, "access_token": access, "refresh_token": newRefresh,
		"access_token_expires_at": rotation.AccessExpiresAt.Format(iso), "refresh_token_expires_at": rotation.RefreshExpiresAt.Format(iso)})
}
