// link_preview.go 负责链接预览接口（GET /api/v2/links/preview）的策略加载、URL/DNS/IP 安全防 SSRF 校验、Redis 缓存读写及重定向编排。
// 核心流程：校验并归一化目标 URL -> 查询 Redis 缓存 -> 未命中时在总超时内逐跳解析公网 IP 并委托 link_preview_fetch.go 抓取 HTML 元信息 -> 回写缓存。
// 关键不变量：仅放行默认端口的 http/https 公网目标；拦截私网/保留 CIDR、黑名单域名后缀与畸形主机，且重定向的每一跳均重新执行完整校验。
package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"github.com/redis/go-redis/v9"
	"golang.org/x/net/idna"
)

// linkPreviewPolicy 映射 contracts.LinkPreview 契约配置，约束抓取限额、缓存 TTL、文本截断长度与 SSRF 黑名单规则。
type linkPreviewPolicy struct {
	MaxURLBytes      int      `json:"max_url_bytes"`
	TimeoutMS        int      `json:"timeout_ms"`
	MaxRedirects     int      `json:"max_redirects"`
	MaxBodyBytes     int      `json:"max_body_bytes"`
	CacheTimeoutMS   int      `json:"cache_timeout_ms"`
	CacheTTLSeconds  int      `json:"cache_ttl_seconds"`
	CachePrefix      string   `json:"cache_prefix"`
	TitleChars       int      `json:"title_chars"`
	DescriptionChars int      `json:"description_chars"`
	SiteNameChars    int      `json:"site_name_chars"`
	IPv6Prefix       string   `json:"ipv6_public_prefix"`
	BlockedCIDRs     []string `json:"blocked_cidrs"`
	BlockedHosts     []string `json:"blocked_host_suffixes"`
}

// previewPolicy 在启动阶段反序列化并校验链接预览契约，任一必填阈值非法时立即 panic。
var previewPolicy = func() linkPreviewPolicy {
	var policy linkPreviewPolicy
	if json.Unmarshal(contracts.LinkPreview, &policy) != nil || policy.MaxURLBytes < 1 ||
		policy.TimeoutMS < 1 || policy.MaxBodyBytes < 1 || policy.MaxRedirects < 0 ||
		policy.CacheTimeoutMS < 1 || policy.CacheTTLSeconds < 1 || policy.CachePrefix == "" ||
		policy.TitleChars < 1 || policy.DescriptionChars < 1 || policy.SiteNameChars < 1 ||
		len(policy.BlockedCIDRs) == 0 || len(policy.BlockedHosts) == 0 {
		panic("invalid link preview contract")
	}
	return policy
}()

// 链接预览预编译校验常量：SSRF 拦截哨兵错误、允许的公网 IPv6 前缀、DNS 标签正则及禁用 CIDR 网段集合。
var (
	errLinkPreviewBlocked = errors.New("link preview URL invalid or blocked")
	previewIPv6Prefix     = netip.MustParsePrefix(previewPolicy.IPv6Prefix)
	previewDNSLabel       = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	previewNumericLabel   = regexp.MustCompile(`^(?:[0-9]+|0x[0-9a-f]*)$`)
	previewBlockedRanges  = func() []netip.Prefix {
		ranges := make([]netip.Prefix, 0, len(previewPolicy.BlockedCIDRs))
		for _, raw := range previewPolicy.BlockedCIDRs {
			ranges = append(ranges, netip.MustParsePrefix(raw))
		}
		return ranges
	}()
)

// linkPreviewResult 表示链接预览解析后的结构化摘要，同时作为接口响应与 Redis 缓存载荷。
type linkPreviewResult struct {
	URL         string `json:"url"`
	Title       string `json:"title"`
	Description string `json:"description"`
	SiteName    string `json:"site_name"`
}

// linkPreviewCache 抽象链接预览的键值缓存读写能力，便于生产接 Redis 与单测注入替身。
type linkPreviewCache interface {
	get(context.Context, string) (string, error)
	set(context.Context, string, string, time.Duration) error
}

