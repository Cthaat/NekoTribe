// 本文件实现基于 Redis Lua 脚本的 OTP 验证码核验尝试次数限流逻辑，
// 用于在比对 bcrypt 哈希前原子预占校验配额（单个 verification_id 在 1 小时内最多尝试 5 次），
// 防止暴力穷举验证码；当限流器缺失或 Redis 异常时统一按 fail-closed 策略返回 503。
package server

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"time"
)

// OTPAttemptLimiter 抽象单个已签发 OTP 的尝试次数预占接口；
// 返回 true 表示允许执行本次比对，返回 false 表示尝试次数已耗尽。
// OTPAttemptLimiter atomically reserves a code comparison for an issued OTP.
type OTPAttemptLimiter interface {
	ReserveOTPAttempt(context.Context, string) (bool, error)
}

// otpAttemptLimitLua 原子检查并递增单次验证任务的尝试计数：
// 1. 键不存在（PTTL == -2）时初始化为 1 并设置 3600 秒过期；
// 2. 校验 TTL 与计数值合法性（必须为 1~5 的整数且具备过期时间），防止脏数据绕过限流；
// 3. 已达上限 5 次时返回 0 拒绝，否则自增并返回 1 放行。
const otpAttemptLimitLua = `local ttl = redis.call('PTTL', KEYS[1])
if ttl == -2 then
  redis.call('SET', KEYS[1], '1', 'EX', 3600)
  return 1
end
local count = tonumber(redis.call('GET', KEYS[1]))
if ttl < 0 or not count or count < 1 or count > 5 or count ~= math.floor(count) then
  return redis.error_reply('invalid OTP attempt limit state')
end
if count == 5 then return 0 end
redis.call('INCR', KEYS[1])
return 1`

// otpAttemptKey 对 verificationID 做 SHA-256 摘要生成定长 Redis 键，避免原文暴露或包含特殊字符。
func otpAttemptKey(verificationID string) string {
	return fmt.Sprintf("neko:auth:otp-attempt:v1:%x", sha256.Sum256([]byte(verificationID)))
}

// ReserveOTPAttempt 在 2 秒超时内执行 Lua 脚本为指定 verificationID 预占一次比对机会；
// 仅接受脚本返回 0 或 1，任何错误或非预期返回值均收敛为 errOTPSendLimit。
func (l *RedisOTPSendLimiter) ReserveOTPAttempt(ctx context.Context, verificationID string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	result, err := l.client.Eval(ctx, otpAttemptLimitLua, []string{otpAttemptKey(verificationID)}).Int64()
	// 严格校验返回值只能为 0（超限）或 1（放行），异常状态一律按不可用处理。
	if err != nil || (result != 0 && result != 1) {
		return false, errOTPSendLimit
	}
	return result == 1, nil
}

// requireOTPAttempt 作为 HTTP 处理层守卫：未配置限流器或 Redis 异常时 fail-closed 返回 503，
// 尝试次数用尽时返回 429 提示重新获取验证码，仅在成功预占配额后返回 true。
func requireOTPAttempt(w http.ResponseWriter, r *http.Request, limiter OTPAttemptLimiter, verificationID string) bool {
	if limiter == nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return false
	}
	allowed, err := limiter.ReserveOTPAttempt(r.Context(), verificationID)
	if err != nil {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return false
	}
	if !allowed {
		respond(w, 429, 42901, "验证码尝试次数已用完，请重新获取验证码", nil)
	}
	return allowed
}
