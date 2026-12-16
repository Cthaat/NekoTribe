// notification_events.go 实现基于 Redis Pub/Sub 的用户通知事件发布器。
// 职责：将通知创建、已读更新、删除与恢复等状态变更封装为标准信封（type/data/timestamp + server_id），
// 并发布到 ws:user:<user_id> 频道，供跨实例 WebSocket 连接（见 notification_source.go / notification_ws.go）消费。

package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// errNotificationEvent 表示通知事件通道配置非法或发布/关闭操作不可用。
var errNotificationEvent = errors.New("notification event unavailable")

// redisEventClient 抽象底层 Redis Publish 与 Close 能力，便于测试注入替身实现。
type redisEventClient interface {
	Publish(context.Context, string, interface{}) *redis.IntCmd
	Close() error
}

// NotificationEventPublisher 定义面向业务层的用户通知实时事件发布接口。
type NotificationEventPublisher interface {
	Publish(context.Context, int64, string, map[string]interface{}) error
}

// UserEventPublisher owns its Redis client and must be closed at shutdown.
// Construction is lazy and does not contact Redis.
// UserEventPublisher 持有独立 Redis 客户端、当前实例唯一 serverID 及可注入时钟，用于发布用户级通知事件。
type UserEventPublisher struct {
	client   redisEventClient
	serverID string
	clock    func() time.Time
}

// NewUserEventPublisher 根据 Redis URL 创建事件发布器；空 URL 默认连接本机 6379/0，
// 强制校验 redis:// 或 rediss:// 协议，关闭重试并设置 1.5 秒短超时防止阻塞请求。
func NewUserEventPublisher(rawURL string) (*UserEventPublisher, error) {
	if rawURL == "" {
		rawURL = "redis://127.0.0.1:6379/0"
	}
	if !strings.HasPrefix(rawURL, "redis://") && !strings.HasPrefix(rawURL, "rediss://") {
		return nil, errNotificationEvent
	}
	options, err := redis.ParseURL(rawURL)
	if err != nil {
		return nil, errNotificationEvent
	}
	options.MaxRetries = -1
	options.DialTimeout = 1500 * time.Millisecond
	options.ReadTimeout = 1500 * time.Millisecond
	options.WriteTimeout = 1500 * time.Millisecond
	return newUserEventPublisher(options)
}

// NewConfiguredUserEventPublisher uses exactly the same deployment settings as
// the notification subscriber; construction does not connect to Redis.
// 复用 redisSourceOptions 解析环境变量，确保发布端与订阅端连接到同一 Redis 实例。
func NewConfiguredUserEventPublisher(lookup func(string) (string, bool)) (*UserEventPublisher, error) {
	options, err := redisSourceOptions(lookup)
	if err != nil {
		return nil, errNotificationEvent
	}
	return newUserEventPublisher(options)
}

// newUserEventPublisher 为发布器生成随机 go_<uuid> 实例标识并开启上下文超时控制。
func newUserEventPublisher(options *redis.Options) (*UserEventPublisher, error) {
	id, err := randomUUID()
	if err != nil {
		return nil, errNotificationEvent
	}
	options.ContextTimeoutEnabled = true
	return &UserEventPublisher{client: redis.NewClient(options), serverID: "go_" + id, clock: time.Now}, nil
}

// Close 释放底层 Redis 客户端资源；对 nil 接收者或空客户端安全返回 nil。
func (p *UserEventPublisher) Close() error {
	if p == nil || p.client == nil {
		return nil
	}
	if p.client.Close() != nil {
		return errNotificationEvent
	}
	return nil
}

// buildNotificationEvent 校验用户 ID（JS 安全正整数范围）、白名单事件名与实例 ID，
// 复制 data 并注入 server_id 后序列化为 JSON，同时返回目标频道名 ws:user:<user_id>。
func buildNotificationEvent(user int64, kind string, data map[string]interface{}, serverID string, timestamp int64) (string, []byte, error) {
	if user <= 0 || user > 9007199254740991 || serverID == "" {
		return "", nil, errNotificationEvent
	}
	if !isNotificationEvent(kind) {
		return "", nil, errNotificationEvent
	}
	// 浅拷贝调用方 map 再附加 server_id，避免产生外部副作用。
	copyData := make(map[string]interface{}, len(data)+1)
	for key, value := range data {
		copyData[key] = value
	}
	copyData["server_id"] = serverID
	payload, err := json.Marshal(struct {
		Type      string                 `json:"type"`
		Data      map[string]interface{} `json:"data"`
		Timestamp int64                  `json:"timestamp"`
	}{kind, copyData, timestamp})
	if err != nil {
		return "", nil, errNotificationEvent
	}
	return fmt.Sprintf("ws:user:%d", user), payload, nil
}

// isNotificationEvent 判断事件类型是否属于受支持的通知事件白名单。
func isNotificationEvent(kind string) bool {
	switch kind {
	case "notification_created", "notification_read_status_updated", "notifications_read_status_updated", "notification_deleted", "notification_restored":
		return true
	default:
		return false
	}
}

// Publish 将指定类型的通知事件以 1.5 秒上限超时发布至目标用户的 Redis 频道。
func (p *UserEventPublisher) Publish(ctx context.Context, user int64, kind string, data map[string]interface{}) error {
	if p == nil || p.client == nil || p.clock == nil {
		return errNotificationEvent
	}
	if ctx.Err() != nil {
		return errNotificationEvent
	}
	channel, payload, err := buildNotificationEvent(user, kind, data, p.serverID, p.clock().UnixMilli())
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	if err = p.client.Publish(ctx, channel, payload).Err(); err != nil {
		return errNotificationEvent
	}
	return nil
}
