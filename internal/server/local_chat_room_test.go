package server

import (
	"bytes"
	"context"
	"testing"
	"time"
)

type chatRoomSourceFixture struct {
	NotificationEventSource
	events chan []byte
}

func (source chatRoomSourceFixture) SubscribeChatChannel(context.Context, int64) (<-chan []byte, func(), error) {
	return source.events, func() {}, nil
}

func TestLocalChatRoomDeliversDuringRedisFailureAndSuppressesOwnEcho(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	source := chatRoomSourceFixture{events: make(chan []byte, 2)}
	redis := &eventFake{fail: true}
	hub, err := NewLocalPresenceEvents(source, &UserEventPublisher{client: redis, serverID: "local", clock: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	events, stop, err := hub.SubscribeChatChannel(ctx, 7)
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	message := chatMessage{ID: 9, ChannelID: 7, Content: "now"}
	if err := hub.PublishChatMessage(ctx, message); err != errNotificationEvent {
		t.Fatal(err)
	}
	receive := func() []byte {
		t.Helper()
		select {
		case body := <-events:
			return body
		case <-ctx.Done():
			t.Fatal(ctx.Err())
			return nil
		}
	}
	if body := receive(); !bytes.Equal(body, redis.payload) || redis.channel != "ws:chat:channel:7" {
		t.Fatal("local delivery and Redis publication diverged")
	}
	source.events <- redis.payload
	remote, err := encodeChatRoomEvent(chatRoomEvent{channel: 7, kind: "chat_message", messageID: 9, message: &message}, "peer", time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	source.events <- remote
	if body := receive(); !bytes.Equal(body, remote) {
		t.Fatal("same-server echo reached the local subscriber")
	}
}
