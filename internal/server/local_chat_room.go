package server

import (
	"context"
	"encoding/json"
	"sync"
	"time"
)

func (h *LocalPresenceEvents) SubscribeChatChannel(parent context.Context, channel int64) (<-chan []byte, func(), error) {
	if parent.Err() != nil || !usableChatReadID(channel) {
		return nil, nil, errNotificationEvent
	}
	ctx, cancel := context.WithCancel(parent)
	sub := &localPresenceSubscription{input: make(chan []byte, 16), cancel: cancel}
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
		var err error
		initial, stopInitial, err = source.SubscribeChatChannel(ctx, channel)
		if err != nil || initial == nil || stopInitial == nil {
			if stopInitial != nil {
				stopInitial()
			}
			initial, stopInitial = nil, nil
		}
	}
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
			select {
			case out <- body:
			default:
				return
			}
		}
	}()
	return out, stop, nil
}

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
				if len(body) > 262144 {
					continue
				}
				frame, ok := parseChatSocketEvent(channel, body)
				if !ok || localChatEcho(frame, h.serverID) {
					continue
				}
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

func localChatEcho(frame socketEventFrame, serverID string) bool {
	switch frame.Type {
	case "chat_message", "chat_message_updated", "chat_message_deleted", "chat_reaction_updated":
		var emitter string
		return json.Unmarshal(frame.Data["server_id"], &emitter) == nil && emitter == serverID
	default:
		return false
	}
}

func (h *LocalPresenceEvents) PublishChatMessage(ctx context.Context, message chatMessage) error {
	return h.PublishChatRoomEvent(ctx, chatRoomEvent{channel: message.ChannelID, kind: "chat_message", messageID: message.ID, message: &message})
}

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
