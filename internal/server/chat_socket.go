// 文件职责：提供聊天 WebSocket 实时订阅的权限校验、ID 与事件帧验证以及单频道房间订阅协程。
// 核心流程：校验私聊消息与群频道可读权限 -> 严格解析 JS 安全整数范围内的数值/字符串 ID 与事件帧 ->
// 在 runChatSocketRoom 中维护单频道订阅、重连退避与非阻塞投递背压溢出通知。
// 上下游交互：导出的 chatChannelReadTablesSQL/chatChannelReadGateSQL/chatChannelReadScopeSQL 被频道状态、
// 话题与全局搜索统一复用；与 chat_realtime_signals.go、chat_thread_delivery.go 协同保障实时推送安全。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// maxSocketID 为 JavaScript Number.MAX_SAFE_INTEGER（2^53-1），避免前端 JSON 解析大整型丢精度。
const maxSocketID = 9007199254740991

// maxSocketChatChannels 限制单个 WebSocket 连接同时订阅的群组频道上限，防止单连接耗尽订阅资源。
const maxSocketChatChannels = 64

// chatChannelAccess 定义判断用户能否读取/订阅指定群组聊天频道的接口。
type chatChannelAccess interface {
	CanReadChatChannel(context.Context, int64, int64) (bool, error)
}

// directMessageAccess 定义判断用户是否有权接收某条私聊消息实时推送的接口。
type directMessageAccess interface {
	CanDeliverDirectMessage(context.Context, int64, int64, int64, bool) (bool, error)
}

// directMessageAccessSQL 在启动时从共享契约加载私聊实时投递权限 SQL，契约异常则立即 panic。
var directMessageAccessSQL = func() string {
	var contract struct{ MessageAccessSQL string }
	if json.Unmarshal(contracts.DirectRealtimeAccess, &contract) != nil || contract.MessageAccessSQL == "" {
		panic("invalid direct realtime access contract")
	}
	return contract.MessageAccessSQL
}()

// CanDeliverDirectMessage 依据契约 SQL 核验用户对指定私聊会话与消息（含已删除墓碑态）的实时接收权限。
func (s OracleSessions) CanDeliverDirectMessage(ctx context.Context, user, conversation, message int64, deleted bool) (bool, error) {
	var allowed int
	deletedFlag := 0
	if deleted {
		deletedFlag = 1
	}
	err := s.DB.QueryRowContext(ctx, directMessageAccessSQL, sql.Named("conversation_id", conversation),
		sql.Named("message_id", message), sql.Named("user_id", user), sql.Named("is_deleted", deletedFlag)).Scan(&allowed)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errSessionStore
	}
	return allowed == 1, nil
}

// chatChannelSource 抽象底层频道消息总线（如 Redis Pub/Sub）的订阅能力，返回事件通道与取消回调。
type chatChannelSource interface {
	SubscribeChatChannel(context.Context, int64) (<-chan []byte, func(), error)
}

// readChatChannelSQL 与其组成片段定义全系统统一的群组频道可读门禁：
// 要求频道未删、群组活跃未删、成员状态为 active/muted、账号处于活跃态，且私密频道仅对管理员角色开放。
// Keep the membership and private-channel rules aligned with v2RequireChatChannelAccess.
const readChatChannelSQL = "SELECT 1 " + chatChannelReadScopeSQL
const chatChannelReadTablesSQL = `FROM n_chat_channels c
JOIN n_groups g ON g.group_id = c.group_id
JOIN n_group_members gm ON gm.group_id = c.group_id AND gm.user_id = :user_id
JOIN n_users u ON u.user_id = gm.user_id AND u.is_active = 1 AND u.status = 'active'`
const chatChannelReadGateSQL = `c.is_deleted = 0
AND g.is_active = 1 AND g.is_deleted = 0 AND gm.status IN ('active', 'muted')
AND (c.is_private = 0 OR gm.role IN ('owner', 'admin', 'moderator'))`

const chatChannelReadScopeSQL = chatChannelReadTablesSQL + "\nWHERE c.channel_id = :channel_id AND " + chatChannelReadGateSQL

// CanReadChatChannel 检查指定用户当前是否具备读取并订阅目标聊天频道的资格。
func (s OracleSessions) CanReadChatChannel(ctx context.Context, userID, channelID int64) (bool, error) {
	var allowed int
	err := s.DB.QueryRowContext(ctx, readChatChannelSQL, sql.Named("user_id", userID), sql.Named("channel_id", channelID)).Scan(&allowed)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errSessionStore
	}
	return allowed == 1, nil
}

// chatSocketID 兼容解析 JSON 数值或十进制字符串形式的合法正整数 ID（1..maxSocketID），非法返回 0。
func chatSocketID(raw json.RawMessage) int64 {
	id := numericChatSocketID(raw)
	if id == 0 {
		var text string
		if json.Unmarshal(raw, &text) != nil {
			return 0
		}
		id, _ = strconv.ParseInt(text, 10, 64)
	}
	if id < 1 || id > maxSocketID {
		return 0
	}
	return id
}

// numericChatSocketID 严格解析 JSON 纯数值类型的正整数 ID，拒绝字符串、小数、非正数及超过 JS 安全整数的值。
func numericChatSocketID(raw json.RawMessage) int64 {
	var id float64
	if json.Unmarshal(raw, &id) != nil || id < 1 || id > maxSocketID || id != float64(int64(id)) {
		return 0
	}
	return int64(id)
}

