// 本文件实现 v2 HTTP 接口的分布式准入限流（基于 Redis Lua 固定时间窗口）及统一 v2 错误响应格式。
// 请求按路径与 HTTP 方法划分为 auth、ai、transfer、read、write 五个限流档位，并按规范化后的客户端 IP 分桶计数；
// 普通路由在 Redis 异常时按 fail-open 降级放行，高成本 AI 路由可通过 failClosed 参数切换为 fail-closed 返回 503。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// admissionLua 在单次 Redis EVAL 中原子初始化窗口或递增计数，确保所有后端实例共享同一窗口截止时间并拒绝无 TTL 的异常键。
// One EVAL shares the first admission's deadline across all backend instances.
const admissionLua = `local used = redis.call('GET', KEYS[1])
if not used then
  redis.call('SET', KEYS[1], 1, 'PX', ARGV[2])
  return {1, tonumber(ARGV[1])-1, tonumber(ARGV[2])}
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then return redis.error_reply('invalid admission expiry') end
if tonumber(used) >= tonumber(ARGV[1]) then return {0, 0, ttl} end
local count = redis.call('INCR', KEYS[1])
return {1, tonumber(ARGV[1])-count, ttl}`

// admissionTier 定义单个限流档位的名称、窗口配额上限及窗口时长（秒）。
type admissionTier struct {
	name           string
	limit, seconds int64
}

// admissionResult 表示单次准入判定结果：是否放行、当前窗口剩余配额与剩余有效期（毫秒）。
type admissionResult struct {
	admitted         bool
	remaining, ttlMS int64
}

// admissionStore 抽象底层分布式准入计数器实现。
type admissionStore interface {
	admit(context.Context, string, admissionTier) (admissionResult, error)
}

// admit 使用 1 秒超时执行 Redis Lua 限流脚本，并对返回的三元组边界值进行严格防御性校验。
func (s *RedisOTPSendLimiter) admit(ctx context.Context, key string, tier admissionTier) (admissionResult, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	values, err := s.client.Eval(ctx, admissionLua, []string{key}, tier.limit, tier.seconds*1000).Int64Slice()
	if err != nil {
		return admissionResult{}, err
	}
	if len(values) != 3 || (values[0] != 0 && values[0] != 1) || values[1] < 0 || values[1] >= tier.limit || values[2] < 0 {
		return admissionResult{}, errors.New("invalid admission reply")
	}
	return admissionResult{values[0] == 1, values[1], values[2]}, nil
}

// generationRoute 匹配全部 AI 会话生成接口路径；aiAdmissionTier 对应 AI 路由专用的 10 次/60 秒限流档位。
var generationRoute = regexp.MustCompile(`^ai/conversations/[^/]+/(generate|knowledge-generate|group-generate|moderation-generate)$`)
var aiAdmissionTier = admissionTier{"ai", 10, 60}

// classifyAdmission 按方法与去前缀后的 v2 相对路径映射限流档位（auth/ai/transfer/read/write）。
// 其中会话列表查询、会话吊销与当前令牌登出不归入严格 auth 档，避免正常登出与多端管理被登录防爆破配额误伤。
func classifyAdmission(method, path string) admissionTier {
	sessions := path == "auth/sessions" || strings.HasPrefix(path, "auth/sessions/")
	authException := sessions && (method == "GET" || method == "DELETE") || path == "auth/tokens/current" && method == "DELETE"
	switch {
	case strings.HasPrefix(path, "auth/") && !authException,
		method == "PATCH" && path == "users/me/email",
		method == "POST" && (path == "users/me/two-factor/setup" || path == "users/me/two-factor/confirm"),
		method == "DELETE" && path == "users/me/two-factor":
		return admissionTier{"auth", 10, 60}
	case method == "POST" && (generationRoute.MatchString(path) || path == "ai/media/describe" || path == "users/me/ai-provider/test"):
		return aiAdmissionTier
	case method == "GET" && path == "users/me/export", method == "POST" && (path == "media" || path == "media/private"), method == "PUT" && path == "users/me/avatar":
		return admissionTier{"transfer", 10, 60}
	case method == "GET" || method == "HEAD":
		return admissionTier{"read", 100, 10}
	default:
		return admissionTier{"write", 40, 10}
	}
}

