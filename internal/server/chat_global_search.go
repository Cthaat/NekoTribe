// 文件职责：全局聊天消息搜索（GET /api/v2/chat/messages/search）的配置加载、参数校验与 HTTP 路由处理。
// 核心流程：检查特性开关 -> 鉴权获取当前用户 -> 严格解析关键词/范围/发送者/时间窗与三元组游标 ->
// 调用 chat_global_search_repository.go 执行跨频道与私聊搜索 -> 按 limit+1 超采结果裁切并生成下一页游标。
// 关键不变量：游标三元组（before_at/before_kind/before_id）必须同时出现或同时缺省；错误响应通过 chatReadResponseWriter 输出 v2 格式。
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

// chatGlobalSearchPath 定义跨频道与私聊全局消息搜索的固定路由路径。
const chatGlobalSearchPath = "/api/v2/chat/messages/search"

// errChatGlobalSearchUnavailable 表示全局搜索配置未就绪、数据库结构未对齐或底层查询不可用。
var errChatGlobalSearchUnavailable = errors.New("chat search not ready")

// chatGlobalSearchConfig 保存全局消息搜索的开关与私聊消息时区/可见性校验基线。
type chatGlobalSearchConfig struct {
	enabled                       bool
	directOffset                  string
	directNoViewerRemovalVerified bool
}

// loadChatGlobalSearchConfig 从环境变量加载全局搜索开关、私聊时间戳偏移及可见性基线认证标识。
// 默认开启，仅当 NEKOTRIBE_CHAT_GLOBAL_SEARCH="0" 时禁用。
func loadChatGlobalSearchConfig(lookup func(string) (string, bool)) chatGlobalSearchConfig {
	flag, _ := lookup("NEKOTRIBE_CHAT_GLOBAL_SEARCH")
	if flag == "0" {
		return chatGlobalSearchConfig{}
	}
	offset, _ := lookup("NEKOTRIBE_CHAT_DIRECT_MESSAGE_OFFSET")
	authority, _ := lookup("NEKOTRIBE_CHAT_DIRECT_VISIBILITY_BASIS")
	return chatGlobalSearchConfig{
		enabled: true, directOffset: offset, directNoViewerRemovalVerified: authority == "verified-no-viewer-removal",
	}
}

// chatGlobalSearchCursor 表示全局搜索降序分页的复合键游标（时间 > 来源优先级 > 消息 ID）。
type chatGlobalSearchCursor struct {
	At   string `json:"before_at"`
	Kind string `json:"before_kind"`
	ID   int64  `json:"before_id"`
}

// chatSourceRank 为跨表 UNION ALL 结果提供确定性的同时间戳排序权重：channel(2) 排在 direct(1) 之前。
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

// chatGlobalSearchQuery 封装经过校验的全局搜索条件、范围（all/channel/direct）、单页上限和游标。
type chatGlobalSearchQuery struct {
	filter chatMessageSearch
	scope  string
	limit  int64
	before chatGlobalSearchCursor
}

// normalizeChatGlobalSearchBound 校验 RFC3339 时间边界（最多 6 位微秒，年份 1..9999）并归一化为 UTC 微秒字符串。
// Preserve the R2 microseconds without altering the legacy conversation filters.
func normalizeChatGlobalSearchBound(value string) string {
	if !chatSearchTimePattern.MatchString(value) || strings.HasPrefix(value, "0000") {
		return ""
	}
	// 拒绝超过 6 位小数秒的纳秒输入，避免 Oracle FF6 截断导致边界漂移。
	if dot := strings.IndexByte(value, '.'); dot >= 0 && strings.IndexAny(value[dot+1:], "Z+-") > 6 {
		return ""
	}
	ts, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || ts.UTC().Year() < 1 || ts.UTC().Year() > 9999 {
		return ""
	}
	return ts.UTC().Format(chatThreadCursorLayout)
}

// parseChatGlobalSearch 严格解析全局搜索查询参数，拒绝未知参数、重复参数、非法 UTF-8、空关键词、
// 倒置时间窗以及不完整的分页游标三元组。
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
	// 全局搜索强制要求非空关键词，且 start_at 必须严格早于 end_at。
	if len(filter.keyword) == 0 || len(filter.keyword) > chatMessageSearchContract.MaxKeywordBytes ||
		filter.start != "" && filter.end != "" && filter.start >= filter.end {
		return query, false
	}
	// 游标字段要么全部省略（首页），要么三者齐全（翻页）。
	return query, cursorParts == 0 || cursorParts == 3
}

// chatGlobalSearchHit 表示单条命中的全局搜索消息摘要；按 Kind 填充 ConversationID 或 ChannelID。
type chatGlobalSearchHit struct {
	Kind           string  `json:"kind"`
	MessageID      int64   `json:"message_id"`
	ConversationID *int64  `json:"conversation_id"`
	ChannelID      *int64  `json:"channel_id"`
	SenderID       int64   `json:"sender_id"`
	Content        *string `json:"content"`
	CreatedAt      string  `json:"created_at"`
}

// chatGlobalSearchStore 定义跨来源消息搜索的仓储接口。
type chatGlobalSearchStore interface {
	SearchChatMessages(context.Context, int64, chatGlobalSearchQuery, chatGlobalSearchConfig, chatThreadConfig) ([]chatGlobalSearchHit, error)
}

// chatGlobalSearchRoute 处理 GET /api/v2/chat/messages/search。
// 底层仓储按 limit+1 超采以判断 has_next，这里负责截断多余条目并构造下一批游标 next_before。
func chatGlobalSearchRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, cfg RefreshConfig) bool {
	if !cfg.chatGlobalSearch.enabled || r.Method != http.MethodGet || r.URL.EscapedPath() != chatGlobalSearchPath {
		return false
	}
	// 使用 chatReadResponseWriter 确保鉴权与参数错误均返回带 no-store 的 v2 标准错误包络。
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
	// 若命中数超过 limit，截断为 limit 条并以末条记录构造下一页游标。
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
