// 文件职责：在 WebSocket 向单个频道订阅者下发实时事件前，执行话题与观察者级可见性过滤及事件重建。
// 核心流程：提取事件中的目标 message_id -> 只读事务内复检频道成员身份与话题列状态 ->
// 若为旧表结构直接放行原帧；若含话题列则针对删除墓碑或消息体按当前观察者可见性守卫重查并重新编码为去观察者化载荷。
// 关键不变量：避免共享频道 Pub/Sub 将被拉黑作者、入群前历史或孤儿话题回复的事件泄露给无权查看的在线连接。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// chatThreadDeliveryStore 定义实时事件投递前按观察者视角评估消息可见性的仓储接口。
type chatThreadDeliveryStore interface {
	chatThreadDelivery(context.Context, int64, int64, int64, bool, StorageURLPolicy) (chatThreadDeliveryView, error)
}

// chatThreadDeliveryView 记录一次实时投递前置校验的结果：是否启用话题列、是否仍为频道成员、
// 事件是否对该观察者可见，以及按观察者重查后的消息快照。
type chatThreadDeliveryView struct {
	threaded, member, visible bool
	message                   *chatMessage
}

// chatThreadTombstoneSQL 用于校验被删除消息的墓碑记录（is_deleted=1）对当前观察者是否可见。
const chatThreadTombstoneSQL = `SELECT m.message_id FROM n_chat_messages m
 WHERE m.channel_id=:channel_id AND m.message_id=:message_id AND m.is_deleted=1`

// chatThreadDelivery 在只读事务中以当前订阅者视角校验频道事件可投递性：
// - 非频道成员返回 member=false；
// - 未迁移话题列时直接标记 visible=true 透传原事件；
// - 已存在话题列时，删除事件校验墓碑可见性，其余消息事件通过 readChatMessage 重查并过滤引用/拉黑/入群时间。
func (s OracleSessions) chatThreadDelivery(ctx context.Context, viewer, channel, id int64, deleted bool, storage StorageURLPolicy) (chatThreadDeliveryView, error) {
	var out chatThreadDeliveryView
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return out, errChatThreadUnavailable
	}
	defer tx.Rollback()
	userBind, channelBind := sql.Named("user_id", viewer), sql.Named("channel_id", channel)
	var active int
	err = tx.QueryRowContext(ctx, readChatChannelSQL, userBind, channelBind).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) {
		return out, nil
	}
	if err != nil || active != 1 {
		return out, errChatThreadUnavailable
	}
	out.member = true
	out.threaded, err = chatThreadColumn(ctx, tx)
	if err != nil {
		return out, err
	}
	// 数据库尚未启用 thread_root_id 时无需按观察者重建载荷，沿用兼容透传路径。
	if !out.threaded {
		out.visible = true
		return out, nil
	}
	if !usableChatReadID(id) {
		return out, nil
	}
	if deleted {
		view := threadViewer(ctx, viewer)
		query := chatThreadTombstoneSQL + view.guard("m")
		err = tx.QueryRowContext(ctx, query, view.binds(query, channelBind, sql.Named("message_id", id))...).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return out, nil
		}
		if err != nil {
			return out, errChatThreadUnavailable
		}
	} else {
		// manage 传 false，随后由外层 neutralChatMessage 统一剥离所有观察者特定字段。
		message, err := readChatMessage(ctx, tx, viewer, channel, id, false, true, storage)
		if err != nil {
			return out, err
		}
		out.message = &message
	}
	out.visible = true
	return out, nil
}

// chatThreadDeliveryBody 根据订阅者的可见性评估结果裁剪或重建最终下发给 WebSocket 客户端的事件 JSON；
// 若无权接收、不可见、帧结构异常或重建后超过 256 KiB，返回 nil 表示静默丢弃。
func chatThreadDeliveryBody(ctx context.Context, store chatThreadDeliveryStore, viewer, channel int64, frame socketEventFrame, body []byte, storage StorageURLPolicy) []byte {
	if store == nil {
		return nil
	}
	deleted := frame.Type == "chat_message_deleted"
	id := numericChatSocketID(frame.Data["message_id"])
	// 非删除事件若内嵌 message 对象，必须核验其 channel_id 与外层一致且 message_id 不冲突。
	if payload, supplied := frame.Data["message"]; supplied && !deleted {
		var message map[string]json.RawMessage
		if json.Unmarshal(payload, &message) != nil || numericChatSocketID(message["channel_id"]) != channel {
			return nil
		}
		nested := numericChatSocketID(message["message_id"])
		if nested == 0 || (id != 0 && id != nested) {
			return nil
		}
		id = nested
	}
	view, err := store.chatThreadDelivery(ctx, viewer, channel, id, deleted, storage)
	if err != nil || !view.member {
		return nil
	}
	if !view.threaded {
		if view.visible {
			return body
		}
		return nil
	}
	// 话题模式下按白名单字段重建 data，防止广播帧中携带未经观察者过滤的旧摘要或敏感引用。
	data := map[string]json.RawMessage{"channel_id": frame.Data["channel_id"]}
	if serverID := frame.Data["server_id"]; serverID != nil {
		data["server_id"] = serverID
	}
	switch frame.Type {
	case "chat_channel_updated":
		// 仅通知客户端刷新频道状态，不透传可能包含不可见话题摘要的排队内容。
		// Refresh the channel without replaying a queued summary.
	case "chat_message_deleted":
		if !view.visible {
			return nil
		}
		data["message_id"], _ = json.Marshal(id)
	case "chat_message", "chat_message_updated", "chat_reaction_updated":
		if !view.visible || view.message == nil {
			return nil
		}
		// 对按观察者重查出的消息副本剥离个人状态并标注 viewer_neutral=true，保持前端消费契约一致。
		message := neutralChatMessage(*view.message)
		data["message"], _ = json.Marshal(message)
		data["viewer_neutral"] = json.RawMessage("true")
	default:
		return nil
	}
	frame.Data = data
	payload, err := json.Marshal(frame)
	if err != nil || len(payload) > 262144 {
		return nil
	}
	return payload
}