// canonicalClientIP 将原始客户端 IP 归一化为标准地址字符串：
// 拒绝携带接口 Zone 的 IPv6，并将 IPv4-mapped IPv6（::ffff:a.b.c.d）还原为纯 IPv4，防止通过地址写法差异绕过限流桶。
func canonicalClientIP(raw string) string {
	ip, err := netip.ParseAddr(raw)
	if err != nil || ip.Zone() != "" {
		return "unknown"
	}
	return ip.Unmap().String()
}

// rejectAtAdmission 在请求进入主路由前执行前置准入检查，返回 true 表示请求已被拦截并写入响应。
// 当启用本地分片媒体草稿模式时，分片初始化与合并完成接口统一按 POST media 的 transfer 档位限流。
func rejectAtAdmission(w http.ResponseWriter, r *http.Request, config RefreshConfig, path string) bool {
	tier := classifyAdmission(r.Method, strings.TrimRight(path, "/"))
	if config.LocalStorage.mediaDraft && r.Method == "POST" && path == "media/uploads/init" {
		tier = classifyAdmission("POST", "media")
	}
	if _, ok := completeUploadID("/api/v2/" + path); ok && config.LocalStorage.mediaDraft && r.Method == "POST" {
		tier = classifyAdmission("POST", "media")
	}
	return applyAdmission(w, r, config, tier, "")
}

// applyAdmission 对指定档位执行限流；传入非空 failClosedPath 时表示限流后端不可用需严格拒绝（fail-closed）。
func applyAdmission(w http.ResponseWriter, r *http.Request, config RefreshConfig, tier admissionTier, failClosedPath string) bool {
	return applyAdmissionToPath(w, r, config, tier, failClosedPath, failClosedPath != "")
}

// applyAdmissionToPath 执行实际 Redis 准入判定、写入标准 RateLimit-* 响应头，并在超限或 fail-closed 异常时输出错误响应。
func applyAdmissionToPath(w http.ResponseWriter, r *http.Request, config RefreshConfig, tier admissionTier, path string, failClosed bool) bool {
	result, err := admissionResult{}, errAdmissionUnavailable
	if config.Admission != nil {
		key := "neko:v2:admission:1:" + tier.name + ":" + canonicalClientIP(requestIP(r, config.TrustProxy))
		result, err = config.Admission.admit(r.Context(), key, tier)
	}
	if err != nil {
		// 限流组件不可用时：fail-closed 场景直接返回 503 防止上游资源被打穿；普通场景返回 false 放行。
		if failClosed {
			respondV2HTTPErrorPath(w, r, path, 503, 50301, "服务暂不可用，请稍后重试。")
		}
		return failClosed
	}
	// 将毫秒级剩余 TTL 向上取整为秒（至少 1 秒），统一写入限流提示头。
	delay := strconv.FormatInt(max(1, (result.ttlMS+999)/1000), 10)
	w.Header().Set("RateLimit-Limit", strconv.FormatInt(tier.limit, 10))
	w.Header().Set("RateLimit-Remaining", strconv.FormatInt(result.remaining, 10))
	w.Header().Set("RateLimit-Reset", delay)
	if result.admitted {
		return false
	}
	w.Header().Set("Retry-After", delay)
	if path == "" {
		path = r.URL.EscapedPath()
	}
	respondV2HTTPErrorPath(w, r, path, 429, 42901, "请求过于频繁，请稍后重试")
	return true
}

// errAdmissionUnavailable 表示未配置或无法访问准入限流存储。
var errAdmissionUnavailable = errors.New("admission unavailable")

// respondV2HTTPError 使用当前请求的转义路径输出与 Nuxt v2 兼容的统一错误包结构。
func respondV2HTTPError(w http.ResponseWriter, r *http.Request, status, code int, message string) {
	respondV2HTTPErrorPath(w, r, r.URL.EscapedPath(), status, code, message)
}

// respondV2HTTPErrorPath 输出带有指定路由模板/路径的 v2 标准错误 JSON；HEAD 请求仅写状态码不写响应体。
func respondV2HTTPErrorPath(w http.ResponseWriter, r *http.Request, path string, status, code int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"error": true, "url": path, "statusCode": status, "statusMessage": message, "message": message,
			"data": map[string]interface{}{"code": code, "message": message, "data": nil, "meta": nil},
		})
	}
}
