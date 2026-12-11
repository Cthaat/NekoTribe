package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

const chatGlobalSearchPath = "/api/v2/chat/messages/search"

var errChatGlobalSearchUnavailable = errors.New("chat search not ready")

type chatGlobalSearchConfig struct {
	enabled                       bool
	directOffset                  string
	directNoViewerRemovalVerified bool
}

func loadChatGlobalSearchConfig(lookup func(string) (string, bool)) chatGlobalSearchConfig {
	flag, _ := lookup("NEKOTRIBE_CHAT_GLOBAL_SEARCH")
	if flag != "1" {
		return chatGlobalSearchConfig{}
	}
	offset, _ := lookup("NEKOTRIBE_CHAT_DIRECT_MESSAGE_OFFSET")
	authority, _ := lookup("NEKOTRIBE_CHAT_DIRECT_VISIBILITY_BASIS")
	return chatGlobalSearchConfig{
		enabled: true, directOffset: offset, directNoViewerRemovalVerified: authority == "verified-no-viewer-removal",
	}
}

type chatGlobalSearchCursor struct {
	At   string `json:"before_at"`
	Kind string `json:"before_kind"`
	ID   int64  `json:"before_id"`
}

func chatSourceRank(kind string) int64 {
	switch kind {
	case "channel":
		return 2
	case "direct":
		return 1
	default:
		return 0
	}
}

type chatGlobalSearchQuery struct {
	filter chatMessageSearch
	scope  string
	limit  int64
	before chatGlobalSearchCursor
}

// Preserve the R2 microseconds without altering the legacy conversation filters.
func normalizeChatGlobalSearchBound(value string) string {
	if !chatSearchTimePattern.MatchString(value) || strings.HasPrefix(value, "0000") {
		return ""
	}
	if dot := strings.IndexByte(value, '.'); dot >= 0 && strings.IndexAny(value[dot+1:], "Z+-") > 6 {
		return ""
	}
	ts, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || ts.UTC().Year() < 1 || ts.UTC().Year() > 9999 {
		return ""
	}
	return ts.UTC().Format(chatThreadCursorLayout)
}

func parseChatGlobalSearch(raw string) (chatGlobalSearchQuery, bool) {
	query := chatGlobalSearchQuery{scope: "all", limit: 20}
	values, err := url.ParseQuery(raw)
	if err != nil {
		return query, false
	}
	cursorParts := 0
	for key, values := range values {
		if len(values) != 1 || !utf8.ValidString(values[0]) {
			return query, false
		}
		value := values[0]
		switch key {
		case "q":
			query.filter.keyword = strings.TrimFunc(value, jsTrimSpace)
		case "scope":
			if value != "all" && chatSourceRank(value) == 0 {
				return query, false
			}
			query.scope = value
		case "sender_id", "limit", "before_id":
			id, ok := parseChatReadID(value)
			if !ok {
				return query, false
			}
			switch key {
			case "sender_id":
				query.filter.sender = id
			case "limit":
				if id > 50 {
					return query, false
				}
				query.limit = id
			case "before_id":
				query.before.ID = id
				cursorParts++
			}
		case "start_at", "end_at":
			at := normalizeChatGlobalSearchBound(value)
			if at == "" {
				return query, false
			}
			if key == "start_at" {
				query.filter.start = at
			} else {
				query.filter.end = at
			}
		case "before_at":
			if !validChatReadCursorTime(value) {
				return query, false
			}
			query.before.At = value
			cursorParts++
		case "before_kind":
			if chatSourceRank(value) == 0 {
				return query, false
			}
			query.before.Kind = value
			cursorParts++
		default:
			return query, false
		}
	}
	filter := query.filter
	if len(filter.keyword) == 0 || len(filter.keyword) > chatMessageSearchContract.MaxKeywordBytes ||
		filter.start != "" && filter.end != "" && filter.start >= filter.end {
		return query, false
	}
	return query, cursorParts == 0 || cursorParts == 3
}

type chatGlobalSearchHit struct {
	Kind           string  `json:"kind"`
	MessageID      int64   `json:"message_id"`
	ConversationID *int64  `json:"conversation_id"`
	ChannelID      *int64  `json:"channel_id"`
	SenderID       int64   `json:"sender_id"`
	Content        *string `json:"content"`
	CreatedAt      string  `json:"created_at"`
}

type chatGlobalSearchStore interface {
	SearchChatMessages(context.Context, int64, chatGlobalSearchQuery, chatGlobalSearchConfig, chatThreadConfig) ([]chatGlobalSearchHit, error)
}

func chatGlobalSearchRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, cfg RefreshConfig) bool {
	if !cfg.chatGlobalSearch.enabled || r.Method != http.MethodGet || r.URL.EscapedPath() != chatGlobalSearchPath {
		return false
	}
	w = chatReadResponseWriter{w, chatGlobalSearchPath}
	viewer, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	query, ok := parseChatGlobalSearch(r.URL.RawQuery)
	if !ok {
		respond(w, 400, 40001, "消息搜索参数错误", nil)
		return true
	}
	store, ok := repository.(chatGlobalSearchStore)
	if !ok {
		respond(w, 503, 50301, "消息搜索暂不可用", nil)
		return true
	}
	hits, err := store.SearchChatMessages(r.Context(), viewer, query, cfg.chatGlobalSearch, cfg.chatThread)
	if err != nil {
		respond(w, 503, 50301, "消息搜索暂不可用", nil)
		return true
	}
	var next *chatGlobalSearchCursor
	if int64(len(hits)) > query.limit {
		hits = hits[:query.limit]
		last := hits[len(hits)-1]
		next = &chatGlobalSearchCursor{At: last.CreatedAt, Kind: last.Kind, ID: last.MessageID}
	}
	if hits == nil {
		hits = []chatGlobalSearchHit{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code": 200, "message": "success", "data": hits,
		"meta": map[string]any{"has_next": next != nil, "next_before": next},
	})
	return true
}
