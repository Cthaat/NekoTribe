package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

type chatThreadDeliveryStore interface {
	chatThreadDelivery(context.Context, int64, int64, int64, bool) (chatThreadDeliveryView, error)
}

type chatThreadDeliveryView struct {
	threaded, visible bool
	root, quote       int64
}

var chatThreadDeliverySQL = `SELECT NVL(m.thread_root_id,0),NVL(q.message_id,0) ` + chatChannelReadTablesSQL + `
JOIN n_chat_messages m ON m.channel_id=c.channel_id AND m.group_id=c.group_id
LEFT JOIN n_chat_messages q ON q.message_id=m.reply_to_message_id AND q.channel_id=m.channel_id
 AND q.group_id=m.group_id AND q.is_deleted=0` + chatThreadRootGuard("q") + `
WHERE c.channel_id=:channel_id AND ` + chatChannelReadGateSQL +
	` AND m.message_id=:message_id AND m.is_deleted=:deleted` + chatThreadRootGuard("m")

func (s OracleSessions) chatThreadDelivery(ctx context.Context, viewer, channel, id int64, deleted bool) (chatThreadDeliveryView, error) {
	var view chatThreadDeliveryView
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return view, errChatThreadUnavailable
	}
	defer tx.Rollback()
	view.threaded, err = chatThreadColumn(ctx, tx)
	if err != nil {
		return view, err
	}
	if !view.threaded {
		view.visible = true
		return view, nil
	}
	if !usableChatReadID(id) {
		return view, nil
	}
	err = tx.QueryRowContext(ctx, chatThreadDeliverySQL, sql.Named("user_id", viewer), sql.Named("channel_id", channel),
		sql.Named("message_id", id), sql.Named("deleted", chatPrivateFlag(deleted))).Scan(&view.root, &view.quote)
	if errors.Is(err, sql.ErrNoRows) {
		return view, nil
	}
	if err != nil {
		return view, errChatThreadUnavailable
	}
	view.visible = true
	return view, nil
}

func chatThreadDeliveryBody(ctx context.Context, store chatThreadDeliveryStore, viewer, channel int64, frame socketEventFrame, body []byte) []byte {
	if store == nil {
		return nil
	}
	deleted := frame.Type == "chat_message_deleted"
	id := numericChatSocketID(frame.Data["message_id"])
	var message map[string]json.RawMessage
	if payload, supplied := frame.Data["message"]; supplied && !deleted {
		if json.Unmarshal(payload, &message) != nil || numericChatSocketID(message["channel_id"]) != channel {
			return nil
		}
		nested := numericChatSocketID(message["message_id"])
		if nested == 0 || id != 0 && id != nested {
			return nil
		}
		id = nested
	}

	view, err := store.chatThreadDelivery(ctx, viewer, channel, id, deleted)
	if err != nil {
		return nil
	}
	if !view.threaded {
		if view.visible {
			return body
		}
		return nil
	}

	// Only current row evidence may authorize message payloads or tombstones.
	// Other channel events can carry a neutral refresh without an old summary.
	data := map[string]json.RawMessage{"channel_id": frame.Data["channel_id"]}
	if serverID := frame.Data["server_id"]; serverID != nil {
		data["server_id"] = serverID
	}
	if frame.Type == "chat_channel_updated" {
		frame.Data = data
		result, _ := json.Marshal(frame)
		return result
	}
	if !view.visible {
		return nil
	}
	if message == nil {
		data["message_id"], _ = json.Marshal(id)
	} else {
		if reply := message["reply_to"]; reply != nil {
			var projected chatReply
			if view.quote == 0 || json.Unmarshal(reply, &projected) != nil || projected.ID != view.quote {
				message["reply_to"] = json.RawMessage("null")
			}
		}
		delete(message, "thread_reply_count")
		delete(message, "thread_root_id")
		if view.root != 0 {
			message["thread_root_id"], _ = json.Marshal(view.root)
		}
		data["message"], _ = json.Marshal(message)
		if neutral := frame.Data["viewer_neutral"]; neutral != nil {
			data["viewer_neutral"] = neutral
		}
	}
	frame.Data = data
	result, _ := json.Marshal(frame)
	return result
}
