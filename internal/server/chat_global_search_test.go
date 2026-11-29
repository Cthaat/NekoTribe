package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestChatGlobalSearchQueryPreservesLiteralKeywordAndFullCursor(t *testing.T) {
	query, ok := parseChatGlobalSearch("q=%20%25_%5C%E7%8C%AB%20&scope=all&start_at=2026-11-29T00:00:00.005Z&before_at=2026-11-29T00:00:01.000001Z&before_kind=channel&before_id=108")
	if !ok || query.filter.keyword != "%_\\猫" || query.before.Kind != "channel" ||
		query.before.ID != 108 || query.before.At != "2026-11-29T00:00:01.000001Z" || query.filter.start != "2026-11-29T00:00:00.005+00:00" {
		t.Fatal(query, ok)
	}
	for _, raw := range []string{
		"q=", "q=%FF", "q=first&%71=second", "q=x&unknown=1", "q=x&scope=private",
		"q=x&before_kind=channel&before_id=108", "q=x&before_at=2026-11-29T00:00:00.123Z&before_kind=direct&before_id=108",
		"q=x&sender_id=9007199254740992", "q=x&start_at=2026-11-29T02:00:00Z&end_at=2026-11-29T00:00:00Z",
	} {
		if _, ok := parseChatGlobalSearch(raw); ok {
			t.Fatal(raw)
		}
	}
	for _, tc := range []struct {
		bytes int
		ok    bool
	}{{400, true}, {401, false}} {
		keyword := strings.Repeat("猫", tc.bytes/3) + strings.Repeat("x", tc.bytes%3)
		if _, ok := parseChatGlobalSearch("q=" + url.QueryEscape(keyword)); ok != tc.ok {
			t.Fatal(tc.bytes, ok)
		}
	}
}

func TestChatGlobalSearchSQLKeepsSourceRankAndPermissionBeforeLimit(t *testing.T) {
	all := chatGlobalSearchSQL("all")
	for _, clause := range []string{
		"UNION ALL", "root.channel_id=e.channel_id", "root.thread_root_id IS NULL", ">= SYS_EXTRACT_UTC(FROM_TZ(a.joined_at",
		":viewer_id IN (c.user_low_id,c.user_high_id)", "lo.status='active'", "hi.status='active'", "dm.is_deleted=0",
		"INSTR(LOWER(hit.content), LOWER(:search_keyword))", "hit.source_rank < :before_rank",
		"hit.source_rank=:before_rank AND hit.message_id < :before_id",
		"ORDER BY hit.created_utc DESC,hit.source_rank DESC,hit.message_id DESC FETCH FIRST :sample_count ROWS ONLY",
	} {
		if !strings.Contains(all, clause) {
			t.Fatal("missing candidate restriction", clause)
		}
	}
	if strings.Contains(chatGlobalSearchSQL("direct"), "n_chat_messages") ||
		strings.Contains(chatGlobalSearchSQL("channel"), "n_direct_messages") {
		t.Fatal("source-local search crossed scopes")
	}
}

type chatGlobalSearchFixture struct {
	*memorySessions
	called bool
	query  chatGlobalSearchQuery
	hits   []chatGlobalSearchHit
	err    error
}

func (f *chatGlobalSearchFixture) SearchChatMessages(_ context.Context, _ int64, query chatGlobalSearchQuery, _ chatGlobalSearchConfig, _ chatThreadConfig) ([]chatGlobalSearchHit, error) {
	f.called, f.query = true, query
	return f.hits, f.err
}

func TestChatGlobalSearchRoutePrivatePageAndSourceIDs(t *testing.T) {
	codec, tokens := fixture(t)
	channel, conversation := int64(5), int64(9)
	at := "2026-11-29T00:00:01.000001Z"
	for _, tc := range []struct {
		query                            string
		enabled, loggedIn, called, empty bool
		err                              error
		status, code                     int
	}{
		{query: "?q=cat", loggedIn: true, status: 404},
		{query: "?q=cat", enabled: true, status: 401, code: 40101},
		{query: "?q=cat&before_id=108", enabled: true, loggedIn: true, status: 400, code: 40001},
		{query: "?q=cat", enabled: true, loggedIn: true, called: true, err: errChatGlobalSearchUnavailable, status: 503, code: 50301},
		{query: "?q=cat&limit=1", enabled: true, loggedIn: true, called: true, status: 200},
		{query: "?q=cat", enabled: true, loggedIn: true, called: true, empty: true, status: 200},
	} {
		repo := &chatGlobalSearchFixture{memorySessions: store(), err: tc.err}
		if !tc.empty {
			repo.hits = []chatGlobalSearchHit{
				{Kind: "channel", MessageID: 108, ChannelID: &channel, SenderID: 12, CreatedAt: at},
				{Kind: "direct", MessageID: 108, ConversationID: &conversation, SenderID: 17, CreatedAt: at},
			}
		}
		h := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{chatGlobalSearch: chatGlobalSearchConfig{enabled: tc.enabled}})
		req := httptest.NewRequest(http.MethodGet, chatGlobalSearchPath+tc.query, nil)
		if tc.loggedIn {
			req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != tc.status || repo.called != tc.called || w.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatal(tc, w.Code, w.Body, repo.called)
		}
		if !tc.enabled {
			continue
		}
		if tc.code != 0 {
			var envelope struct {
				Error bool
				Data  struct{ Code int }
			}
			if json.Unmarshal(w.Body.Bytes(), &envelope) != nil || !envelope.Error || envelope.Data.Code != tc.code {
				t.Fatal(w.Body)
			}
			continue
		}
		var envelope struct {
			Data []map[string]any
			Meta struct {
				HasNext bool                    `json:"has_next"`
				Next    *chatGlobalSearchCursor `json:"next_before"`
			}
		}
		if json.Unmarshal(w.Body.Bytes(), &envelope) != nil || envelope.Data == nil {
			t.Fatal(w.Body)
		}
		if tc.empty {
			if len(envelope.Data) != 0 || envelope.Meta.HasNext || envelope.Meta.Next != nil {
				t.Fatal(w.Body)
			}
			continue
		}
		first := envelope.Data[0]
		if len(envelope.Data) != 1 || len(first) != 7 || first["conversation_id"] != nil || !envelope.Meta.HasNext ||
			envelope.Meta.Next == nil || *envelope.Meta.Next != (chatGlobalSearchCursor{at, "channel", 108}) {
			t.Fatal(w.Body)
		}
	}
}
