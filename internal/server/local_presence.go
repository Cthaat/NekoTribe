// local_presence.go 实现节点内实时事件分发中心 LocalPresenceEvents，统一承接用户级 WebSocket 订阅、远端事件源重连以及私信/输入态/WebRTC/在线状态广播。
// 核心流程：本地连接通过 Subscribe 注册并并行维护远端拉取协程；本机发布事件时优先本地低延迟投递并写入短时回声指纹表，再发布至 Redis 同步到其他实例。
// 关键不变量：单机用户订阅上限为 1024；本地扇出遇慢消费者立即取消并移除；回声表按订阅限容 128 条（TTL 1 分钟），防止经 Redis 折返产生重复帧。
package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"sync"
	"time"
)

// localPresenceSubscription 表示单个本地实时连接订阅，维护事件输入缓冲、取消函数、归属用户及本机发包回声去重表。
type localPresenceSubscription struct {
	input  chan []byte
	cancel context.CancelFunc
	user   int64
	echoes map[[32]byte]time.Time
}

// One instance is shared by the HTTP presence publisher and all local sockets.
// Remote adapters remain owned by the application and are not closed here.
// LocalPresenceEvents 聚合本机所有用户连接与群聊房间订阅，并桥接远端事件源与发布器；关闭时仅回收本地协程而不关闭外部传入的远端适配器。
type LocalPresenceEvents struct {
	callHistory   *durableWebRTCStore
	source        NotificationEventSource
	publisher     *UserEventPublisher
	serverID      string
	clock         func() time.Time
	mu            sync.Mutex
	closed        bool
	next          uint64
	subscriptions map[uint64]*localPresenceSubscription
	chatRooms     map[int64]map[*localPresenceSubscription]struct{}
	running       sync.WaitGroup
}

// NewLocalPresenceEvents 构造本地实时事件中心；存在 publisher 时复用其 serverID 与时钟以保证回声识别一致，否则生成带 go_ 前缀的随机实例 ID。
func NewLocalPresenceEvents(source NotificationEventSource, publisher *UserEventPublisher) (*LocalPresenceEvents, error) {
	id := ""
	clock := time.Now
	if publisher != nil {
		if publisher.serverID == "" || publisher.clock == nil {
			return nil, errNotificationEvent
		}
		id = publisher.serverID
		clock = publisher.clock
	} else {
		value, err := randomUUID()
		if err != nil {
			return nil, errNotificationEvent
		}
		id = "go_" + value
	}
	return &LocalPresenceEvents{source: source, publisher: publisher, serverID: id, clock: clock, subscriptions: map[uint64]*localPresenceSubscription{}, chatRooms: make(map[int64]map[*localPresenceSubscription]struct{})}, nil
}

// Subscribe 为指定用户建立实时事件流，立即推送初始远端状态通知，并在后台汇聚本机事件与远端事件源。
func (h *LocalPresenceEvents) Subscribe(parent context.Context, user int64) (<-chan []byte, func(), error) {
	// 校验上下文与 JS 安全整数上限内的合法用户 ID。
	if parent.Err() != nil || user <= 0 || user > 9007199254740991 {
		return nil, nil, errNotificationEvent
	}
	ctx, cancel := context.WithCancel(parent)
	sub := &localPresenceSubscription{input: make(chan []byte, 16), cancel: cancel, user: user}
	out := make(chan []byte, 16)
	h.mu.Lock()
	// 已关闭或单机活跃订阅数达到 1024 上限时拒绝接入，保护内存与广播延迟。
	if h.closed || len(h.subscriptions) >= 1024 {
		h.mu.Unlock()
		cancel()
		return nil, nil, errNotificationEvent
	}
	h.next++
	id := h.next
	h.subscriptions[id] = sub
	h.running.Add(1)
	h.mu.Unlock()
	var once sync.Once
	stop := func() { once.Do(func() { cancel(); h.mu.Lock(); delete(h.subscriptions, id); h.mu.Unlock() }) }
	// 预写入首条实时链路状态帧，让客户端即时知晓远端事件源是正在连接还是不可用。
	state := "connecting"
	if h.source == nil {
		state = "unavailable"
	}
	out <- h.status(user, state)
	// 主汇聚协程：并行启动远端拉取协程，将 sub.input 与 remote 合并写入 out；下游满载时主动断开以触发清理。
	go func() {
		defer h.running.Done()
		defer close(out)
		defer stop()
		remote := make(chan []byte, 16)
		done := make(chan struct{})
		go func() { defer close(done); h.remote(ctx, sub, remote) }()
		defer func() { cancel(); <-done }()
		for {
			var body []byte
			select {
			case <-ctx.Done():
				return
			case body = <-sub.input:
			case body = <-remote:
			}
			select {
			case out <- body:
			default:
				return
			}
		}
	}()
	return out, stop, nil
}