// directSocketMessageIDs 从私聊实时事件的 data 载荷提取 (conversation_id, message_id) 对。
// 更新/删除事件要求顶层仅含白名单字段；新建事件要求嵌套 direct_message.conversation_id 与外层一致。
func directSocketMessageIDs(kind string, data map[string]json.RawMessage) (int64, int64) {
	id := numericChatSocketID(data["conversation_id"])
	if kind == "direct_message_deleted" || kind == "direct_message_updated" {
		for key := range data {
			if key != "conversation_id" && key != "message_id" && key != "server_id" {
				return 0, 0
			}
		}
		if value, present := data["server_id"]; present {
			var server string
			if json.Unmarshal(value, &server) != nil || server == "" {
				return 0, 0
			}
		}
		return id, numericChatSocketID(data["message_id"])
	}
	if kind != "direct_message" {
		return 0, 0
	}
	var message map[string]json.RawMessage
	if id == 0 || json.Unmarshal(data["direct_message"], &message) != nil || numericChatSocketID(message["conversation_id"]) != id {
		return 0, 0
	}
	return id, numericChatSocketID(message["message_id"])
}

// isDirectRealtimeEvent 判断事件类型是否属于私聊消息新建/更新/删除实时事件。
func isDirectRealtimeEvent(kind string) bool {
	return kind == "direct_message" || kind == "direct_message_deleted" || kind == "direct_message_updated"
}

// validDirectSocketEvent 校验私聊实时事件是否包含合法的会话 ID 与消息 ID。
func validDirectSocketEvent(kind string, data map[string]json.RawMessage) bool {
	conversation, message := directSocketMessageIDs(kind, data)
	return conversation != 0 && message != 0
}

// chatSocketRoom 生成群组频道对应的标准化 WebSocket 房间名（chat:channel:{id}）。
func chatSocketRoom(id int64) string {
	return fmt.Sprintf("chat:channel:%d", id)
}

// validChatSocketEvent 判断给定字节流是否为目标频道的合法 WebSocket 房间事件帧。
func validChatSocketEvent(id int64, body []byte) bool {
	_, ok := parseChatSocketEvent(id, body)
	return ok
}

// parseChatSocketEvent 解析并校验群组频道房间事件帧：
// 验证时间戳合法、room（若存在）及 data.channel_id 与目标频道一致，且仅放行白名单事件类型
// （typing 事件额外要求通过严格字段集校验）。
func parseChatSocketEvent(id int64, body []byte) (socketEventFrame, bool) {
	var frame socketEventFrame
	if json.Unmarshal(body, &frame) != nil || frame.Data == nil || !validSocketTimestamp(frame.Timestamp) ||
		(frame.Room != nil && *frame.Room != chatSocketRoom(id)) || numericChatSocketID(frame.Data["channel_id"]) != id {
		return frame, false
	}
	switch frame.Type {
	case "chat_message", "chat_message_updated", "chat_message_deleted", "chat_reaction_updated", "chat_channel_updated", "room_message":
		return frame, true
	case "typing_start", "typing_stop":
		return frame, validSocketSignalFrame(body, "channel_id", "user_id")
	}
	return frame, false
}

// chatSocketRoomSubscription 跟踪单个已订阅频道及其用于退订的 cancel 函数。
type chatSocketRoomSubscription struct {
	id     int64
	cancel context.CancelFunc
}

// chatSocketDelivery 表示从频道订阅协程发往 WebSocket 主写循环的一条待投递消息（body 为 nil 表示订阅就绪确认）。
type chatSocketDelivery struct {
	room  *chatSocketRoomSubscription
	body  []byte
	frame socketEventFrame
}

// runChatSocketRoom 维护单个频道在连接生命周期内的持续订阅循环：
// 订阅成功后先发送 nil body 的就绪确认帧；过滤超过 256 KiB 或格式非法的帧；
// 若下游投递通道满则不阻塞而是立刻调用 overflow 触发慢连接保护；底层订阅断开后每 1 秒重试直至 ctx 取消。
func runChatSocketRoom(ctx context.Context, room *chatSocketRoomSubscription, source chatChannelSource, out chan<- chatSocketDelivery, overflow context.CancelFunc) {
	// 非阻塞写入下游队列：队列满说明连接消费过慢，立即触发 overflow 断开或降级而非阻塞 Pub/Sub 读取。
	send := func(body []byte, frame socketEventFrame) bool {
		select {
		case out <- chatSocketDelivery{room, body, frame}:
			return true
		case <-ctx.Done():
			return false
		default:
			if ctx.Err() == nil {
				overflow()
			}
			return false
		}
	}
	for ctx.Err() == nil {
		events, stop, err := source.SubscribeChatChannel(ctx, room.id)
		if err == nil && events != nil && stop != nil {
			if !send(nil, socketEventFrame{}) { // Acknowledged subscription, before the first event.
				stop()
				return
			}
			for events != nil {
				select {
				case <-ctx.Done():
					stop()
					return
				case body, ok := <-events:
					if !ok {
						events = nil
						continue
					}
					// 丢弃超过 256 KiB 载荷或无法通过频道白名单帧校验的异常消息。
					if len(body) > 262144 {
						continue
					}
					frame, valid := parseChatSocketEvent(room.id, body)
					if !valid {
						continue
					}
					if !send(body, frame) {
						stop()
						return
					}
				}
			}
		}
		if stop != nil {
			stop()
		}
		// 订阅失败或底层通道关闭后等待 1 秒再重连，避免 Redis 抖动期热循环空转。
		timer := time.NewTimer(time.Second)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
