package server

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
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

const (
	b31MaxPushSubscriptionsPerUser = 10
	b31MaxPushEndpointBytes        = 2048
)

var (
	b31BlockedSuffixes = []string{"localhost", "local", "internal", "home.arpa", "onion"}
	b31DNSLabelRe      = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
	b31B64URLRe        = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	b31HHMMRe          = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)
)

type b31PushSubscription struct {
	ID             string `json:"id"`
	UserID         int64  `json:"userId"`
	Platform       string `json:"platform"`
	HasDeviceToken bool   `json:"hasDeviceToken,omitempty"`
	Endpoint       string `json:"endpoint"`
	UserAgent      string `json:"userAgent"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
	p256dh         string
	auth           string
	deviceToken    string
}

// Keep the canonical endpoint for renewal and delivery, but never serialize
// the path or query (which may contain a bearer token).
func (s b31PushSubscription) MarshalJSON() ([]byte, error) {
	type public b31PushSubscription
	var hash *string
	s.HasDeviceToken = s.Platform != "web_push"
	endpoint := s.Endpoint
	s.Endpoint = ""
	if !s.HasDeviceToken {
		if u, err := url.Parse(endpoint); err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil {
			s.Endpoint = "https://" + strings.ToLower(strings.TrimSuffix(u.Host, ":443"))
			digest := bytesDigest([]byte(endpoint))
			hash = &digest
		}
	} else {
		s.UserAgent = ""
	}
	return json.Marshal(struct {
		public
		EndpointHash *string `json:"endpointHash"`
	}{public(s), hash})
}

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

type b31Runtime struct {
	mu    sync.Mutex
	subs  map[string]*b31PushSubscription
	prefs map[int64]b31NotificationPrefs
}

func newB31Runtime() *b31Runtime {
	return &b31Runtime{
		subs:  make(map[string]*b31PushSubscription),
		prefs: make(map[int64]b31NotificationPrefs),
	}
}

func b31Enabled() bool {
	return os.Getenv("GO_B31_ENABLE") != "0"
}

func b31NewID() string {
	var buf [16]byte
	_, _ = rand.Read(buf[:])
	return hex.EncodeToString(buf[:])
}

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
	// Keep opaque tokens and their case. Match browser serialization of
	// default ports, trailing DNS dots, empty paths and dot segments.
	parsed.Scheme, parsed.Host, parsed.Fragment = "https", host, ""
	segments := strings.Split(parsed.EscapedPath(), "/")
	path := make([]string, 0, len(segments))
	for i, part := range segments[1:] {
		switch strings.ReplaceAll(strings.ToLower(part), "%2e", ".") {
		case "..":
			if len(path) != 0 {
				path = path[:len(path)-1]
			}
		case ".":
		default:
			path = append(path, part)
			continue
		}
		if i == len(segments)-2 {
			path = append(path, "")
		}
	}
	parsed.RawPath = "/" + strings.Join(path, "/")
	parsed.Path, err = url.PathUnescape(parsed.RawPath)
	if err != nil || len(parsed.String()) > b31MaxPushEndpointBytes {
		return "", errors.New("Push endpoint 无效或过长")
	}
	return parsed.String(), nil
}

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

func parseHhMmMinutesGo(raw string) (int, error) {
	m := b31HHMMRe.FindStringSubmatch(raw)
	if m == nil {
		return 0, errors.New("时间格式必须为 00:00-23:59 的 HH:MM")
	}
	h, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	return h*60 + min, nil
}

func isValidIANATZGo(tz string) bool {
	if tz == "" || tz == "Local" || len(tz) > 64 {
		return false
	}
	if _, err := time.LoadLocation(tz); err != nil {
		return false
	}
	return true
}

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

func communityChannel(kind string, prefs b31NotificationPrefs) (enabled, community bool) {
	switch kind {
	case "mention":
		return prefs.Mentions, true
	case "comment", "reply":
		return prefs.Replies, true
	case "like":
		return prefs.Likes, true
	case "follow":
		return prefs.Follows, true
	case "direct_message":
		return prefs.DirectMessages, true
	case "group_invite", "group_post", "group_comment":
		return prefs.GroupEvents, true
	case "retweet":
		return true, true
	}
	return true, false
}

func isCommunityAlert(kind string) bool {
	_, community := communityChannel(kind, b31NotificationPrefs{})
	return community
}

func allowsCommunityAlert(kind string, prefs b31NotificationPrefs, now time.Time) bool {
	enabled, community := communityChannel(kind, prefs)
	if !community {
		return true
	}
	if !enabled || !prefs.PushEnabled || (prefs.QuietHoursEnabled && !isValidIANATZGo(prefs.Timezone)) {
		return false
	}
	quiet, err := isInQuietHoursGo(now, prefs)
	return err == nil && !quiet
}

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

func parsePushRegistration(body map[string]interface{}, ua string) (b31PushSubscription, error) {
	sub := b31PushSubscription{Platform: "web_push"}
	if raw, present := body["platform"]; present {
		sub.Platform, _ = raw.(string)
	}
	_, hasToken := body["deviceToken"]
	switch sub.Platform {
	case "apns", "fcm":
		token, _ := body["deviceToken"].(string)
		_, hasKeys := body["keys"]
		_, hasEndpoint := body["endpoint"]
		if hasKeys || hasEndpoint || !validPushDeviceToken(sub.Platform, token) {
			return sub, errors.New("设备推送参数无效")
		}
		if sub.Platform == "apns" {
			token = strings.ToLower(token)
		}
		// Native registrations have no public endpoint or user-supplied
		// display text. Never reflect a bearer token via the user agent.
		sub.deviceToken, sub.HasDeviceToken = token, true
		return sub, nil
	case "web_push":
		if hasToken {
			return sub, errors.New("Web Push 不接受设备令牌")
		}
	default:
		return sub, errors.New("不支持的推送平台")
	}
	epRaw, _ := body["endpoint"].(string)
	var err error
	sub.Endpoint, err = validatePushEndpointGo(epRaw)
	if err != nil {
		return sub, err
	}
	sub.p256dh, sub.auth, err = validatePushKeysGo(body["keys"])
	if err != nil {
		return sub, err
	}
	if customUA, ok := body["userAgent"].(string); ok && customUA != "" {
		ua = customUA
	}
	ua = strings.TrimSpace(strings.NewReplacer("\r", " ", "\n", " ").Replace(ua))
	if len(ua) > 256 {
		ua = ua[:256]
	}
	sub.UserAgent = ua
	return sub, nil
}

func validPushDeviceToken(platform, token string) bool {
	return platform == "apns" && pushAPNsToken.MatchString(token) ||
		platform == "fcm" && len(token) <= 4000 && pushPath.MatchString(token)
}

func (rt *b31Runtime) upsertPushSubscription(userID int64, body map[string]interface{}, ua string) (*b31PushSubscription, int, string) {
	sub, err := parsePushRegistration(body, ua)
	if err != nil {
		return nil, 42201, err.Error()
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)

	rt.mu.Lock()
	defer rt.mu.Unlock()
	count := 0
	for _, existing := range rt.subs {
		if existing.UserID == userID {
			count++
		}
		if sub.HasDeviceToken && existing.deviceToken != sub.deviceToken ||
			!sub.HasDeviceToken && existing.Endpoint != sub.Endpoint {
			continue
		}
		if existing.UserID != userID || existing.Platform != sub.Platform {
			return nil, 42201, "请先解除原订阅，再重新登记"
		}
		existing.p256dh, existing.auth = sub.p256dh, sub.auth
		if sub.UserAgent != "" {
			existing.UserAgent = sub.UserAgent
		}
		existing.UpdatedAt = now
		copyVal := *existing
		return &copyVal, 0, ""
	}
	if count >= b31MaxPushSubscriptionsPerUser {
		return nil, 42201, "单个用户最多绑定 10 个 Push 订阅"
	}
	sub.ID, sub.UserID = b31NewID(), userID
	sub.CreatedAt, sub.UpdatedAt = now, now
	rt.subs[sub.ID] = &sub
	copyVal := sub
	return &copyVal, 0, ""
}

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

func (rt *b31Runtime) getPrefs(userID int64) b31NotificationPrefs {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if prefs, ok := rt.prefs[userID]; ok {
		return prefs
	}
	return defaultNotificationPrefsGo(userID)
}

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
