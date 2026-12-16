// 基于 Redis 原子 Lua 脚本的 AI 模型请求配额限流器。
// 同时实施单用户维度与全局服务维度限流，所有 AI 推理入口共享 requireAIModelQuota；
// 严格遵循 Fail-Closed 原则：限流器缺失、配置非法、Redis 故障或返回值异常时均拒绝放行（映射 503）。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/redis/go-redis/v9"
)

// aiQuotaDefinition 描述从嵌入契约加载的限流窗口时长、默认阈值、Redis 键前缀与原子扣减脚本。
type aiQuotaDefinition struct {
	WindowMilliseconds int64
	ActorLimit         int64
	ServiceLimit       int64
	MaxLimit           int64
	KeyPrefix          string
	Lua                string
}

// aiQuotaContract 在启动时解析配额契约，缺少键前缀或 Lua 脚本时立即 panic 阻断带病启动。
var aiQuotaContract = func() aiQuotaDefinition {
	var contract aiQuotaDefinition
	if json.Unmarshal(contracts.AIModelQuota, &contract) != nil || contract.KeyPrefix == "" || contract.Lua == "" {
		panic("invalid AI quota contract")
	}
	return contract
}()

// errAIQuotaUnavailable 表示配额服务不可用、配置异常或上下文已取消，用于触发 Fail-Closed 拒绝。
var errAIQuotaUnavailable = errors.New("AI quota unavailable")

// aiQuotaExceeded 表示用户或全局配额已耗尽，retryAfter 指示客户端应在多少秒后重试（用于 Retry-After 头）。
type aiQuotaExceeded struct{ retryAfter int64 }

func (aiQuotaExceeded) Error() string { return "AI quota exhausted" }

// AIModelQuotaLimiter 抽象配额预扣接口；返回 retryAfter == 0 表示扣减成功放行，> 0 表示需等待的秒数。
type AIModelQuotaLimiter interface {
	ReserveAIModelQuota(context.Context, int64, int64) (int64, error)
}

// RedisAIModelQuota 是基于 Redis Lua 脚本的 AIModelQuotaLimiter 生产实现。
type RedisAIModelQuota struct {
	client     *redis.Client
	actorLimit int64
	totalLimit int64
}

// NewRedisAIModelQuota 根据环境变量构造 Redis AI 配额限流器：
// 强制启用 Context 超时、禁用自动重试以防止重复扣减并设 2 秒建连超时，同时加载用户/全局每分钟限额。
func NewRedisAIModelQuota(lookup func(string) (string, bool)) (*RedisAIModelQuota, error) {
	options, err := redisSourceOptions(lookup)
	if err != nil {
		return nil, errAIQuotaUnavailable
	}
	options.ContextTimeoutEnabled = true
	options.MaxRetries = -1
	options.DialTimeout = 2 * time.Second
	return &RedisAIModelQuota{
		client:     redis.NewClient(options),
		actorLimit: aiQuotaLimit(lookup, "AI_QUOTA_ACTOR_PER_MINUTE", aiQuotaContract.ActorLimit),
		totalLimit: aiQuotaLimit(lookup, "AI_QUOTA_SERVICE_PER_MINUTE", aiQuotaContract.ServiceLimit),
	}, nil
}

// aiQuotaLimit 解析限额环境变量：未配置时回退至契约默认值；
// 格式不规范（如前导零/空格）或超出 [2, MaxLimit] 时返回 0，使后续 Reserve 走 Fail-Closed 拒放。
func aiQuotaLimit(lookup func(string) (string, bool), name string, fallback int64) int64 {
	value, provided := lookup(name)
	if !provided {
		return fallback
	}
	n, err := strconv.ParseInt(value, 10, 64)
	if err != nil || n < 2 || n > aiQuotaContract.MaxLimit || strconv.FormatInt(n, 10) != value {
		return 0
	}
	return n
}

// Close 关闭底层 Redis 客户端连接池。
func (l *RedisAIModelQuota) Close() error { return l.client.Close() }

// ReserveAIModelQuota 在 2 秒超时窗口内执行原子 Lua 脚本，同时校验并扣减 actor 与全局服务两把键的配额；
// 单次 cost 仅允许 1（单阶段推理）或 2（两阶段工具提案+生成推理）。
func (l *RedisAIModelQuota) ReserveAIModelQuota(ctx context.Context, actor, cost int64) (int64, error) {
	if actor < 1 || actor > 9007199254740991 || cost < 1 || cost > 2 || l.actorLimit == 0 || l.totalLimit == 0 {
		return 0, errAIQuotaUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	prefix := aiQuotaContract.KeyPrefix
	keys := []string{prefix + ":actor:" + strconv.FormatInt(actor, 10), prefix + ":service"}
	retry, err := l.client.Eval(ctx, aiQuotaContract.Lua, keys,
		cost, l.actorLimit, l.totalLimit, aiQuotaContract.WindowMilliseconds, aiQuotaContract.MaxLimit).Int64()
	if err != nil || retry < 0 || retry > aiQuotaContract.WindowMilliseconds/1000 {
		return 0, errAIQuotaUnavailable
	}
	return retry, nil
}

// requireAIModelQuota 作为所有 AI 推理入口的统一配额闸门：
// 限流器为空或发生异常时 Fail-Closed 返回 errAIQuotaUnavailable；超额时返回携带重试秒数的 aiQuotaExceeded。
func requireAIModelQuota(ctx context.Context, limiter AIModelQuotaLimiter, actor, cost int64) error {
	if limiter == nil || ctx.Err() != nil {
		return errAIQuotaUnavailable
	}
	retry, err := limiter.ReserveAIModelQuota(ctx, actor, cost)
	if err != nil || ctx.Err() != nil || retry < 0 || retry > aiQuotaContract.WindowMilliseconds/1000 {
		return errAIQuotaUnavailable
	}
	if retry > 0 {
		return aiQuotaExceeded{retryAfter: retry}
	}
	return nil
}
