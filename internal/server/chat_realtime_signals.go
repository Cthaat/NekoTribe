// 文件职责：处理聊天实时轻信号（输入状态 typing_start/typing_stop 与私聊已读回执 direct_read_updated）的帧校验、入站解析与投递鉴权。
// 核心流程：入站端解析严格 JSON 信号并查询私聊对端权限 -> 出站投递前校验帧字段集合、防重放/防过期的 TTL 窗口
// 以及数据库侧会话参与者和双向拉黑状态。
// 上下游交互：依赖 chatRealtimeDetails 契约 SQL 与 chat_socket.go 的 ID 解析工具，服务于 WebSocket 用户事件流与频道事件流。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

// directReadUpdatedEvent 标识私聊对方已读游标更新的实时事件类型。
const directReadUpdatedEvent = "direct_read_updated"

// socketEventFrame 表示 WebSocket / Redis Pub/Sub 通道上传输的通用实时事件信封结构。
type socketEventFrame struct {
	Type      string                     `json:"type"`
	Room      *string                    `json:"room"`
	Data      map[string]json.RawMessage `json:"data"`
	Timestamp *float64                   `json:"timestamp"`
}

// directSignalAccess 定义私聊输入态路由与已读回执投递的实时数据库权限校验接口。
type directSignalAccess interface {
	DirectTypingPeer(context.Context, int64, int64) (int64, error)
	CanDeliverDirectRead(context.Context, int64, int64, int64, int64) (bool, error)
}

// typingPublisher 定义将输入态信号广播至对端用户或频道房间的发布接口。
type typingPublisher interface {
	PublishTyping(context.Context, typingSignal) error
}

// typingSignal 描述一次输入态（typing_start/typing_stop）的发布上下文，路由到私聊对端或群频道。
type typingSignal struct {
	kind                      string
	actor, conversation, peer int64
	channel                   int64
}

// DirectTypingPeer 查询私聊会话中 actor 对应的合法对端用户 ID（排除非参与、停用账号与双向拉黑）。
// 无权限或会话不存在时返回 (0, nil)；查询异常或结果非法（越界/指向自己）时返回 errSessionStore。
func (s OracleSessions) DirectTypingPeer(ctx context.Context, actor, conversation int64) (int64, error) {
	var peer int64
	err := s.DB.QueryRowContext(ctx, chatRealtimeDetails.SQL["direct_typing_peer"],
		sql.Named("user_id", actor), sql.Named("conversation_id", conversation)).Scan(&peer)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil || peer < 1 || peer > maxSocketID || peer == actor {
		return 0, errSessionStore
	}
	return peer, nil
}

// CanDeliverDirectRead 校验是否允许将 reader 在指定私聊会话中的已读回执投递给 viewer。
func (s OracleSessions) CanDeliverDirectRead(ctx context.Context, viewer, conversation, reader, message int64) (bool, error) {
	var allowed int
	err := s.DB.QueryRowContext(ctx, chatRealtimeDetails.SQL["direct_read_delivery"],
		sql.Named("reader_id", reader), sql.Named("last_read_message_id", message),
		sql.Named("conversation_id", conversation), sql.Named("user_id", viewer)).Scan(&allowed)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errSessionStore
	}
	return allowed == 1, nil
}

// isTypingEvent 判断事件类型是否为输入中开始/停止信号。
func isTypingEvent(kind string) bool {
	return kind == "typing_start" || kind == "typing_stop"
}

// socketSignalFields 严格校验信号 data 对象的键集合：仅允许指定的必填数值 ID 字段外加可选非空 server_id，
// 拒绝任何额外未知字段，防止通过轻量信号夹带未审核载荷。
func socketSignalFields(data map[string]json.RawMessage, fields ...string) bool {
	size := len(fields)
	if raw, present := data["server_id"]; present {
		var server string
		if json.Unmarshal(raw, &server) != nil || server == "" {
			return false
		}
		size++
	}
	if len(data) != size {
		return false
	}
	for _, field := range fields {
		if numericChatSocketID(data[field]) == 0 {
			return false
		}
	}
	return true
}