// linkPreviewService 封装链接预览所需的 DNS 解析器、TCP 拨号器与可选缓存实现。
type linkPreviewService struct {
	lookup func(context.Context, string, string) ([]netip.Addr, error)
	dial   func(context.Context, string, string) (net.Conn, error)
	cache  linkPreviewCache
}

// linkPreviewRedis 是基于 go-redis 客户端的 linkPreviewCache 实现。
type linkPreviewRedis struct{ client *redis.Client }

func (c linkPreviewRedis) get(ctx context.Context, key string) (string, error) {
	return c.client.Get(ctx, key).Result()
}

func (c linkPreviewRedis) set(ctx context.Context, key, value string, ttl time.Duration) error {
	return c.client.Set(ctx, key, value, ttl).Err()
}

// newLinkPreviewService 创建链接预览服务，并尝试复用通知发布器中的 Redis 客户端作为预览缓存。
func newLinkPreviewService(publisher NotificationEventPublisher) *linkPreviewService {
	dialer := &net.Dialer{}
	svc := &linkPreviewService{lookup: net.DefaultResolver.LookupNetIP, dial: dialer.DialContext}
	if p, ok := publisher.(*UserEventPublisher); ok && p != nil {
		if client, ok := p.client.(*redis.Client); ok {
			svc.cache = linkPreviewRedis{client}
		}
	}
	return svc
}

// previewPublicIP 校验目标 IP 是否为允许访问的公网单播地址。
// 排除无效地址、带 Zone 标识的地址、IPv4 映射 IPv6、非全局单播、非允许 IPv6 前缀及契约封禁网段，防止 SSRF 探测内网。
func previewPublicIP(ip netip.Addr) bool {
	if !ip.IsValid() || ip.Zone() != "" || ip.Is4In6() || !ip.IsGlobalUnicast() ||
		ip.Is6() && !previewIPv6Prefix.Contains(ip) {
		return false
	}
	for _, blocked := range previewBlockedRanges {
		if blocked.Contains(ip) {
			return false
		}
	}
	return true
}

// previewDefaultPort 返回 http/https 协议唯一允许使用的标准端口号。
func previewDefaultPort(scheme string) string {
	if scheme == "https" {
		return "443"
	}
	return "80"
}

// validatedLinkPreviewURL 校验并归一化链接预览目标 URL；当 base 非空时按相对重定向地址解析。
// 该函数统一拦截控制字符、非默认端口、内嵌凭据、非公网 IP 字面量与黑名单域名，并返回不含 fragment 的规范化 URL。
func validatedLinkPreviewURL(raw string, base *url.URL) (*url.URL, error) {
	// 拒绝空串、超长、非法 UTF-8、空白/控制字符及反斜杠，避免不同解析器对路径或主机边界产生歧义。
	if raw == "" || len(raw) > previewPolicy.MaxURLBytes || !utf8.ValidString(raw) ||
		strings.IndexFunc(raw, func(r rune) bool { return r <= 0x20 || r == 0x7f || r == '\\' }) != -1 {
		return nil, errLinkPreviewBlocked
	}
	target, err := url.Parse(raw)
	if err != nil {
		return nil, errLinkPreviewBlocked
	}
	if base != nil {
		target = base.ResolveReference(target)
	} else {
		target = (&url.URL{}).ResolveReference(target)
	}
	target.Scheme = strings.ToLower(target.Scheme)
	// 仅允许 http/https 且必须使用默认端口，禁止携带用户信息、Opaque 路径或空端口后缀。
	if (target.Scheme != "http" && target.Scheme != "https") || target.Host == "" || target.User != nil ||
		target.Opaque != "" || strings.HasSuffix(target.Host, ":") ||
		(target.Port() != "" && target.Port() != previewDefaultPort(target.Scheme)) {
		return nil, errLinkPreviewBlocked
	}
	host := target.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil {
		// 字面量 IP 直接校验公网属性，并以规范形式重组主机（IPv6 补齐方括号）。
		if !previewPublicIP(ip) {
			return nil, errLinkPreviewBlocked
		}
		host = ip.String()
		if ip.Is6() {
			host = "[" + host + "]"
		}
	} else {
		// 域名不允许包含 IPv6/Zone 分隔符，经 IDNA 转 ASCII Punycode 后执行 DNS 合法性与后缀黑名单校验。
		if strings.ContainsAny(target.Host, "[]%") {
			return nil, errLinkPreviewBlocked
		}
		ascii, err := idna.Lookup.ToASCII(host)
		if err != nil || !validPreviewDNSName(ascii) {
			return nil, errLinkPreviewBlocked
		}
		host = strings.ToLower(ascii)
	}
	// 剥离 fragment 并补齐默认根路径，最终长度仍需不超过契约上限。
	target.Host = host
	target.Fragment, target.RawFragment = "", ""
	if target.Path == "" {
		target.Path = "/"
	}
	if len(target.String()) > previewPolicy.MaxURLBytes {
		return nil, errLinkPreviewBlocked
	}
	return target, nil
}

