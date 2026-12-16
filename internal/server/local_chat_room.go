// local_chat_room.go 负责 LocalPresenceEvents 的群聊频道本地扇出订阅、跨节点远端中继与群聊事件发布。
// 核心流程：订阅时将客户端注册到本机 chatRooms[channel] 并并行启动远端 Redis 频道中继；发布时先同步投递本机订阅，再广播至远端。
// 关键不变量：远端中继按 server_id 丢弃本节点发出的回声事件以防重复推送；慢消费者队列满时立即取消订阅，防止阻塞发布锁。
package server

import (
	"context"
	"encoding/json"
	"sync"
	"time"
)

// SubscribeChatChannel 为指定群聊频道建立本地与远端汇聚的事件流，返回只读帧通道和幂等取消函数。
func (h *LocalPresenceEvents) SubscribeChatChannel(parent context.Context, channel int64) (<-chan []byte, func(), error) {
	if parent.Err() != nil || !usableChatReadID(channel) {
		return nil, nil, errNotificationEvent
	}
	ctx, cancel := context.WithCancel(parent)
	sub := &localPresenceSubscription{input: make(chan []byte, 16), cancel: cancel}
	// 加锁登记本机频道订阅并递增 running 计数，确保 Close() 能等待此订阅协程完全退出。
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		cancel()
		return nil, nil, errNotificationEvent
	}
	if h.chatRooms[channel] == nil {
		h.chatRooms[channel] = make(map[*localPresenceSubscription]struct{})
	}
	h.chatRooms[channel][sub] = struct{}{}
	h.running.Add(1)
	h.mu.Unlock()

	// 幂等清理闭包：取消上下文、移出频道订阅表，并在频道为空时清理外层 map 键防内存泄漏。
	var once sync.Once
	stop := func() {
		once.Do(func() {
			cancel()
			h.mu.Lock()
			room := h.chatRooms[channel]
			delete(room, sub)
			if len(room) == 0 {
				delete(h.chatRooms, channel)
			}
			h.mu.Unlock()
		})
	}
	out := make(chan []byte, 16)
	source, _ := h.source.(chatChannelSource)
	var initial <-chan []byte
	var stopInitial func()
	if source != nil {
		// Keep the normal Redis subscribe acknowledgement. The local room also
		// starts when Redis is unavailable, with independent remote retries.
		// 同步建立首条远端订阅以保留正常 Redis 订阅确认语义；即使远端暂不可用，仍降级启动本地房间并交由后台协程重连。
		var err error
		initial, stopInitial, err = source.SubscribeChatChannel(ctx, channel)
		if err != nil || initial == nil || stopInitial == nil {
			if stopInitial != nil {
				stopInitial()
			}
			initial, stopInitial = nil, nil
		}
	}
	// 启动汇聚协程：合并本机扇出事件（sub.input）与跨节点中继事件（remote），退出前等待远端中继完全收敛。
	go func() {
		defer h.running.Done()
		defer close(out)
		defer stop()
		remote := make(chan []byte, 16)
		if source != nil {
			done := make(chan struct{})
			go func() {
				defer close(done)
				h.relayChatRoom(ctx, source, channel, initial, stopInitial, remote)
			}()
			defer func() { cancel(); <-done }()
		}
		for {
			var body []byte
			select {
			case <-ctx.Done():
				return
			case body = <-sub.input:
			case body = <-remote:
			}
			// 下游消费阻塞（out 缓冲满）时主动断开，由 defer stop() 回收订阅资源。
			select {
			case out <- body:
			default:
				return
			}
		}
	}()
	return out, stop, nil
}

// relayChatRoom 持续消费远端群聊频道事件并在断线后每秒自动重连，过滤超大帧、非法帧及本实例回声。
func (h *LocalPresenceEvents) relayChatRoom(ctx context.Context, source chatChannelSource, channel int64, events <-chan []byte, stop func(), out chan<- []byte) {
	for {
		for events != nil {
			select {
			case <-ctx.Done():
				stop()
				return
			case body, open := <-events:
				if !open {
					events = nil
					continue
				}
				// 丢弃超过 256 KiB 的异常大帧，避免放大内存占用。
				if len(body) > 262144 {
					continue
				}
				// 仅转发归属当前频道的合法协议帧，并忽略本节点自身发布后经 Redis 折返的回声。
				frame, ok := parseChatSocketEvent(channel, body)
				if !ok || localChatEcho(frame, h.serverID) {
					continue
				}
				// 深拷贝字节切片后投递，避免底层读缓冲复用引发数据竞争。
				select {
				case out <- append([]byte(nil), body...):
				case <-ctx.Done():
					stop()
					return
				}
			}
		}
		if stop != nil {
			stop()
		}
		// 远端订阅断开或初始建立失败时等待 1 秒退避重试，直至上下文取消。
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
		var err error
		events, stop, err = source.SubscribeChatChannel(ctx, channel)
		if err != nil || events == nil || stop == nil {
			events = nil
		}
	}
}

// localChatEcho 判断群聊事件帧是否为本实例发布的消息/反应类事件，用于远端回声去重。
func localChatEcho(frame socketEventFrame, serverID string) bool {
	switch frame.Type {
	case "chat_message", "chat_message_updated", "chat_message_deleted", "chat_reaction_updated":
		var emitter string
		return json.Unmarshal(frame.Data["server_id"], &emitter) == nil && emitter == serverID
	default:
		return false
	}
}

// PublishChatMessage 将新群聊消息封装为 chat_message 房间事件并分发至本机与跨节点订阅者。
func (h *LocalPresenceEvents) PublishChatMessage(ctx context.Context, message chatMessage) error {
	return h.PublishChatRoomEvent(ctx, chatRoomEvent{channel: message.ChannelID, kind: "chat_message", messageID: message.ID, message: &message})
}

// PublishChatRoomEvent 编码群聊房间事件，先向本机同频道订阅者非阻塞扇出，再透传给远端 publisher 广播至其他实例。
func (h *LocalPresenceEvents) PublishChatRoomEvent(ctx context.Context, event chatRoomEvent) error {
	if ctx.Err() != nil {
		return errNotificationEvent
	}
	payload, err := encodeChatRoomEvent(event, h.serverID, h.clock().UnixMilli())
	if err != nil {
		return err
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return errNotificationEvent
	}
	// 非阻塞投递给本机同频道连接；若单个订阅缓冲已满则直接取消该慢消费者，避免拖慢整个房间广播。
	for sub := range h.chatRooms[event.channel] {
		select {
		case sub.input <- payload:
		default:
			sub.cancel()
		}
	}
	h.mu.Unlock()
	if h.publisher == nil {
		return nil
	}
	return h.publisher.publishChatRoomPayload(ctx, event.channel, payload)
}
