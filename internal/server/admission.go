package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"
)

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

type admissionTier struct {
	name           string
	limit, seconds int64
}
type admissionResult struct {
	admitted         bool
	remaining, ttlMS int64
}
type admissionStore interface {
	admit(context.Context, string, admissionTier) (admissionResult, error)
}

func (s *RedisOTPSendLimiter) admit(ctx context.Context, key string, tier admissionTier) (admissionResult, error) {
	if s == nil || s.client == nil {
		return admissionResult{}, errAdmissionUnavailable
	}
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

var generationRoute = regexp.MustCompile(`^ai/conversations/[^/]+/(generate|knowledge-generate|group-generate|moderation-generate)$`)
var aiAdmissionTier = admissionTier{"ai", 10, 60}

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

func canonicalClientIP(raw string) string {
	ip, err := netip.ParseAddr(raw)
	if err != nil || ip.Zone() != "" {
		return "unknown"
	}
	return ip.Unmap().String()
}

func rejectAtAdmission(w http.ResponseWriter, r *http.Request, config RefreshConfig, path string) bool {
	tier := classifyAdmission(r.Method, strings.TrimRight(path, "/"))
	if config.LocalStorage.mediaDraft && r.Method == "POST" && path == "media/uploads/init" {
		tier = classifyAdmission("POST", "media")
	}
	if _, ok := completeUploadID("/api/v2/" + path); ok && config.LocalStorage.mediaDraft && r.Method == "POST" {
		tier = classifyAdmission("POST", "media")
	}
	return applyAdmissionToPath(w, r, config, tier, "", false)
}

// Dedicated AI operations require admission even on standalone handlers.
func applyAdmission(w http.ResponseWriter, r *http.Request, config RefreshConfig, tier admissionTier, path string) bool {
	return applyAdmissionToPath(w, r, config, tier, path, true)
}

// A route can tighten the default policy, but cannot opt out of auth/AI protection.
func applyAdmissionToPath(w http.ResponseWriter, r *http.Request, config RefreshConfig, tier admissionTier, path string, failClosed bool) bool {
	// cmd/server always installs a store. A nil interface means general
	// admission was never configured, unlike a typed nil or a failed store.
	if config.Admission == nil && !failClosed {
		return false
	}
	if path == "" {
		path = r.URL.EscapedPath()
	}
	result, err := admissionResult{}, errAdmissionUnavailable
	if config.Admission != nil {
		key := "neko:v2:admission:1:" + tier.name + ":" + canonicalClientIP(requestIP(r, config.TrustProxy))
		result, err = config.Admission.admit(r.Context(), key, tier)
	}
	if err != nil {
		failClosed = failClosed || tier.name == "auth" || tier.name == "ai"
		recordAdmissionFailure(r.Context(), tier, failClosed)
		if failClosed {
			respondV2HTTPErrorPath(w, r, path, 503, 50301, "服务暂不可用，请稍后重试。")
		}
		return failClosed
	}
	delay := strconv.FormatInt(max(1, (result.ttlMS+999)/1000), 10)
	w.Header().Set("RateLimit-Limit", strconv.FormatInt(tier.limit, 10))
	w.Header().Set("RateLimit-Remaining", strconv.FormatInt(result.remaining, 10))
	w.Header().Set("RateLimit-Reset", delay)
	if result.admitted {
		return false
	}
	w.Header().Set("Retry-After", delay)
	respondV2HTTPErrorPath(w, r, path, 429, 42901, "请求过于频繁，请稍后重试")
	return true
}

func recordAdmissionFailure(ctx context.Context, tier admissionTier, failClosed bool) {
	request := requestTelemetryFrom(ctx)
	logger := telemetryLogger
	if request.telemetry != nil {
		request.telemetry.recordCache("degraded")
		logger = request.telemetry.logger
	}
	// Neither the Redis error nor its key is safe to log.
	logger.LogAttrs(ctx, slog.LevelWarn, "admission.redis_unavailable",
		slog.String("event", "admission.redis_unavailable"), slog.String("tier", tier.name),
		slog.Bool("fail_closed", failClosed), slog.String("request_id", request.id))
}

var errAdmissionUnavailable = errors.New("admission unavailable")

func respondV2HTTPError(w http.ResponseWriter, r *http.Request, status, code int, message string) {
	respondV2HTTPErrorPath(w, r, r.URL.EscapedPath(), status, code, message)
}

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
