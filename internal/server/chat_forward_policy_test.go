package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"testing"
)

func forwardFixture() ChatForwardSnapshot {
	return ChatForwardSnapshot{
		Request: ChatForwardRequest{SenderID: 61, SourceMessageID: 512,
			Source: ChatForwardEndpoint{ChannelID: 31}, Target: ChatForwardEndpoint{ChannelID: 32}},
		SourceGroupID: 71, TargetGroupID: 71, State: ChatForwardVisible,
		SourceMember: true, CanRead: true, TargetMember: true, CanSend: true, TargetAudienceCanReadSource: true,
		Payload: []byte("private group name, member identity, attachment token"),
	}
}

func evaluateForwardSnapshot(s ChatForwardSnapshot) ChatForwardDecision {
	return EvaluateChatForward(context.Background(), s.Request, func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error) {
		return s, nil
	})
}

func TestChatForwardDisabled(t *testing.T) {
	for _, flag := range []string{"", "0", "true", "yes", " 1", "1 "} {
		t.Setenv("NEKO_CHAT_FORWARD_ENABLE", flag)
		d := EvaluateChatForward(t.Context(), forwardFixture().Request, func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error) {
			t.Fatal("disabled forwarding looked up source")
			return ChatForwardSnapshot{}, nil
		})
		if d.Status != 400 || d.Code != 40001 || d.Message != reservedChatForward || d.Copy != nil {
			t.Fatalf("unexpected disabled result for %q", flag)
		}
	}
}

