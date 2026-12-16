// 本文件实现基于 Redis 的 OTP 发送双窗口限流器（RedisOTPSendLimiter），
// 同时复用于 OTP 校验尝试限流器的底层连接。
// 核心策略：按归一化账号的 SHA-256 哈希，通过 Lua 脚本原子执行「60 秒发送冷却」与「3600 秒内最多发送 5 次」双重约束。
package server

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// OTPSendLimiter 抽象验证码发送配额预占接口：返回 0 表示允许发送，返回正整数表示需等待的秒数。
// OTPSendLimiter reserves one send or returns the number of seconds to wait.
type OTPSendLimiter interface {
	ReserveOTP(context.Context, string) (int64, error)
}

// RedisOTPSendLimiter 封装基于 go-redis 的限流客户端，兼任发送限流器与验证尝试限流器实现。
type RedisOTPSendLimiter struct {
	client *redis.Client
}

// errOTPSendLimit 表示限流存储不可用或状态异常时的统一收敛错误（触发调用方 fail-closed）。
var errOTPSendLimit = errors.New("OTP rate limit unavailable")

// NewRedisOTPSendLimiter 根据环境变量读取函数解析 Redis 连接配置并初始化限流器，
// 强制开启 ContextTimeoutEnabled 以保证每次限流调用的 2 秒上下文超时生效。
func NewRedisOTPSendLimiter(lookup func(string) (string, bool)) (*RedisOTPSendLimiter, error) {
	options, err := redisSourceOptions(lookup)
	if err != nil {
		return nil, errOTPSendLimit
	}
	options.ContextTimeoutEnabled = true
	return &RedisOTPSendLimiter{client: redis.NewClient(options)}, nil
}

// Close 关闭底层 Redis 客户端连接池，用于服务优雅停机阶段资源释放。
func (l *RedisOTPSendLimiter) Close() error {
	return l.client.Close()
}

// otpSendLimitLua 原子判定发送频率并更新冷却键（KEYS[1]）与小时窗口计数键（KEYS[2]）：
// 1. 若任一键缺少 TTL（PTTL == -1）或计数值不在 [0, 5] 整数范围，返回错误触发 fail-closed；
// 2. 冷却未结束或窗口计数已满 5 次时，取较大剩余毫秒数向上取整为秒（至少 1 秒）返回；
// 3. 允许发送时初始化或递增 3600 秒窗口计数，并写入 60 秒冷却标记后返回 0。
const otpSendLimitLua = `local cooldown = redis.call('PTTL', KEYS[1])
local window = redis.call('PTTL', KEYS[2])
local count = tonumber(redis.call('GET', KEYS[2]) or '0')
if cooldown == -1 or window == -1 or not count or count < 0 or count > 5 or count ~= math.floor(count) then
  return redis.error_reply('invalid OTP rate limit state')
end
local retry = cooldown
if count >= 5 then
  retry = math.max(retry, window)
end
if retry >= 0 then
  return math.max(1, math.ceil(retry / 1000))
end
if window == -2 then
  redis.call('SET', KEYS[2], '1', 'EX', 3600)
else
  redis.call('INCR', KEYS[2])
end
redis.call('SET', KEYS[1], '1', 'EX', 60)
return 0`

// otpSendKeys 将账号中的 ASCII 大写字母归一化为小写并计算 SHA-256，
// 使用花括号 hash tag（{<hash>}）确保 :cooldown 与 :window 两个键在 Redis Cluster 中落入同一哈希槽。
func otpSendKeys(account string) []string {
	normalized := strings.Map(func(c rune) rune {
		if c >= 'A' && c <= 'Z' {
			return c + ('a' - 'A')
		}
		return c
	}, account)
	prefix := fmt.Sprintf("neko:auth:otp-send:v1:{%x}", sha256.Sum256([]byte(normalized)))
	return []string{prefix + ":cooldown", prefix + ":window"}
}

// ReserveOTP 在 2 秒超时内为指定账号预占一次 OTP 发送配额；
// 返回 0 表示放行，返回 (0, 3600] 表示需等待的秒数，异常或越界结果统一返回 errOTPSendLimit。
func (l *RedisOTPSendLimiter) ReserveOTP(ctx context.Context, account string) (int64, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	retry, err := l.client.Eval(ctx, otpSendLimitLua, otpSendKeys(account)).Int64()
	// 校验返回秒数落在合理窗口上限 3600 秒内，防止损坏状态被透传到 Retry-After 响应头。
	if err != nil || retry < 0 || retry > 3600 {
		return 0, errOTPSendLimit
	}
	return retry, nil
}
