// 本文件负责加载 WebRTC 通话策略契约、校验 STUN/TURN 环境变量配置、签发基于 HMAC-SHA1 的临时 TURN 凭证，
// 并对外提供 GET /api/v2/calls/ice-servers 接口。
// webRTCCallContract 亦作为全局契约常量被 webrtc_frames.go、webrtc_state.go 等模块共享。
// 核心不变量：配置了 TURN 时必须提供非空共享密钥，STUN/TURN 地址最多各 8 条且严格校验语法，
// 配置结构体实现日志脱敏避免共享密钥泄露，接口响应强制禁止缓存。
package server

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// webRTCCallPolicy 描述嵌入契约中的 WebRTC 通话超时阈值、载荷大小上限、Redis 前缀及环境变量键名。
type webRTCCallPolicy struct {
	RingMS           int64  `json:"ring_ms"`
	ActiveMS         int64  `json:"active_ms"`
	TurnTTLSeconds   int64  `json:"turn_ttl_seconds"`
	MaxSDPBytes      int    `json:"max_sdp_bytes"`
	MaxICECandidates int    `json:"max_ice_candidates"`
	MaxICEBytes      int    `json:"max_ice_candidate_bytes"`
	RedisKeyPrefix   string `json:"redis_key_prefix"`
	Environment      struct {
		STUNURLs string `json:"stun_urls"`
		TURNURLs string `json:"turn_urls"`
		Secret   string `json:"turn_shared_secret"`
	}
}

// webRTCCallContract 在包初始化阶段一次性加载并校验 contracts.WebRTCCalls，契约缺失或非正阈值立即 panic 快速失败。
var webRTCCallContract = func() webRTCCallPolicy {
	var contract webRTCCallPolicy
	if json.Unmarshal(contracts.WebRTCCalls, &contract) != nil || contract.RingMS <= 0 || contract.ActiveMS <= 0 ||
		contract.TurnTTLSeconds <= 0 || contract.MaxSDPBytes <= 0 || contract.MaxICECandidates <= 0 || contract.MaxICEBytes <= 0 ||
		contract.RedisKeyPrefix == "" || contract.Environment.STUNURLs == "" || contract.Environment.TURNURLs == "" || contract.Environment.Secret == "" {
		panic("invalid WebRTC contract")
	}
	return contract
}()

// webRTCIceConfig 持有已解析的 STUN/TURN 地址列表、TURN 共享密钥及整体配置有效性标记。
type webRTCIceConfig struct {
	stun, turn []string
	secret     string
	invalid    bool
}

// String 与 GoString 对配置做日志脱敏，防止 TURN 共享密钥随调试日志或错误打印泄露。
func (webRTCIceConfig) String() string   { return "WebRTCIceConfig [redacted]" }
func (webRTCIceConfig) GoString() string { return "WebRTCIceConfig [redacted]" }

// webRTCIceServer 对应浏览器 RTCIceServer JSON 结构。
type webRTCIceServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// webRTCIceResult 为 /api/v2/calls/ice-servers 的响应载荷；仅在包含 TURN 凭证时填充 ExpiresAt。
type webRTCIceResult struct {
	Servers   []webRTCIceServer `json:"ice_servers"`
	ExpiresAt *time.Time        `json:"expires_at"`
}

// configuredWebRTCIce 通过环境变量读取函数解析 STUN/TURN 配置。
// 任意 URL 非法，或配置了 TURN 地址却缺少共享密钥时，将 invalid 置为 true，路由层据此返回 503。
func configuredWebRTCIce(get func(string) string) webRTCIceConfig {
	env := webRTCCallContract.Environment
	stun, stunValid := webRTCIceURLs(get(env.STUNURLs), false)
	turn, turnValid := webRTCIceURLs(get(env.TURNURLs), true)
	secret := get(env.Secret)
	return webRTCIceConfig{stun: stun, turn: turn, secret: secret,
		invalid: !stunValid || !turnValid || (len(turn) != 0 && strings.TrimSpace(secret) == "")}
}

