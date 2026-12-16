// 文件职责：频道消息话题读取接口（GET /api/v2/chat/channels/{channel_id}/messages/{root_id}/thread）的
// HTTP 路由、游标分页参数解析、数据结构定义以及 R2/v2 统一只读错误响应包装器。
// 核心流程：校验话题开关 -> 包装 chatReadResponseWriter 并完成鉴权 -> 严格校验路径 ID 与游标参数 ->
// 调用 chat_thread_repository.go 读取根消息与 limit+1 条回复 -> 裁切并返回 has_next / next_before 元数据。
// 上下游交互：parseChatReadID/usableChatReadID/validChatReadCursorTime/chatReadResponseWriter 被全局搜索、发送及仓储层广泛复用。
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

// chatThreadCursorLayout 定义全链路统一的 UTC 微秒时间游标格式，与 Oracle FF6 格式严格对应。
const chatThreadCursorLayout = "2006-01-02T15:04:05.000000Z"

var (
	// errChatThreadMissing 表示话题根消息不存在、已删除、对当前用户不可见或用户无权访问对应频道（统一映射为 404）。
	errChatThreadMissing     = errors.New("chat thread not visible")
	// errChatThreadUnavailable 表示话题开关关闭、schema 目录/时区偏移未就绪或底层查询异常（统一映射为 503）。
	errChatThreadUnavailable = errors.New("chat thread not ready")
)

// chatThreadCursor 表示话题回复倒序翻页的复合键游标（before_at + before_id）。
type chatThreadCursor struct {
	At string `json:"before_at"`
	ID int64  `json:"before_id"`
}

// chatThreadPage 封装话题回复列表的分页上限（默认 20，最大 50）与可选游标。
type chatThreadPage struct {
	limit  int64
	before chatThreadCursor
}

// chatThreadMessage 在标准 chatMessage 上显式承载话题归属根 ID 与回复总数（根消息展示计数，子回复携带根 ID）。
type chatThreadMessage struct {
	chatMessage
	ThreadRootID     *int64 `json:"thread_root_id,omitempty"`
	ThreadReplyCount int64  `json:"thread_reply_count"`
}

// chatThreadData 表示话题详情接口返回的主体：话题根消息及当前页回复列表。
type chatThreadData struct {
	Root    chatThreadMessage   `json:"root"`
	Replies []chatThreadMessage `json:"replies"`
}

// chatThreadStore 定义读取频道话题根消息及回复列表的仓储接口。
type chatThreadStore interface {
	ReadChatThread(context.Context, int64, int64, int64, chatThreadPage, chatThreadConfig, StorageURLPolicy) (chatThreadData, error)
}

// parseChatReadID 解析十进制正整数资源 ID，要求匹配 publicID 正则且位于 JS 安全整数范围内。
func parseChatReadID(value string) (int64, bool) {
	id, err := strconv.ParseInt(value, 10, 64)
	return id, err == nil && publicID.MatchString(value) && usableChatReadID(id)
}

// usableChatReadID 校验整数 ID 是否处于 [1, maxSocketID] 安全范围内。
func usableChatReadID(id int64) bool {
	return id >= 1 && id <= maxSocketID
}

// validChatReadCursorTime 校验时间字符串是否严格符合 6 位微秒 UTC 规范格式且无非规范往返差异。
func validChatReadCursorTime(value string) bool {
	parsed, err := time.Parse(chatThreadCursorLayout, value)
	return err == nil && parsed.Year() >= 1 && parsed.Format(chatThreadCursorLayout) == value
}

// parseChatThreadPage 解析并严格校验话题回复分页参数（limit 1..50，before_at 与 before_id 必须成对出现或同时省略）。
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
	// 游标两个维度必须成对出现，防止残缺游标引发不确定的边界截断。
	return page, (page.before.At != "") == (page.before.ID != 0)
}

// chatReadResponseWriter 包装 http.ResponseWriter，使 respond() 触发错误时改写为带 Cache-Control: private, no-store
// 的 Nuxt/v2 兼容错误 JSON 包络，防止 CDN 或浏览器缓存鉴权/权限敏感的错误响应。
type chatReadResponseWriter struct {
	http.ResponseWriter
	path string
}

// writeV2Error 输出 v2 规范错误响应体，同时禁止任何中间层或客户端缓存。
func (w chatReadResponseWriter) writeV2Error(status, code int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": true, "url": w.path, "statusCode": status, "statusMessage": message, "message": message,
		"data": map[string]any{"code": code, "message": message, "data": nil, "meta": nil},
	})
}

// chatThreadRoute 处理 GET /api/v2/chat/channels/{channel_id}/messages/{root_id}/thread。
// 仓储层按 limit+1 超采以检测下一页；当实际条数超过 limit 时截断并以末条回复构造 next_before 游标。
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