// validPreviewDNSName 校验 ASCII 域名的长度、标签格式，拦截数字/十六进制 TLD（防畸形 IP 绕过）与契约禁用域名后缀。
func validPreviewDNSName(host string) bool {
	name := strings.TrimSuffix(strings.ToLower(host), ".")
	if name == "" || len(name) > 253 {
		return false
	}
	labels := strings.Split(name, ".")
	if previewNumericLabel.MatchString(labels[len(labels)-1]) {
		return false
	}
	for _, suffix := range previewPolicy.BlockedHosts {
		if name == suffix || strings.HasSuffix(name, "."+suffix) {
			return false
		}
	}
	for _, label := range labels {
		if !previewDNSLabel.MatchString(label) {
			return false
		}
	}
	return true
}

// preview 执行链接预览的完整流程：先归一化 URL 并尝试命中缓存，未命中则在总超时内逐跳校验重定向与抓取页面摘要。
func (s *linkPreviewService) preview(parent context.Context, raw string) (*linkPreviewResult, error) {
	target, err := validatedLinkPreviewURL(raw, nil)
	if err != nil {
		return nil, err
	}
	// 以归一化后 URL 的 SHA-256 作为缓存键，合并仅在大小写/默认端口/fragment 上有差异的等价链接。
	hash := sha256.Sum256([]byte(target.String()))
	key := previewPolicy.CachePrefix + hex.EncodeToString(hash[:])
	if cached := s.readCache(parent, key); cached != nil && parent.Err() == nil {
		return cached, nil
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(previewPolicy.TimeoutMS)*time.Millisecond)
	defer cancel()
	// 逐跳执行 DNS 公网校验与单跳 HTTP 抓取，严格限制最大重定向次数。
	for hop := 0; hop <= previewPolicy.MaxRedirects && ctx.Err() == nil; hop++ {
		ip, err := s.publicIP(ctx, target.Hostname())
		if err != nil {
			return nil, err
		}
		if !ip.IsValid() || ctx.Err() != nil {
			return nil, nil
		}
		result, location := s.fetchHop(ctx, target, ip)
		if ctx.Err() != nil {
			return nil, nil
		}
		if location != "" {
			// 重定向目标基于当前 target 解析并重新通过完整 URL/SSRF 校验，防止跳转至内网或非法协议。
			target, err = validatedLinkPreviewURL(location, target)
			if err != nil {
				return nil, err
			}
			continue
		}
		if result != nil {
			s.writeCache(parent, key, result)
		}
		return result, nil
	}
	return nil, nil
}

