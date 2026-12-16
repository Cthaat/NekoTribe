// b31_push_prefs.go 实现 B3.1 Web Push 订阅管理与用户通知偏好/免打扰时段（Quiet Hours）：
// 内置严格的 Push Endpoint SSRF 防护校验、RFC 8291 P-256/auth 密钥校验、IANA 时区与跨午夜免打扰判定，
// 并提供并发安全的内存存储与 `/api/v2/push/subscriptions`、`/api/v2/notifications/preferences` 路由。
package server

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// Web Push 订阅数量与 Endpoint URL 字节上限常量。
const (
	b31MaxPushSubscriptionsPerUser = 10
	b31MaxPushEndpointBytes        = 2048
)

// SSRF 域名后缀黑名单以及 DNS 标签、无填充 Base64URL、HH:MM 时刻校验正则。
var (
	b31BlockedSuffixes = []string{"localhost", "local", "internal", "home.arpa", "onion"}
	b31DNSLabelRe      = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
	b31B64URLRe        = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	b31HHMMRe          = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)
)

// b31PushSubscription 表示用户的单条 Web Push 端点订阅；p256dh 与 auth 密钥仅保存于服务端不回显。
type b31PushSubscription struct {
	ID        string `json:"id"`
	UserID    int64  `json:"userId"`
	Endpoint  string `json:"endpoint"`
	UserAgent string `json:"userAgent"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
	p256dh    string
	auth      string
}

// b31NotificationPrefs 表示用户的分渠道通知开关及按本地时区生效的免打扰时段配置。
type b31NotificationPrefs struct {
	UserID            int64  `json:"userId"`
	Mentions          bool   `json:"mentions"`
	Replies           bool   `json:"replies"`
	Likes             bool   `json:"likes"`
	Follows           bool   `json:"follows"`
	DirectMessages    bool   `json:"directMessages"`
	GroupEvents       bool   `json:"groupEvents"`
	PushEnabled       bool   `json:"pushEnabled"`
	QuietHoursEnabled bool   `json:"quietHoursEnabled"`
	QuietStart        string `json:"quietStart"`
	QuietEnd          string `json:"quietEnd"`
	Timezone          string `json:"timezone"`
	UpdatedAt         string `json:"updatedAt"`
}

// b31Runtime 为 B3.1 推送订阅与通知偏好提供互斥锁保护的内存态容器。
type b31Runtime struct {
	mu    sync.Mutex
	subs  map[string]*b31PushSubscription
	prefs map[int64]b31NotificationPrefs
}

// newB31Runtime 初始化空的 B3.1 推送与通知偏好运行时。
func newB31Runtime() *b31Runtime {
	return &b31Runtime{
		subs:  make(map[string]*b31PushSubscription),
		prefs: make(map[int64]b31NotificationPrefs),
	}
}

// b31Enabled 检查 B3.1 扩展特性总开关（默认开启，仅当 GO_B31_ENABLE=0 时关闭）。
func b31Enabled() bool {
	return os.Getenv("GO_B31_ENABLE") != "0"
}

// b31NewID 生成 128 位密码学随机十六进制任务/订阅标识。
func b31NewID() string {
	var buf [16]byte
	_, _ = rand.Read(buf[:])
	return hex.EncodeToString(buf[:])
}

// validatePushEndpointGo 对客户端上报的 Web Push Endpoint 执行多层防 SSRF 校验并输出规范化 URL：
// 拒绝控制字符/反斜杠、非 HTTPS、内嵌凭据或空端口、非 443 端口、裸 IP 字面量、单标签域名、
// 内网保留后缀及非法 DNS 标签，最后剥离 URL Fragment。
func validatePushEndpointGo(raw string) (string, error) {
	if raw == "" || len(raw) > b31MaxPushEndpointBytes {
		return "", errors.New("Push endpoint 无效或过长")
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c <= 0x20 || c == 0x7f || c == '\\' {
			return "", errors.New("Push endpoint 包含非法字符")
		}
	}
	if !strings.HasPrefix(strings.ToLower(raw), "https://") {
		return "", errors.New("Push endpoint 必须为 HTTPS")
	}
	// 在 url.Parse 之前手动拦截 authority 段中的 @/%/尾随冒号，防止解析器差异绕过。
	rest := raw[len("https://"):]
	authPart := rest
	if idx := strings.IndexAny(rest, "/?#"); idx >= 0 {
		authPart = rest[:idx]
	}
	if authPart == "" || strings.ContainsAny(authPart, "@%") || strings.HasSuffix(authPart, ":") {
		return "", errors.New("Push endpoint 禁止内嵌凭据或空端口")
	}
	parsed, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" || parsed.User != nil {
		return "", errors.New("Push endpoint 必须为合规 HTTPS URL")
	}
	if port := parsed.Port(); port != "" && port != "443" {
		return "", errors.New("Push endpoint 仅允许 443 端口")
	}
	// 规范化主机名（去末尾根点并小写），排除裸 IP、单标签内网名及受限后缀。
	host := strings.TrimSuffix(strings.ToLower(parsed.Hostname()), ".")
	if host == "" || len(host) > 253 {
		return "", errors.New("Push endpoint 主机名无效")
	}
	if _, ipErr := netip.ParseAddr(host); ipErr == nil {
		return "", errors.New("Push endpoint 禁止使用裸 IP 字面量")
	}
	if !strings.Contains(host, ".") {
		return "", errors.New("Push endpoint 禁止单标签主机名")
	}
	for _, suffix := range b31BlockedSuffixes {
		if host == suffix || strings.HasSuffix(host, "."+suffix) {
			return "", errors.New("Push endpoint 主机受 SSRF 策略禁止")
		}
	}
	for _, label := range strings.Split(host, ".") {
		if !b31DNSLabelRe.MatchString(label) {
			return "", errors.New("Push endpoint 主机名格式错误")
		}
	}
	parsed.Fragment = ""
	return parsed.String(), nil
}

// validatePushKeysGo 校验 Web Push 订阅加密密钥对象：
// p256dh 必须为无填充 Base64URL 编码的 65 字节未压缩 P-256 公钥（首字节 0x04），auth 必须为 16 字节。
func validatePushKeysGo(raw interface{}) (string, string, error) {
	obj, ok := raw.(map[string]interface{})
	if !ok {
		return "", "", errors.New("Push keys 缺失")
	}
	p256dh, _ := obj["p256dh"].(string)
	authKey, _ := obj["auth"].(string)
	if !b31B64URLRe.MatchString(p256dh) || !b31B64URLRe.MatchString(authKey) {
		return "", "", errors.New("Push key 必须为无填充 Base64URL")
	}
	pBytes, err := base64.RawURLEncoding.DecodeString(p256dh)
	if err != nil || len(pBytes) != 65 || pBytes[0] != 0x04 {
		return "", "", errors.New("keys.p256dh 必须为 65 字节未压缩 P-256 公钥")
	}
	aBytes, err := base64.RawURLEncoding.DecodeString(authKey)
	if err != nil || len(aBytes) != 16 {
		return "", "", errors.New("keys.auth 必须为 16 字节")
	}
	return p256dh, authKey, nil
}

// parseHhMmMinutesGo 将 24 小时制 HH:MM 字符串换算为当日午夜起的分钟偏移量（0..1439）。
func parseHhMmMinutesGo(raw string) (int, error) {
	m := b31HHMMRe.FindStringSubmatch(raw)
	if m == nil {
		return 0, errors.New("时间格式必须为 00:00-23:59 的 HH:MM")
	}
	h, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	return h*60 + min, nil
}

// isValidIANATZGo 借助内嵌 time/tzdata 校验时区字符串是否为合法的 IANA 时区名称。
func isValidIANATZGo(tz string) bool {
	if tz == "" || len(tz) > 64 {
		return false
	}
	if _, err := time.LoadLocation(tz); err != nil {
		return false
	}
	return true
}

// isInQuietHoursGo 判断给定时刻在用户配置时区下是否落入免打扰区间：
// 起止相等视为全天免打扰；start < end 为同日半开区间 [start, end)；start > end 为跨午夜区间。
func isInQuietHoursGo(instant time.Time, prefs b31NotificationPrefs) (bool, error) {
	if !prefs.QuietHoursEnabled {
		return false, nil
	}
	loc, err := time.LoadLocation(prefs.Timezone)
	if err != nil {
		return false, err
	}
	local := instant.In(loc)
	nowMin := local.Hour()*60 + local.Minute()
	start, err := parseHhMmMinutesGo(prefs.QuietStart)
	if err != nil {
		return false, err
	}
	end, err := parseHhMmMinutesGo(prefs.QuietEnd)
	if err != nil {
		return false, err
	}
	if start == end {
		return true, nil
	}
	if start < end {
		return nowMin >= start && nowMin < end, nil
	}
	return nowMin >= start || nowMin < end, nil
}

// defaultNotificationPrefsGo 构造用户尚未自定义偏好时的默认通知配置（全渠道开启、免打扰关闭、默认 UTC 22:00-07:00）。
func defaultNotificationPrefsGo(userID int64) b31NotificationPrefs {
	return b31NotificationPrefs{
		UserID:         userID,
		Mentions:       true,
		Replies:        true,
		Likes:          true,
		Follows:        true,
		DirectMessages: true,
		GroupEvents:    true,
		PushEnabled:    true,
		QuietStart:     "22:00",
		QuietEnd:       "07:00",
		Timezone:       "UTC",
		UpdatedAt:      time.Unix(0, 0).UTC().Format(time.RFC3339Nano),
	}
}

// listPushSubscriptions 按创建时间升序返回指定用户的全部 Push 订阅副本。
func (rt *b31Runtime) listPushSubscriptions(userID int64) []b31PushSubscription {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	out := make([]b31PushSubscription, 0)
	for _, s := range rt.subs {
		if s.UserID == userID {
			out = append(out, *s)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out
}

// upsertPushSubscription 幂等注册或刷新用户的 Web Push 订阅：
// 同一用户相同规范化 Endpoint 直接原地更新密钥与 UA；新 Endpoint 受单用户最多 10 条配额限制。
func (rt *b31Runtime) upsertPushSubscription(userID int64, body map[string]interface{}, ua string) (*b31PushSubscription, int, string) {
	epRaw, _ := body["endpoint"].(string)
	endpoint, err := validatePushEndpointGo(epRaw)
	if err != nil {
		return nil, 42201, err.Error()
	}
	p256dh, authKey, err := validatePushKeysGo(body["keys"])
	if err != nil {
		return nil, 42201, err.Error()
	}
	if customUA, ok := body["userAgent"].(string); ok && customUA != "" {
		ua = customUA
	}
	if len(ua) > 256 {
		ua = ua[:256]
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)

	rt.mu.Lock()
	defer rt.mu.Unlock()
	count := 0
	for _, existing := range rt.subs {
		if existing.UserID != userID {
			continue
		}
		count++
		// 同用户同 Endpoint 视为设备重订阅，覆盖刷新加密密钥而不占用额外配额。
		if existing.Endpoint == endpoint {
			existing.p256dh = p256dh
			existing.auth = authKey
			if ua != "" {
				existing.UserAgent = ua
			}
			existing.UpdatedAt = now
			copyVal := *existing
			return &copyVal, 0, ""
		}
	}
	if count >= b31MaxPushSubscriptionsPerUser {
		return nil, 42201, "单个用户最多绑定 10 个 Push 订阅"
	}
	created := &b31PushSubscription{
		ID:        b31NewID(),
		UserID:    userID,
		Endpoint:  endpoint,
		UserAgent: ua,
		CreatedAt: now,
		UpdatedAt: now,
		p256dh:    p256dh,
		auth:      authKey,
	}
	rt.subs[created.ID] = created
	copyVal := *created
	return &copyVal, 0, ""
}

// deletePushSubscription 删除归属当前用户的指定 Push 订阅，不存在或非本人返回 false。
func (rt *b31Runtime) deletePushSubscription(userID int64, id string) bool {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	existing, ok := rt.subs[id]
	if !ok || existing.UserID != userID {
		return false
	}
	delete(rt.subs, id)
	return true
}

// getPrefs 读取用户当前通知偏好，尚未保存过记录时回落为默认配置。
func (rt *b31Runtime) getPrefs(userID int64) b31NotificationPrefs {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if prefs, ok := rt.prefs[userID]; ok {
		return prefs
	}
	return defaultNotificationPrefsGo(userID)
}

// patchPrefs 对用户通知偏好执行原子局部更新：
// 严格校验各布尔开关、HH:MM 免打扰起止时间与 IANA 时区，任一字段非法则中止且不写回内存态。
func (rt *b31Runtime) patchPrefs(userID int64, body map[string]interface{}) (b31NotificationPrefs, int, string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	next := defaultNotificationPrefsGo(userID)
	if existing, ok := rt.prefs[userID]; ok {
		next = existing
	}
	boolFields := map[string]*bool{
		"mentions":          &next.Mentions,
		"replies":           &next.Replies,
		"likes":             &next.Likes,
		"follows":           &next.Follows,
		"directMessages":    &next.DirectMessages,
		"groupEvents":       &next.GroupEvents,
		"pushEnabled":       &next.PushEnabled,
		"quietHoursEnabled": &next.QuietHoursEnabled,
	}
	for k, ptr := range boolFields {
		if raw, exists := body[k]; exists {
			b, ok := raw.(bool)
			if !ok {
				return next, 42201, k + " 必须为布尔值"
			}
			*ptr = b
		}
	}
	if raw, exists := body["quietStart"]; exists {
		s, ok := raw.(string)
		if !ok {
			return next, 42201, "quietStart 格式错误"
		}
		if _, err := parseHhMmMinutesGo(s); err != nil {
			return next, 42201, err.Error()
		}
		next.QuietStart = s
	}
	if raw, exists := body["quietEnd"]; exists {
		s, ok := raw.(string)
		if !ok {
			return next, 42201, "quietEnd 格式错误"
		}
		if _, err := parseHhMmMinutesGo(s); err != nil {
			return next, 42201, err.Error()
		}
		next.QuietEnd = s
	}
	if raw, exists := body["timezone"]; exists {
		s, ok := raw.(string)
		if !ok || !isValidIANATZGo(s) {
			return next, 42201, "timezone 必须为合法 IANA 时区标识"
		}
		next.Timezone = s
	}
	next.UpdatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	rt.prefs[userID] = next
	return next, 0, ""
}

// b31PushPrefsRoute 处理 Web Push 订阅与通知偏好全部 HTTP 路由，均要求登录态（interactionActor）。
func b31PushPrefsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, rt *b31Runtime) bool {
	if !b31Enabled() || rt == nil {
		return false
	}
	p := r.URL.EscapedPath()
	switch {
	case p == "/api/v2/push/subscriptions" && r.Method == http.MethodGet:
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		respond(w, 200, 200, "success", rt.listPushSubscriptions(user))
		return true
	case p == "/api/v2/push/subscriptions" && r.Method == http.MethodPost:
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		body, ok := readLoginBody(r)
		if !ok {
			respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
			return true
		}
		sub, code, msg := rt.upsertPushSubscription(user, body, r.Header.Get("User-Agent"))
		if code != 0 {
			respond(w, 422, code, msg, nil)
			return true
		}
		respond(w, 200, 200, "success", sub)
		return true
	case strings.HasPrefix(p, "/api/v2/push/subscriptions/") && r.Method == http.MethodDelete:
		id := strings.TrimPrefix(p, "/api/v2/push/subscriptions/")
		if id == "" || strings.Contains(id, "/") {
			return false
		}
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		if !rt.deletePushSubscription(user, id) {
			respond(w, 404, 40401, "Push 订阅不存在", nil)
			return true
		}
		respond(w, 200, 200, "success", map[string]interface{}{"deleted": true, "id": id})
		return true
	case p == "/api/v2/notifications/preferences" && r.Method == http.MethodGet:
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		respond(w, 200, 200, "success", rt.getPrefs(user))
		return true
	case p == "/api/v2/notifications/preferences" && r.Method == http.MethodPatch:
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		body, ok := readLoginBody(r)
		if !ok {
			respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
			return true
		}
		prefs, code, msg := rt.patchPrefs(user, body)
		if code != 0 {
			respond(w, 422, code, msg, nil)
			return true
		}
		respond(w, 200, 200, "success", prefs)
		return true
	}
	return false
}