// status 编码标准 realtime_status 系统通知帧，向客户端通报本地在线能力和远端事件链路状态。
func (h *LocalPresenceEvents) status(user int64, state string) []byte {
	body, _ := json.Marshal(map[string]interface{}{"type": "system_notification", "data": map[string]interface{}{"code": "realtime_status", "user_id": user, "server_id": h.serverID, "local_presence": true, "remote_events": state}, "timestamp": h.clock().UnixMilli()})
	return body
}

// remote 为单个用户订阅维护远端事件源的长连接与自动重连循环，负责链路状态播报、协议校验及本机回声抑制。
func (h *LocalPresenceEvents) remote(ctx context.Context, sub *localPresenceSubscription, out chan<- []byte) {
	if h.source == nil {
		return
	}
	last := "connecting"
	user := sub.user
	emit := func(body []byte) bool {
		select {
		case out <- append([]byte(nil), body...):
			return true
		case <-ctx.Done():
			return false
		}
	}
	// 仅在远端链路状态真正变化时下发状态帧，避免重连循环中刷屏。
	status := func(state string) bool {
		if state == last {
			return true
		}
		last = state
		return emit(h.status(user, state))
	}
	wait := func() bool {
		timer := time.NewTimer(time.Second)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return false
		case <-timer.C:
			return true
		}
	}
	for ctx.Err() == nil {
		events, stop, err := h.source.Subscribe(ctx, user)
		if err != nil || events == nil || stop == nil {
			if stop != nil {
				stop()
			}
			if !status("unavailable") || !wait() {
				return
			}
			continue
		}
		if !status("connected") {
			stop()
			return
		}
		open := true
		for open {
			select {
			case <-ctx.Done():
				stop()
				return
			case body, ok := <-events:
				if !ok {
					open = false
					continue
				}
				// 忽略超过 256 KiB 或 JSON 结构损坏的远端消息。
				if len(body) > 262144 {
					continue
				}
				var frame struct {
					Type string
					Data struct {
						ServerID string `json:"server_id"`
					}
				}
				if json.Unmarshal(body, &frame) != nil {
					continue
				}
				// 在线状态走全局 ws:presence 频道，本实例发出的广播直接按 server_id 丢弃回声；其余事件按用户频道校验归属。
				channel := fmt.Sprintf("ws:user:%d", user)
				if frame.Type == "presence_update" {
					channel = "ws:presence"
					if frame.Data.ServerID == h.serverID {
						continue
					}
				}
				if !socketEventMatchesChannel(channel, fmt.Sprintf("ws:user:%d", user), body) {
					continue
				}
				// 对本机已优先投递过的未读提示、私信、已读、输入态和 WebRTC 事件，依据载荷 SHA-256 命中回声窗口时跳过，避免客户端收到双份事件。
				if (frame.Type == unreadHint || isDirectRealtimeEvent(frame.Type) || frame.Type == directReadUpdatedEvent || isTypingEvent(frame.Type) || isWebRTCBrokerEvent(frame.Type)) &&
					frame.Data.ServerID == h.serverID {
					h.mu.Lock()
					until := sub.echoes[sha256.Sum256(body)]
					h.mu.Unlock()
					if time.Now().Before(until) {
						continue
					}
				}
				if !emit(body) {
					stop()
					return
				}
			}
		}
		stop()
		if !status("unavailable") || !wait() {
			return
		}
	}
}

