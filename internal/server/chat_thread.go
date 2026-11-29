package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

const chatThreadCursorLayout = "2006-01-02T15:04:05.000000Z"

var (
	errChatThreadMissing     = errors.New("chat thread not visible")
	errChatThreadUnavailable = errors.New("chat thread not ready")
)

type chatThreadCursor struct {
	At string `json:"before_at"`
	ID int64  `json:"before_id"`
}

type chatThreadPage struct {
	limit  int64
	before chatThreadCursor
}

type chatThreadMessage struct {
	chatMessage
	ThreadRootID     *int64 `json:"thread_root_id,omitempty"`
	ThreadReplyCount int64  `json:"thread_reply_count"`
}

type chatThreadData struct {
	Root    chatThreadMessage   `json:"root"`
	Replies []chatThreadMessage `json:"replies"`
}

type chatThreadStore interface {
	ReadChatThread(context.Context, int64, int64, int64, chatThreadPage, chatThreadConfig, StorageURLPolicy) (chatThreadData, error)
}

func parseChatReadID(value string) (int64, bool) {
	id, err := strconv.ParseInt(value, 10, 64)
	return id, err == nil && publicID.MatchString(value) && usableChatReadID(id)
}

func usableChatReadID(id int64) bool {
	return id >= 1 && id <= maxSocketID
}

func validChatReadCursorTime(value string) bool {
	parsed, err := time.Parse(chatThreadCursorLayout, value)
	return err == nil && parsed.Year() >= 1 && parsed.Format(chatThreadCursorLayout) == value
}

func parseChatThreadPage(query string) (chatThreadPage, bool) {
	page := chatThreadPage{limit: 20}
	params, err := url.ParseQuery(query)
	if err != nil {
		return page, false
	}
	for key, values := range params {
		if len(values) != 1 {
			return page, false
		}
		value := values[0]
		switch key {
		case "limit":
			id, ok := parseChatReadID(value)
			if !ok || id > 50 {
				return page, false
			}
			page.limit = id
		case "before_id":
			id, ok := parseChatReadID(value)
			if !ok {
				return page, false
			}
			page.before.ID = id
		case "before_at":
			if !validChatReadCursorTime(value) {
				return page, false
			}
			page.before.At = value
		default:
			return page, false
		}
	}
	return page, (page.before.At != "") == (page.before.ID != 0)
}

type chatReadResponseWriter struct {
	http.ResponseWriter
	path string
}

func (w chatReadResponseWriter) writeV2Error(status, code int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": true, "url": w.path, "statusCode": status, "statusMessage": message, "message": message,
		"data": map[string]any{"code": code, "message": message, "data": nil, "meta": nil},
	})
}

func chatThreadRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	if !config.chatThread.enabled || r.Method != http.MethodGet {
		return false
	}
	path := r.URL.EscapedPath()
	rest, prefix := strings.CutPrefix(path, "/api/v2/chat/channels/")
	parts := strings.Split(rest, "/")
	if !prefix || len(parts) != 4 || parts[1] != "messages" || parts[3] != "thread" {
		return false
	}
	w = chatReadResponseWriter{w, path}
	user, channel, ok := interactionIdentity(w, r, codec, repository, parts[0])
	if !ok {
		return true
	}
	raw, err := url.PathUnescape(parts[2])
	root, validID := parseChatReadID(raw)
	page, validPage := parseChatThreadPage(r.URL.RawQuery)
	if err != nil || !validID || !validPage {
		respond(w, 400, 40001, "话题查询参数错误", nil)
		return true
	}
	store, ok := repository.(chatThreadStore)
	if !ok {
		respond(w, 503, 50301, "频道话题暂不可用", nil)
		return true
	}
	data, err := store.ReadChatThread(r.Context(), user, channel, root, page, config.chatThread, config.Storage)
	switch {
	case errors.Is(err, errChatThreadMissing):
		respond(w, 404, 40401, "频道话题不存在", nil)
	case err != nil:
		respond(w, 503, 50301, "频道话题暂不可用", nil)
	default:
		var next *chatThreadCursor
		if int64(len(data.Replies)) > page.limit {
			data.Replies = data.Replies[:page.limit]
			last := data.Replies[len(data.Replies)-1]
			next = &chatThreadCursor{At: last.CreatedAt, ID: last.ID}
		}
		if data.Replies == nil {
			data.Replies = []chatThreadMessage{}
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": 200, "message": "success", "data": data,
			"meta": map[string]any{"has_next": next != nil, "next_before": next},
		})
	}
	return true
}