// webRTCHostname 限制非 IPv6 主机名仅由字母、数字、点号与连字符构成（可带可选根域名尾点）。
var webRTCHostname = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.?$`)

// webRTCIceURLs 解析逗号分隔的 STUN 或 TURN 地址列表，执行去重、最多 8 条上限以及协议/主机/IPv6/端口/传输参数严格校验。
func webRTCIceURLs(raw string, turn bool) ([]string, bool) {
	var urls []string
	for _, rawURL := range strings.Split(raw, ",") {
		address := strings.TrimSpace(rawURL)
		if address == "" || slices.Contains(urls, address) {
			continue
		}
		if len(urls) == 8 {
			return nil, false
		}
		scheme, value, ok := strings.Cut(address, ":")
		if !ok || (turn && scheme != "turn" && scheme != "turns") || (!turn && scheme != "stun" && scheme != "stuns") {
			return nil, false
		}
		// 仅 TURN 允许携带 ?transport=udp 或 ?transport=tcp，同时禁止路径、凭据、片段或编码字符混入主机段。
		host, transport, hasQuery := strings.Cut(value, "?")
		if (hasQuery && (!turn || (transport != "transport=udp" && transport != "transport=tcp"))) ||
			strings.ContainsAny(host, "/\\@#%") || strings.HasSuffix(host, ":") {
			return nil, false
		}
		// 借用标准 URL 解析器拆分主机名与端口，并核对规范化后的 Host 未发生静默改写。
		parsed, err := url.Parse("https://" + host)
		if err != nil || parsed.Host != host || parsed.Hostname() == "" {
			return nil, false
		}
		hostname := parsed.Hostname()
		if strings.HasPrefix(host, "[") {
			// 方括号字面量必须是合法 IPv6 地址。
			if !strings.Contains(hostname, ":") || net.ParseIP(hostname) == nil {
				return nil, false
			}
		} else if !webRTCHostname.MatchString(hostname) || strings.Count(host, ":") > 1 {
			return nil, false
		}
		if port := parsed.Port(); port != "" {
			if number, err := strconv.Atoi(port); err != nil || number < 1 || number > 65535 {
				return nil, false
			}
		}
		urls = append(urls, address)
	}
	return urls, true
}

// credentials 基于当前登录用户与时钟签发 ICE 服务器配置。
// TURN 凭证遵循 coturn 共享密钥 REST 约定：username 为 "<过期Unix秒>:<用户ID>"，credential 为其 HMAC-SHA1 的 Base64 编码。
func (config webRTCIceConfig) credentials(actor int64, now time.Time) webRTCIceResult {
	out := webRTCIceResult{Servers: make([]webRTCIceServer, 0, 2)}
	if len(config.stun) != 0 {
		out.Servers = append(out.Servers, webRTCIceServer{URLs: config.stun})
	}
	if len(config.turn) != 0 {
		expiry := time.Unix(now.Unix()+webRTCCallContract.TurnTTLSeconds, 0).UTC()
		username := strconv.FormatInt(expiry.Unix(), 10) + ":" + strconv.FormatInt(actor, 10)
		mac := hmac.New(sha1.New, []byte(config.secret))
		_, _ = mac.Write([]byte(username))
		out.Servers = append(out.Servers, webRTCIceServer{URLs: config.turn, Username: username,
			Credential: base64.StdEncoding.EncodeToString(mac.Sum(nil))})
		out.ExpiresAt = &expiry
	}
	return out
}

// webRTCIceRoute 处理 GET /api/v2/calls/ice-servers：鉴权后校验 ICE 配置可用性并返回短期凭证。
// 未匹配路径或方法时返回 false 交由后续路由继续分发。
func webRTCIceRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	if r.Method != http.MethodGet || r.URL.EscapedPath() != "/api/v2/calls/ice-servers" {
		return false
	}
	// 临时 TURN 凭证与用户强绑定，禁止任何客户端或中间代理缓存。
	w.Header().Set("Cache-Control", "private, no-store")
	actor, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	if config.webRTCIce.invalid {
		respond(w, 503, 50301, "通话配置暂不可用", nil)
		return true
	}
	respond(w, 200, 200, "success", config.webRTCIce.credentials(actor, config.clock()))
	return true
}
