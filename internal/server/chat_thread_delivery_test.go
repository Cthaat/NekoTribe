package server

import (
	"context"
	"strings"
	"testing"
)

type chatDeliveryFixture struct{ view chatThreadDeliveryView }

func (s chatDeliveryFixture) chatThreadDelivery(_ context.Context, viewer, channel, id int64, deleted bool, _ StorageURLPolicy) (chatThreadDeliveryView, error) {
	if viewer == 42 && channel == 7 && id == 9 && !deleted {
		return s.view, nil
	}
	return chatThreadDeliveryView{}, errSessionStore
}

func TestChatThreadDeliveryDropsRemovedChildrenAndStaleQuotes(t *testing.T) {
	const body = `{"type":"chat_message","room":"chat:channel:7","data":{"channel_id":7,"message":{"message_id":9,"channel_id":7,"thread_root_id":8,"thread_reply_count":7,"reply_to":{"message_id":4,"content":"hidden"}}},"timestamp":1}`
	frame, ok := parseChatSocketEvent(7, []byte(body))
	if !ok {
		t.Fatal("invalid fixture")
	}
	render := func(view chatThreadDeliveryView) string {
		return string(chatThreadDeliveryBody(context.Background(), chatDeliveryFixture{view}, 42, 7, frame, []byte(body), StorageURLPolicy{}))
	}
	if got := render(chatThreadDeliveryView{threaded: true, visible: true}); got != "" {
		t.Fatal("delivery accepted previously authorized membership")
	}
	if got := render(chatThreadDeliveryView{threaded: true, member: true}); got != "" {
		t.Fatal("delivery leaked a child of a removed root")
	}
	root := int64(8)
	current := chatMessage{ID: 9, ChannelID: 7, Content: "current", ThreadRootID: &root}
	if got := render(chatThreadDeliveryView{threaded: true, member: true, visible: true, message: &current}); !strings.Contains(got, `"thread_root_id":8`) || !strings.Contains(got, "current") ||
		!strings.Contains(got, `"reply_to":null`) || strings.Contains(got, "hidden") || strings.Contains(got, "thread_reply_count") {
		t.Fatal(got)
	}
	if got := render(chatThreadDeliveryView{member: true, visible: true}); got != body {
		t.Fatal("old schema changed frame")
	}
}
