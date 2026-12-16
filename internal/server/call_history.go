// call_history.go 实现 B2.2 通话历史记录的配置加载、复合游标解析与查询路由 `/api/v2/calls/history`：
// 负责读取读写特性开关与 Schema 目录，校验 limit 及成对的 (before_at, before_call_id) 游标参数，
// 委托仓储查询并基于“多取 1 条”策略返回带 has_next 与 next_before 的分页列表。
package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// callHistoryPath 定义通话历史记录列表的 HTTP GET 路径。
const callHistoryPath = "/api/v2/calls/history"

// callHistoryConfig 控制通话历史的读/写特性开关、记录来源模式及已校验的 B2.2 Schema 目录。
type callHistoryConfig struct {
	recordingBasis string
	read, record   bool
	catalog        *schemaCatalog
}

// loadCallHistory 从环境变量加载通话历史配置（默认启用读与写，设为 "0" 关闭），任一启用时加载契约目录。
func loadCallHistory(lookup func(string) (string, bool)) callHistoryConfig {
	read, _ := lookup("NEKOTRIBE_CALL_HISTORY")
	record, _ := lookup("NEKOTRIBE_CALL_HISTORY_RECORD")
	path, _ := lookup("NEKOTRIBE_CALL_HISTORY_CATALOG")
	basis, _ := lookup("NEKOTRIBE_CALL_HISTORY_SOURCE")
	cfg := callHistoryConfig{read: read != "0", record: record != "0", recordingBasis: basis}
	if cfg.read || cfg.record {
		cfg.catalog = loadB22Catalog(path, contracts.CallHistorySchemaCatalog, callHistoryCatalogSHA, callHistoryCatalogUnifiedSHA)
	}
	return cfg
}

// callHistoryCursor 表示按 (ended_at DESC, call_id DESC) 倒序翻页的复合游标。
type callHistoryCursor struct {
	At string `json:"before_at"`
	ID string `json:"before_call_id"`
}

// callHistoryPage 封装单次通话历史分页请求的页大小（默认 20，最大 50）与可选前翻游标。
type callHistoryPage struct {
	limit  int64
	before callHistoryCursor
}

// parseCallHistoryPage 严格解析通话历史查询参数：
// 拒绝同名多值与未知键；校验 limit(1..50)、UTC 毫秒时间戳 before_at 与 WebRTC call_id 格式，
// 并要求 before_at 与 before_call_id 必须成对提供或同时缺省。
func parseCallHistoryPage(raw string) (callHistoryPage, bool) {
	page := callHistoryPage{limit: 20}
	params, err := url.ParseQuery(raw)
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
			n, ok := parseChatReadID(value)
			if !ok || n > 50 {
				return page, false
			}
			page.limit = n
		case "before_at":
			if !validChatReadCursorTime(value) {
				return page, false
			}
			page.before.At = value
		case "before_call_id":
			if !webRTCClientID.MatchString(value) {
				return page, false
			}
			page.before.ID = value
		default:
			return page, false
		}
	}
	// 复合游标两个字段必须同时存在或同时为空，避免半游标导致分页顺序错位。
	return page, (page.before.At != "") == (page.before.ID != "")
}

// callHistoryEntry 表示返回给客户端的单条通话历史记录（含方向、音视频模式、终态结果与起止时间）。
type callHistoryEntry struct {
	ID           string  `json:"call_id"`
	Conversation int64   `json:"conversation_id"`
	Peer         int64   `json:"peer_id"`
	Direction    string  `json:"direction"`
	Mode         string  `json:"mode"`
	Outcome      string  `json:"outcome"`
	InvitedAt    string  `json:"invited_at"`
	AnsweredAt   *string `json:"answered_at"`
	EndedAt      string  `json:"ended_at"`
}

// callHistoryStore 定义通话历史分页读取所需的仓储接口。
type callHistoryStore interface {
	ReadCallHistory(context.Context, int64, callHistoryPage, callHistoryConfig) ([]callHistoryEntry, error)
}

// callHistoryRoute 处理 `GET /api/v2/calls/history`：
// 完成登录鉴权与游标解析后查询仓储（仓储多取 1 条），据此截断并生成 next_before 游标返回。
func callHistoryRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, cfg RefreshConfig) bool {
	if !cfg.callHistory.read || r.Method != http.MethodGet || r.URL.EscapedPath() != callHistoryPath {
		return false
	}
	w = chatReadResponseWriter{w, callHistoryPath}
	viewer, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	page, ok := parseCallHistoryPage(r.URL.RawQuery)
	if !ok {
		respond(w, 400, 40001, "通话记录分页参数错误", nil)
		return true
	}
	store, ok := repository.(callHistoryStore)
	if !ok {
		respond(w, 503, 50301, "通话记录暂不可用", nil)
		return true
	}
	hits, err := store.ReadCallHistory(r.Context(), viewer, page, cfg.callHistory)
	if err != nil {
		respond(w, 503, 50301, "通话记录暂不可用", nil)
		return true
	}
	// 仓储返回 limit+1 条时说明仍有下一页，截断尾部并用本页最后一条构造复合翻页游标。
	var next *callHistoryCursor
	if int64(len(hits)) > page.limit {
		hits = hits[:page.limit]
		last := hits[len(hits)-1]
		next = &callHistoryCursor{At: last.EndedAt, ID: last.ID}
	}
	if hits == nil {
		hits = []callHistoryEntry{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code": 200, "message": "success", "data": hits,
		"meta": map[string]any{"has_next": next != nil, "next_before": next},
	})
	return true
}