// validSocketSignalFrame 校验顶层仅含 type/timestamp/data 且 data 仅含指定数值 ID 字段的完整信号帧。
func validSocketSignalFrame(body []byte, fields ...string) bool {
	return socketSignalFields(strictSocketSignalData(body, "type", "timestamp", "data"), fields...)
}

// validUserSocketSignal 校验用户级 WebSocket 通道上的私聊已读回执与私聊输入态事件格式。
func validUserSocketSignal(kind string, body []byte) bool {
	if kind == directReadUpdatedEvent {
		return validSocketSignalFrame(body, "conversation_id", "reader_id", "last_read_message_id")
	}
	if isTypingEvent(kind) {
		return validSocketSignalFrame(body, "conversation_id", "user_id")
	}
	return false
}

// strictSocketSignalData 严格解包信号 JSON 信封并提取 data 字段。
// 通过 hasTooManyJSONMembers 检测顶层及 data 内部重复键，防范 JSON 重复 key 覆盖导致的校验绕过。
func strictSocketSignalData(body []byte, fields ...string) map[string]json.RawMessage {
	var envelope map[string]json.RawMessage
	if json.Unmarshal(body, &envelope) != nil || len(envelope) != len(fields) || hasTooManyJSONMembers(body, len(fields)) {
		return nil
	}
	for _, field := range fields {
		if len(envelope[field]) == 0 {
			return nil
		}
	}
	var data map[string]json.RawMessage
	if raw := envelope["data"]; json.Unmarshal(raw, &data) != nil || hasTooManyJSONMembers(raw, len(data)) {
		return nil
	}
	return data
}

// parseTypingIngress 解析客户端经 WebSocket 上行的 typing 事件，要求 data 中仅二选一提供 conversation_id 或 channel_id。
func parseTypingIngress(body []byte) (conversation, channel int64) {
	data := strictSocketSignalData(body, "type", "data")
	if len(data) != 1 {
		return 0, 0
	}
	return numericChatSocketID(data["conversation_id"]), numericChatSocketID(data["channel_id"])
}

// freshTypingSignal 校验输入态信号时间戳是否在允许的双向 TTL 偏移窗口（±TypingTTLMS）内，
// 丢弃队列积压过期或未来时钟漂移过大的陈旧输入状态。
func freshTypingSignal(timestamp *float64, now time.Time) bool {
	if !validSocketTimestamp(timestamp) {
		return false
	}
	age := now.UnixMilli() - int64(*timestamp)
	return age < chatRealtimeDetails.TypingTTLMS && age >= -chatRealtimeDetails.TypingTTLMS
}

// canDeliverUserSignal 在向目标用户连接下发用户级信号前执行 5 秒超时的实时权限与时效核验：
// 已读回执查库校验读取者与消息归属；输入态信号禁止回环给自己，并验证时间戳新鲜且发送者确为当前有效私聊对端。
func canDeliverUserSignal(ctx context.Context, access directSignalAccess, viewer int64, frame socketEventFrame) bool {
	conversation := numericChatSocketID(frame.Data["conversation_id"])
	checkCtx, finish := context.WithTimeout(ctx, 5*time.Second)
	defer finish()
	if frame.Type == directReadUpdatedEvent {
		reader := numericChatSocketID(frame.Data["reader_id"])
		message := numericChatSocketID(frame.Data["last_read_message_id"])
		ok, err := access.CanDeliverDirectRead(checkCtx, viewer, conversation, reader, message)
		return err == nil && ok
	}
	actor := numericChatSocketID(frame.Data["user_id"])
	// 屏蔽回环给本人的输入提示，并拒绝超出 TTL 窗口的过期事件。
	if actor == viewer || !freshTypingSignal(frame.Timestamp, time.Now()) {
		return false
	}
	peer, err := access.DirectTypingPeer(checkCtx, viewer, conversation)
	return err == nil && peer == actor
}