func TestChatForwardAudience(t *testing.T) {
	t.Setenv("NEKO_CHAT_FORWARD_ENABLE", "1")
	for _, tc := range []struct {
		name      string
		edit      func(*ChatForwardSnapshot)
		reference bool
	}{
		{"same channel", func(s *ChatForwardSnapshot) {
			s.Request.Target = s.Request.Source
			s.TargetAudienceCanReadSource = false
		}, true},
		{"same group authorized", func(*ChatForwardSnapshot) {}, true},
		{"same group restricted channel", func(s *ChatForwardSnapshot) { s.TargetAudienceCanReadSource = false }, false},
		{"other group", func(s *ChatForwardSnapshot) { s.TargetGroupID = 72 }, false},
		{"private group to direct", func(s *ChatForwardSnapshot) {
			s.Request.Target = ChatForwardEndpoint{ConversationID: 31}
			s.TargetGroupID = 0
		}, false},
		{"direct to group", func(s *ChatForwardSnapshot) {
			s.Request.Source = ChatForwardEndpoint{ConversationID: 32}
			s.SourceGroupID = 0
		}, false},
		{"distinct direct conversations", func(s *ChatForwardSnapshot) {
			s.Request.Source = ChatForwardEndpoint{ConversationID: 31}
			s.Request.Target = ChatForwardEndpoint{ConversationID: 32}
			s.SourceGroupID, s.TargetGroupID = 0, 0
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := forwardFixture()
			tc.edit(&s)
			d := evaluateForwardSnapshot(s)
			if d.Status != http.StatusOK || d.Code != 200 || d.Copy == nil || d.Depth != 1 {
				t.Fatal("forward denied")
			}
			id := d.Copy.CopyID
			valid, _ := regexp.MatchString(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`, id)
			want := `{"copy_id":"` + id + `"}`
			if tc.reference {
				want = `{"copy_id":"` + id + `","source_message_id":512}`
			}
			raw, err := json.Marshal(d.Copy)
			if err != nil || !valid || string(raw) != want {
				t.Fatal("unsafe copy projection")
			}
		})
	}
}

func TestChatForwardAccess(t *testing.T) {
	t.Setenv("NEKO_CHAT_FORWARD_ENABLE", "1")
	for _, tc := range []struct {
		name string
		edit func(*ChatForwardSnapshot)
	}{
		{"nonmember", func(s *ChatForwardSnapshot) { s.SourceMember = false }},
		{"cannot read", func(s *ChatForwardSnapshot) { s.CanRead = false }},
		{"revoked", func(s *ChatForwardSnapshot) { s.ReadRevoked = true }},
		{"sender blocks", func(s *ChatForwardSnapshot) { s.SenderBlocksPeer = true }},
		{"peer blocks", func(s *ChatForwardSnapshot) { s.PeerBlocksSender = true }},
		{"deleted", func(s *ChatForwardSnapshot) { s.State = ChatForwardDeleted }},
		{"recalled", func(s *ChatForwardSnapshot) { s.State = ChatForwardRecalled }},
		{"unknown", func(s *ChatForwardSnapshot) { s.State = 0 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := forwardFixture()
			tc.edit(&s)
			d := evaluateForwardSnapshot(s)
			missing := EvaluateChatForward(t.Context(), s.Request, func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error) {
				return ChatForwardSnapshot{}, sql.ErrNoRows
			})
			if d != missing || d.Status != 404 || d.Code != 40401 || d.Copy != nil {
				t.Fatal("source existence disclosed")
			}
		})
	}
	for _, member := range []bool{true, false} {
		s := forwardFixture()
		s.TargetMember, s.CanSend = member, !member
		if d := evaluateForwardSnapshot(s); d.Status != 403 || d.Code != 40301 || d.Copy != nil {
			t.Fatal("unauthorized destination")
		}
	}
}

func TestChatForwardDeletedPlaceholder(t *testing.T) {
	t.Setenv("NEKO_CHAT_FORWARD_ENABLE", "1")
	d := evaluateForwardSnapshot(forwardFixture())
	if d.Copy == nil || d.Copy.ForDisplay(ChatForwardVisible) != *d.Copy {
		t.Fatal("visible copy lost")
	}
	for _, state := range []ChatForwardSourceState{ChatForwardDeleted, ChatForwardRecalled, 0} {
		placeholder := d.Copy.ForDisplay(state)
		raw, err := json.Marshal(placeholder)
		if err != nil || string(raw) != `{"source_deleted":true}` || placeholder.ForDisplay(ChatForwardVisible) != placeholder {
			t.Fatal("placeholder retained original data or reactivated")
		}
	}
}

func TestChatForwardBounds(t *testing.T) {
	t.Setenv("NEKO_CHAT_FORWARD_ENABLE", "1")
	s := forwardFixture()
	s.Depth = chatForwardMaxDepth - 1
	s.Payload = []byte(strings.Repeat("🐈", 1000))
	if d := evaluateForwardSnapshot(s); d.Copy == nil || d.Depth != chatForwardMaxDepth {
		t.Fatal("boundary rejected")
	}
	for _, edit := range []func(*ChatForwardSnapshot){
		func(s *ChatForwardSnapshot) { s.Depth = chatForwardMaxDepth },
		func(s *ChatForwardSnapshot) { s.Depth = -1 },
		func(s *ChatForwardSnapshot) { s.Payload = append(s.Payload, 'x') },
		func(s *ChatForwardSnapshot) { s.Payload = []byte{0xff} },
		func(s *ChatForwardSnapshot) { s.Request.SourceMessageID = maxSocketID + 1 },
		func(s *ChatForwardSnapshot) { s.Request.Target.ConversationID = 2 },
		func(s *ChatForwardSnapshot) { s.Request.Source = ChatForwardEndpoint{} },
		func(s *ChatForwardSnapshot) { s.Request.SenderID = 0 },
	} {
		invalid := s
		edit(&invalid)
		if d := evaluateForwardSnapshot(invalid); d.Code != 40001 || d.Status != 400 || d.Copy != nil {
			t.Fatal("accepted invalid input")
		}
	}
}

func TestChatForwardLookupFailsClosed(t *testing.T) {
	t.Setenv("NEKO_CHAT_FORWARD_ENABLE", "1")
	s := forwardFixture()
	for _, lookup := range []ChatForwardLookup{
		nil,
		func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error) {
			return s, errors.New("sensitive lookup")
		},
		func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error) {
			wrong := s
			wrong.Request.SenderID++
			return wrong, nil
		},
		func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error) {
			wrong := s
			wrong.Request.SourceMessageID++
			return wrong, nil
		},
		func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error) {
			wrong := s
			wrong.Request.Target.ChannelID++
			return wrong, nil
		},
		func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error) {
			wrong := s
			wrong.SourceGroupID = 0
			return wrong, nil
		},
	} {
		d := EvaluateChatForward(t.Context(), s.Request, lookup)
		if d.Code != 50301 || d.Status != 503 || d.Copy != nil || strings.Contains(d.Message, "sensitive") {
			t.Fatal("unsafe lookup failure")
		}
	}
}

func TestChatForwardConcurrentCopies(t *testing.T) {
	t.Setenv("NEKO_CHAT_FORWARD_ENABLE", "1")
	s := forwardFixture()
	s.TargetGroupID = 72
	var ids sync.Map
	var wg sync.WaitGroup
	for range 32 {
		wg.Go(func() {
			d := evaluateForwardSnapshot(s)
			if d.Copy == nil || d.Copy.SourceMessageID != 0 {
				t.Error("invalid external copy")
				return
			}
			if _, loaded := ids.LoadOrStore(d.Copy.CopyID, true); loaded {
				t.Error("copy ID reused")
			}
		})
	}
	wg.Wait()
}
