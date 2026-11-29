package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

type chatThreadFixture struct {
	*memorySessions
	called                bool
	viewer, channel, root int64
	page                  chatThreadPage
	err                   error
}

func (f *chatThreadFixture) ReadChatThread(_ context.Context, viewer, channel, root int64, page chatThreadPage, _ chatThreadConfig, _ StorageURLPolicy) (chatThreadData, error) {
	f.called = true
	f.viewer, f.channel, f.root, f.page = viewer, channel, root, page
	return chatThreadData{
		Root: chatThreadMessage{chatMessage: chatMessage{ID: root}, ThreadReplyCount: 2},
		Replies: []chatThreadMessage{
			{chatMessage: chatMessage{ID: 19, CreatedAt: "2026-11-29T15:04:05.123456Z"}},
			{chatMessage: chatMessage{ID: 18, CreatedAt: "2026-11-29T15:04:05.123456Z"}},
		},
	}, f.err
}

func TestChatThreadRoutePreservesFlagAndPrivateErrors(t *testing.T) {
	codec, tokens := fixture(t)
	for _, tc := range []struct {
		name, query               string
		enabled, loggedIn, called bool
		err                       error
		status, code              int
	}{
		{name: "disabled", loggedIn: true, status: 404},
		{name: "anonymous", enabled: true, status: 401, code: 40101},
		{name: "partial cursor", enabled: true, loggedIn: true, query: "?before_id=17", status: 400, code: 40001},
		{name: "repeated limit", enabled: true, loggedIn: true, query: "?limit=1&%6cimit=2", status: 400, code: 40001},
		{name: "hidden or absent", enabled: true, loggedIn: true, called: true, err: errChatThreadMissing, status: 404, code: 40401},
		{name: "unready", enabled: true, loggedIn: true, called: true, err: errChatThreadUnavailable, status: 503, code: 50301},
		{name: "reply page", enabled: true, loggedIn: true, called: true, query: "?limit=1&before_at=2026-11-29T15%3A04%3A05.123457Z&before_id=20", status: 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &chatThreadFixture{memorySessions: store(), err: tc.err}
			h := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{chatThread: chatThreadConfig{enabled: tc.enabled}})
			r := httptest.NewRequest(http.MethodGet, "/api/v2/chat/channels/2/messages/7/thread"+tc.query, nil)
			if tc.loggedIn {
				r.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.status || repo.called != tc.called || w.Header().Get("Cache-Control") != "private, no-store" {
				t.Fatal(w.Code, w.Header(), w.Body)
			}
			if !tc.enabled {
				return
			}
			if tc.status != 200 {
				var envelope struct {
					Error      bool
					StatusCode int
					Data       struct {
						Code int
						Data any
						Meta any
					}
				}
				if json.Unmarshal(w.Body.Bytes(), &envelope) != nil || !envelope.Error || envelope.StatusCode != tc.status ||
					envelope.Data.Code != tc.code || envelope.Data.Data != nil || envelope.Data.Meta != nil {
					t.Fatal(w.Body)
				}
				return
			}
			var envelope struct {
				Data chatThreadData
				Meta struct {
					HasNext bool              `json:"has_next"`
					Next    *chatThreadCursor `json:"next_before"`
				}
			}
			if json.Unmarshal(w.Body.Bytes(), &envelope) != nil || repo.viewer != 42 || repo.channel != 2 || repo.root != 7 ||
				repo.page.before.ID != 20 || repo.page.before.At != "2026-11-29T15:04:05.123457Z" ||
				envelope.Data.Root.ThreadReplyCount != 2 || len(envelope.Data.Replies) != 1 ||
				!envelope.Meta.HasNext || envelope.Meta.Next == nil ||
				envelope.Meta.Next.ID != 19 || envelope.Meta.Next.At != "2026-11-29T15:04:05.123456Z" {
				t.Fatal(w.Body)
			}
		})
	}
}

func TestChatThreadCursorRejectsOtherTimeAxesAndUnsafeIDs(t *testing.T) {
	for _, raw := range []string{
		"limit=01", "limit=51", "q=old-filter", "before_at=2026-11-29T15:04:05.123456Z",
		"before_id=9007199254740992&before_at=2026-11-29T15:04:05.123456Z",
		"before_id=1&before_at=2026-11-29T15:04:05.123Z", "before_id=1&before_at=2026-02-30T15:04:05.123456Z",
		"before_id=1&before_at=2026-11-29T15:04:05.123456%2B00:00",
	} {
		if _, ok := parseChatThreadPage(raw); ok {
			t.Fatal(raw)
		}
	}
	for _, raw := range []string{"+00:00", "+05:30", "-12:00", "+14:00"} {
		if !validChatThreadOffset(raw) {
			t.Fatal(raw)
		}
	}
	for _, raw := range []string{"", "UTC", "-12:01", "+14:01", "SESSIONTIMEZONE"} {
		if validChatThreadOffset(raw) {
			t.Fatal(raw)
		}
	}
}