// directEventPublisher 定义私信新消息的实时推送接口。
type directEventPublisher interface {
	PublishDirect(context.Context, int64, int64, DirectMessage) error
}

// webRTCCallState 返回 WebRTC 通话状态存储：优先使用注入的持久化通话仓储，否则回退为基于 Redis 客户端的存储。
func (h *LocalPresenceEvents) webRTCCallState() webRTCStateStore {
	if h.callHistory != nil {
		return *h.callHistory
	}
	if h.publisher != nil {
		if client, ok := h.publisher.client.(webRTCRedisClient); ok {
			return webRTCRedisStore{client: client}
		}
	}
	return nil
}

// publishWebRTCCall 校验所有接收者均属于当前通话参与方后，下发 WebRTC 信令实时事件。
func (h *LocalPresenceEvents) publishWebRTCCall(ctx context.Context, kind string, event webRTCEvent, recipients ...int64) error {
	for _, id := range recipients {
		if event.call.peerOf(id) == 0 {
			return errNotificationEvent
		}
	}
	return h.publishUserRealtime(ctx, kind, event.payload(h.serverID), recipients...)
}

// PublishDirect 向私信发送方与接收方同步推送新私信事件。
func (h *LocalPresenceEvents) PublishDirect(ctx context.Context, sender, recipient int64, message DirectMessage) error {
	return h.publishDirectEvent(ctx, sender, recipient, "direct_message", map[string]any{
		"conversation_id": message.ConversationID, "direct_message": message, "server_id": h.serverID,
	})
}

// PublishDirectDeleted 向私信双方推送消息删除事件。
func (h *LocalPresenceEvents) PublishDirectDeleted(ctx context.Context, sender, recipient, conversation, message int64) error {
	return h.publishDirectEvent(ctx, sender, recipient, "direct_message_deleted", map[string]any{
		"conversation_id": conversation, "message_id": message, "server_id": h.serverID,
	})
}

// PublishDirectUpdated 向私信双方推送消息编辑更新事件。
func (h *LocalPresenceEvents) PublishDirectUpdated(ctx context.Context, sender, recipient, conversation, message int64) error {
	return h.publishDirectEvent(ctx, sender, recipient, "direct_message_updated", map[string]any{
		"conversation_id": conversation, "message_id": message, "server_id": h.serverID,
	})
}

// PublishDirectRead 向私信双方推送最新已读消息位点更新事件。
func (h *LocalPresenceEvents) PublishDirectRead(ctx context.Context, reader, peer, conversation, message int64) error {
	return h.publishDirectEvent(ctx, reader, peer, directReadUpdatedEvent, map[string]any{
		"conversation_id": conversation, "reader_id": reader, "last_read_message_id": message, "server_id": h.serverID,
	})
}

// PublishTyping 分发正在输入状态：群聊频道通过群聊发布器广播，私聊会话校验对端合法后仅定向推送给对端用户。
func (h *LocalPresenceEvents) PublishTyping(ctx context.Context, signal typingSignal) error {
	if !isTypingEvent(signal.kind) {
		return errNotificationEvent
	}
	data := map[string]any{"user_id": signal.actor, "server_id": h.serverID}
	if signal.channel != 0 {
		// 群聊输入态与私聊参数互斥，必须通过远端群聊发布器转发。
		if signal.conversation != 0 || signal.peer != 0 || h.publisher == nil {
			return errNotificationEvent
		}
		data["channel_id"] = signal.channel
		return h.publisher.publishChatRoomData(ctx, signal.channel, signal.kind, data)
	}
	// 私聊输入态仅发送给合法的非自身对端用户。
	if signal.peer == signal.actor || signal.peer < 1 || signal.peer > maxSocketID {
		return errNotificationEvent
	}
	data["conversation_id"] = signal.conversation
	return h.publishUserRealtime(ctx, signal.kind, data, signal.peer)
}