// publicIP 将主机名解析为目标公网 IP；字面量 IP 直接放行（已在 URL 校验阶段检查），域名则强制全部解析记录均为公网地址。
func (s *linkPreviewService) publicIP(ctx context.Context, host string) (netip.Addr, error) {
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip, nil // Literal addresses are checked before cache lookup and on every redirect.
	}
	// 追加尾随根点强制按 FQDN 解析，避免操作系统附加本地 DNS 搜索域。
	name := strings.TrimSuffix(host, ".") + "."
	ips, err := s.lookup(ctx, "ip", name)
	if err != nil || len(ips) == 0 {
		return netip.Addr{}, nil
	}
	// 只要 DNS 返回的任一 A/AAAA 记录落入非公网地址，就整体拦截，防御多记录混入内网 IP。
	for _, ip := range ips {
		if !previewPublicIP(ip) {
			return netip.Addr{}, errLinkPreviewBlocked
		}
	}
	return ips[0], nil
}

// readCache 从缓存读取并复检链接预览结果，同时向请求遥测记录 hit/miss/degraded 状态。
// 反序列化后会重新校验字段长度与结果 URL 合法性，防止被污染或过期契约的缓存直接透出。
func (s *linkPreviewService) readCache(parent context.Context, key string) *linkPreviewResult {
	metrics := requestTelemetryFrom(parent).telemetry
	if s.cache == nil {
		metrics.recordCache("degraded")
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(previewPolicy.CacheTimeoutMS)*time.Millisecond)
	defer cancel()
	raw, err := s.cache.get(ctx, key)
	if err != nil {
		if errors.Is(err, redis.Nil) {
			metrics.recordCache("miss")
		} else {
			metrics.recordCache("degraded")
		}
		return nil
	}
	var preview linkPreviewResult
	if len(raw) > previewPolicy.MaxURLBytes*8 || json.Unmarshal([]byte(raw), &preview) != nil ||
		preview.Title == "" || utf8.RuneCountInString(preview.Title) > previewPolicy.TitleChars ||
		utf8.RuneCountInString(preview.Description) > previewPolicy.DescriptionChars ||
		utf8.RuneCountInString(preview.SiteName) > previewPolicy.SiteNameChars {
		metrics.recordCache("miss")
		return nil
	}
	target, err := validatedLinkPreviewURL(preview.URL, nil)
	if err != nil {
		metrics.recordCache("miss")
		return nil
	}
	preview.URL = target.String()
	metrics.recordCache("hit")
	return &preview
}

// writeCache 在独立短超时内将预览结果回写至缓存，写入失败静默忽略以不影响主流程响应。
func (s *linkPreviewService) writeCache(parent context.Context, key string, result *linkPreviewResult) {
	if s.cache == nil {
		return
	}
	raw, err := json.Marshal(result)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(previewPolicy.CacheTimeoutMS)*time.Millisecond)
	defer cancel()
	_ = s.cache.set(ctx, key, string(raw), time.Duration(previewPolicy.CacheTTLSeconds)*time.Second)
}

// linkPreviewRoute 处理 GET /api/v2/links/preview 请求：校验登录态与唯一 url 参数，并包装预览结果返回。
func linkPreviewRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, service *linkPreviewService) bool {
	if r.Method != http.MethodGet || r.URL.EscapedPath() != "/api/v2/links/preview" {
		return false
	}
	if _, ok := interactionActor(w, r, codec, repo); !ok {
		return true
	}
	// 严格要求查询串中仅出现一次 url 参数，避免参数污染导致前后端语义不一致。
	query, err := url.ParseQuery(r.URL.RawQuery)
	raw := query["url"]
	if err != nil || len(raw) != 1 {
		respond(w, 400, 40001, "url 参数错误", nil)
		return true
	}
	result, err := service.preview(r.Context(), raw[0])
	if err != nil {
		respond(w, 400, 40001, "url 参数错误", nil)
		return true
	}
	// 抓取失败或无摘要时 result 为 nil，仍返回 200 且 data.preview 为 null。
	respond(w, 200, 200, "success", struct {
		Preview *linkPreviewResult `json:"preview"`
	}{result})
	return true
}
