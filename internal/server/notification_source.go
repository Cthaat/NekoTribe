// notification_source.go 实现基于 Redis Pub/Sub 的实时事件订阅源（用户通知/在线状态与聊天室频道），
// 并提供统一的 Redis 部署参数解析函数 redisSourceOptions（同时被事件发布器与 OTP 限流器复用）。
// 关键机制：订阅握手期校验全部频道 ACK 并缓存早到消息；运行期通过 30 秒心跳 Ping 与 65 秒读超时暴露断链，
// 避免 go-redis Channel() 静默重连掩盖订阅丢失，同时限制单实例最大活跃订阅数与背压丢弃保护。

package server

import (
	"context"
	"fmt"
	"net"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// NotificationEventSource 抽象按用户 ID 订阅实时事件流的接口，返回消息通道与幂等停止函数。
type NotificationEventSource interface {
	Subscribe(context.Context, int64) (<-chan []byte, func(), error)
}

// RedisNotificationSource 管理共享 Redis 客户端及其上活跃的 PubSub 订阅集合，支持并发安全关闭。
type RedisNotificationSource struct {
	client *redis.Client
	mu     sync.Mutex
	closed bool
	active map[*redis.PubSub]func()
}

// Ping 对底层 Redis 连接执行连通性探测，仅当返回 PONG 时视为健康。
func (s *RedisNotificationSource) Ping(ctx context.Context) error {
	if s == nil || s.client == nil {
		return errNotificationEvent
	}
	if reply, err := s.client.Ping(ctx).Result(); err != nil || reply != "PONG" {
		return errNotificationEvent
	}
	return nil
}

// Resolve deployment settings without printing credentials. Explicit host,
// port, database and password override the URL, as in the Nuxt configuration.
// redisSourceOptions 按部署环境解析 Redis 连接选项：检测 Docker 标志并应用 DOCKER_REDIS_* 覆写，
// 校验 URL 协议/端口合法性，随后用显式 host/port/db/password 覆盖 URL 字段并配置短超时与禁用自动重试。
func redisSourceOptions(lookup func(string) (string, bool)) (*redis.Options, error) {
	get := func(keys ...string) string {
		for _, key := range keys {
			if value, ok := lookup(key); ok && value != "" {
				return value
			}
		}
		return ""
	}
	// 检查是否运行于容器环境，若开启则允许 DOCKER_REDIS_* 覆盖通用原生配置。
	docker := false
	for _, key := range []string{"NEKOTRIBE_DOCKER", "RUNNING_IN_DOCKER", "GO_BACKEND_DOCKER"} {
		switch strings.ToLower(strings.TrimSpace(get(key))) {
		case "true", "1", "yes", "on":
			docker = true
		}
	}
	urlValue := sharedNativeEnv(lookup, "REDIS_URL")
	host := sharedNativeEnv(lookup, "REDIS_HOST")
	port := sharedNativeEnv(lookup, "REDIS_PORT")
	if docker {
		if v := get("DOCKER_REDIS_URL"); v != "" {
			urlValue = v
		}
		if v := get("DOCKER_REDIS_HOST"); v != "" {
			host = v
		}
		if v := get("DOCKER_REDIS_PORT"); v != "" {
			port = v
		}
	}
	if urlValue == "" {
		urlValue = "redis://127.0.0.1:6379/0"
	}
	if !strings.Contains(urlValue, "://") {
		urlValue = "redis://" + urlValue
	}
	parsed, err := url.Parse(urlValue)
	if err != nil || (parsed.Scheme != "redis" && parsed.Scheme != "rediss") ||
		parsed.Hostname() == "" || parsed.Fragment != "" {
		return nil, errNotificationEvent
	}
	if _, err := configInt(parsed.Port(), 6379, 1, 65535); err != nil {
		return nil, errNotificationEvent
	}
	opts, err := redis.ParseURL(urlValue)
	if err != nil {
		return nil, errNotificationEvent
	}
	existingHost, existingPort, err := net.SplitHostPort(opts.Addr)
	if err != nil {
		return nil, errNotificationEvent
	}
	if host != "" {
		existingHost = host
	}
	if port != "" {
		n, e := strconv.Atoi(port)
		if e != nil || n < 1 || n > 65535 {
			return nil, errNotificationEvent
		}
		existingPort = strconv.Itoa(n)
	}
	// 去除 IPv6 字面量外层方括号，交由后续 net.JoinHostPort 统一规范化拼接。
	if unbracketed, ok := strings.CutPrefix(existingHost, "["); ok {
		if ip, ok := strings.CutSuffix(unbracketed, "]"); ok && net.ParseIP(ip) != nil {
			existingHost = ip
		}
	}
	if _, err := configInt(existingPort, 6379, 1, 65535); err != nil ||
		existingHost == "" || strings.ContainsAny(existingHost, "/\r\n") || opts.DB < 0 || opts.DB > 65535 {
		return nil, errNotificationEvent
	}
	opts.Addr = net.JoinHostPort(existingHost, existingPort)
	// 若通过显式 host 覆盖了地址，同步更新 TLS SNI ServerName 保证证书校验一致。
	if opts.TLSConfig != nil {
		opts.TLSConfig.ServerName = existingHost
	}
	if db := sharedNativeEnv(lookup, "REDIS_DB"); db != "" {
		n, e := strconv.Atoi(db)
		if e != nil || n < 0 || n > 65535 {
			return nil, errNotificationEvent
		}
		opts.DB = n
	}
	if password := sharedNativeEnv(lookup, "REDIS_PASSWORD"); password != "" {
		opts.Password = password
	}
	opts.MaxRetries = -1
	opts.DialTimeout = 1500 * time.Millisecond
	opts.ReadTimeout = 1500 * time.Millisecond
	opts.WriteTimeout = 1500 * time.Millisecond
	return opts, nil
}

// NewRedisNotificationSource 根据环境变量 lookup 构造懒连接的 Redis 实时事件订阅源。
func NewRedisNotificationSource(lookup func(string) (string, bool)) (*RedisNotificationSource, error) {
	opts, err := redisSourceOptions(lookup)
	if err != nil {
		return nil, errNotificationEvent
	}
	return &RedisNotificationSource{client: redis.NewClient(opts), active: make(map[*redis.PubSub]func())}, nil
}

// Close 标记订阅源关闭，在锁外依次停止所有活跃 PubSub 会话后关闭底层 Redis 客户端。
func (s *RedisNotificationSource) Close() error {
	if s == nil || s.client == nil {
		return nil
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	// 复制停止函数快照后先解锁，避免 stop 内部再次获取 s.mu 导致死锁。
	stops := make([]func(), 0, len(s.active))
	for _, stop := range s.active {
		stops = append(stops, stop)
	}
	s.mu.Unlock()
	for _, stop := range stops {
		stop()
	}
	if s.client.Close() != nil {
		return errNotificationEvent
	}
	return nil
}

// Subscribe 订阅指定用户的私密事件频道 ws:user:<user_id> 以及全局在线状态频道 ws:presence。
func (s *RedisNotificationSource) Subscribe(ctx context.Context, user int64) (<-chan []byte, func(), error) {
	if s == nil || s.client == nil || user <= 0 || user > 9007199254740991 {
		return nil, nil, errNotificationEvent
	}
	userChannel := fmt.Sprintf("ws:user:%d", user)
	return s.subscribe(ctx, []string{userChannel, "ws:presence"}, func(channel string, body []byte) bool {
		return socketEventMatchesChannel(channel, userChannel, body)
	})
}

// SubscribeChatChannel 订阅指定聊天频道对应的 Redis 房间主题，并过滤非本频道或非法格式的事件载荷。
func (s *RedisNotificationSource) SubscribeChatChannel(ctx context.Context, id int64) (<-chan []byte, func(), error) {
	if s == nil || s.client == nil || id <= 0 || id > maxSocketID {
		return nil, nil, errNotificationEvent
	}
	channel := "ws:" + chatSocketRoom(id)
	return s.subscribe(ctx, []string{channel}, func(received string, body []byte) bool {
		return received == channel && validChatSocketEvent(id, body)
	})
}

// subscribe 建立 Redis PubSub 订阅：确认全部频道订阅成功、注册活跃句柄并启动心跳与读取协程。
func (s *RedisNotificationSource) subscribe(ctx context.Context, channels []string, matches func(string, []byte) bool) (<-chan []byte, func(), error) {
	ps := s.client.Subscribe(ctx, channels...)
	ackCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	confirmed := make(map[string]bool, len(channels))
	for _, channel := range channels {
		confirmed[channel] = false
	}
	// 握手确认期间缓存已到达且合法的早期消息（最多 16 条），避免首包事件在等待其余频道 ACK 时丢失。
	var early [][]byte
	for remaining := len(channels); remaining > 0; {
		ack, err := ps.Receive(ackCtx)
		if msg, ok := ack.(*redis.Message); ok && err == nil {
			data := []byte(msg.Payload)
			if len(data) <= 262144 && matches(msg.Channel, data) {
				if len(early) == 16 {
					cancel()
					_ = ps.Close()
					return nil, nil, errNotificationEvent
				}
				early = append(early, data)
			}
			continue
		}
		confirmation, ok := ack.(*redis.Subscription)
		if err != nil || !ok || confirmation == nil || confirmation.Kind != "subscribe" {
			cancel()
			_ = ps.Close()
			return nil, nil, errNotificationEvent
		}
		// 仅接受预期列表内且未重复确认的频道 ACK，异常响应直接中止订阅。
		if received, expected := confirmed[confirmation.Channel]; !expected || received {
			cancel()
			_ = ps.Close()
			return nil, nil, errNotificationEvent
		}
		confirmed[confirmation.Channel] = true
		remaining--
	}
	cancel()
	out := make(chan []byte, 16)
	for _, body := range early {
		out <- body
	}
	done := make(chan struct{})
	var once sync.Once
	// stop 幂等关闭 PubSub 并从活跃表注销，供调用方、上下文取消、心跳失败与优雅关机共用。
	stop := func() {
		once.Do(func() { close(done); _ = ps.Close(); s.mu.Lock(); delete(s.active, ps); s.mu.Unlock() })
	}
	s.mu.Lock()
	// 订阅源已关闭或并发活跃订阅达到上限（1024）时拒绝新订阅。
	if s.closed || len(s.active) >= 1024 {
		s.mu.Unlock()
		stop()
		return nil, nil, errNotificationEvent
	}
	s.active[ps] = stop
	s.mu.Unlock()
	stopOnCancel := context.AfterFunc(ctx, stop)
	heartbeatDone := make(chan struct{})
	// 心跳协程每 30 秒发送一次 PubSub Ping，探测失败则主动终止订阅以触发上层感知。
	go func() {
		defer close(heartbeatDone)
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				pingCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
				err := ps.Ping(pingCtx)
				cancel()
				if err != nil {
					stop()
					return
				}
			}
		}
	}()
	// 读取协程循环接收 Redis 推送；退出时按顺序停止心跳并关闭 out 通道通知下游。
	go func() {
		defer close(out)
		defer stopOnCancel()
		defer func() { stop(); <-heartbeatDone }()
		for {
			// Channel() reconnects internally and masks a lost subscription. Surface
			// the first read failure so the hybrid source can report/retry it.
			// 超时 65 秒（大于两倍心跳周期）仍未收到任何消息或 Pong 时判定连接失活。
			message, err := ps.ReceiveTimeout(ctx, 65*time.Second)
			if err != nil {
				return
			}
			event, ok := message.(*redis.Message)
			if !ok {
				if _, pong := message.(*redis.Pong); pong {
					continue
				}
				return
			}
			data := []byte(event.Payload)
			if len(data) > 262144 || !matches(event.Channel, data) {
				continue
			}
			// 非阻塞写入 out：若消费者处理过慢导致缓冲区满（default），直接断开订阅避免阻塞读循环。
			select {
			case out <- data:
			case <-ctx.Done():
				return
			case <-done:
				return
			default:
				return
			}
		}
	}()
	return out, stop, nil
}