// publishDirectEvent 校验私信双方 ID 合法且互异后，向发送者与接收者同时发布用户级实时事件。
func (h *LocalPresenceEvents) publishDirectEvent(ctx context.Context, sender, recipient int64, kind string, data map[string]any) error {
	if sender == recipient || sender < 1 || recipient < 1 || sender > maxSocketID || recipient > maxSocketID {
		return errNotificationEvent
	}
	return h.publishUserRealtime(ctx, kind, data, sender, recipient)
}

// publishUserRealtime 向指定用户集合发布实时事件：先投递本机订阅并登记 1 分钟回声指纹，再在 1.5 秒超时内发布到各用户的 Redis 频道。
func (h *LocalPresenceEvents) publishUserRealtime(ctx context.Context, kind string, data map[string]any, recipients ...int64) error {
	if ctx.Err() != nil {
		return errNotificationEvent
	}
	payload, err := json.Marshal(map[string]any{
		"type": kind, "timestamp": h.clock().UnixMilli(), "data": data,
	})
	// 序列化后校验单帧体积上限与用户频道协议格式，防止污染下游连接。
	if err != nil || len(payload) > 262144 || !socketEventMatchesChannel("ws:user", "ws:user", payload) {
		return errNotificationEvent
	}
	key, now := sha256.Sum256(payload), time.Now()
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return errNotificationEvent
	}
	for id, sub := range h.subscriptions {
		if !slices.Contains(recipients, sub.user) {
			continue
		}
		select {
		case sub.input <- append([]byte(nil), payload...):
			// 记录本次本机直投载荷的 SHA-256 指纹，容量达到 128 时淘汰最早过期的条目。
			if sub.echoes == nil {
				sub.echoes = make(map[[32]byte]time.Time)
			}
			if len(sub.echoes) >= 128 {
				var oldest [32]byte
				var expiry time.Time
				for candidate, until := range sub.echoes {
					if expiry.IsZero() || until.Before(expiry) {
						oldest, expiry = candidate, until
					}
				}
				delete(sub.echoes, oldest)
			}
			sub.echoes[key] = now.Add(time.Minute)
		default:
			// 慢消费者输入队列已满，直接取消并摘除订阅。
			sub.cancel()
			delete(h.subscriptions, id)
		}
	}
	h.mu.Unlock()
	if h.publisher == nil || h.publisher.client == nil {
		return errNotificationEvent
	}
	// 向每个目标用户的 Redis 频道广播以同步至其他服务实例，单个失败记录错误但不中断其余接收者发送。
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	var publishErr error
	for _, recipient := range recipients {
		if h.publisher.client.Publish(ctx, fmt.Sprintf("ws:user:%d", recipient), payload).Err() != nil {
			publishErr = errNotificationEvent
		}
	}
	return publishErr
}

// PublishPresence 将用户在线状态变更先广播给本机全部在线订阅，再委托远端发布器跨节点扩散。
func (h *LocalPresenceEvents) PublishPresence(ctx context.Context, presence userPresence) error {
	if ctx.Err() != nil {
		return errNotificationEvent
	}
	payload, err := buildPresenceEvent(presence, h.serverID, h.clock().UnixMilli())
	if err != nil {
		return err
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return errNotificationEvent
	}
	for id, sub := range h.subscriptions {
		select {
		case sub.input <- append([]byte(nil), payload...):
		default:
			sub.cancel()
			delete(h.subscriptions, id)
		}
	}
	h.mu.Unlock()
	if h.publisher == nil {
		return errNotificationEvent
	}
	return h.publisher.PublishPresence(ctx, presence)
}

// Close 幂等关闭本地实时事件中心：标记关闭状态、取消所有用户及群聊订阅，并阻塞等待内部协程全部退出。
func (h *LocalPresenceEvents) Close() error {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil
	}
	h.closed = true
	for _, sub := range h.subscriptions {
		sub.cancel()
	}
	for _, room := range h.chatRooms {
		for sub := range room {
			sub.cancel()
		}
	}
	h.mu.Unlock()
	h.running.Wait()
	return nil
}
