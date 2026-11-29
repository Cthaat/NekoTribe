package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

type chatThreadDeliveryStore interface {
	chatThreadDelivery(context.Context, int64, int64, int64, bool, StorageURLPolicy) (chatThreadDeliveryView, error)
}

type chatThreadDeliveryView struct {
	threaded, member, visible bool
	message                   *chatMessage
}

const chatThreadTombstoneSQL = `SELECT m.message_id FROM n_chat_messages m
 WHERE m.channel_id=:channel_id AND m.message_id=:message_id AND m.is_deleted=1`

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
		message, err := readChatMessage(ctx, tx, viewer, channel, id, false, true, storage)
		if err != nil {
			return out, err
		}
		out.message = &message
	}
	out.visible = true
	return out, nil
}

func chatThreadDeliveryBody(ctx context.Context, store chatThreadDeliveryStore, viewer, channel int64, frame socketEventFrame, body []byte, storage StorageURLPolicy) []byte {
	if store == nil {
		return nil
	}
	deleted := frame.Type == "chat_message_deleted"
	id := numericChatSocketID(frame.Data["message_id"])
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
	data := map[string]json.RawMessage{"channel_id": frame.Data["channel_id"]}
	if serverID := frame.Data["server_id"]; serverID != nil {
		data["server_id"] = serverID
	}
	switch frame.Type {
	case "chat_channel_updated":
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
