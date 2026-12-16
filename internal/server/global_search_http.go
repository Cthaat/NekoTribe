// 本文件实现全局搜索预览功能群（综合搜索、搜索建议、热搜榜及个人搜索历史读写/删除）的 HTTP 路由与流程编排。
// 负责特性开关校验、访客/登录态鉴权（区分 401 与 403）、参数与签名游标解析，以及搜索成功后的历史与热搜上报。
// 上游对接主 HTTP 分发器，下游协调 Oracle 搜索源/历史仓储与 Redis 热搜统计服务。
package server

import (
	"cmp"
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// Only the explicitly selected frozen development snapshot exposes these routes.
const searchPreviewDigest = "547f05c11a14f0a4bdce4985f20672a84e591db469ac44b3da21a98faabb37ac"

// searchPreviewKey 根据环境变量决定是否启用全局搜索预览路由，并解码校验 32 字节 HMAC 游标密钥。
func searchPreviewKey(get func(string) string) ([]byte, error) {
	switch get("NEKO_GO_SEARCH_PREVIEW") {
	case "0", "false":
		return nil, nil
	case "":
		if get("SEARCH_CURSOR_KEY_B64URL") == "" {
			return nil, nil
		}
	case "1", "true", searchPreviewDigest:
	default:
		return nil, errConfig
	}
	key, ok := searchDecode(get("SEARCH_CURSOR_KEY_B64URL"))
	if !ok || len(key) != 32 {
		return nil, errConfig
	}
	return key, nil
}

// searchHTTPError 输出符合全局搜索预览契约的嵌套错误 JSON 结构。
func searchHTTPError(w http.ResponseWriter, r *http.Request, status int) {
	msg := http.StatusText(status)
	code := status*100 + 1
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": true, "url": r.URL.EscapedPath(), "statusCode": status, "statusMessage": msg, "message": msg,
		"data": map[string]any{"code": code, "message": msg, "data": nil, "meta": nil}})
}

// searchSessionStatus 用于在会话 Touch 失败时进一步区分“账号被封禁/停用（403）”与“令牌失效（401）”。
type searchSessionStatus interface {
	SearchSessionForbidden(context.Context, auth.Claims) (bool, error)
}

// searchIdentity 解析并校验访问令牌：required 为 false 时仅在完全未传凭证情况下放行访客（返回 userID=0, status=0）；
// 若显式携带格式异常或已失效凭证则返回 401，账号被禁用时返回 403，存储故障返回 503。
func searchIdentity(r *http.Request, codec *auth.TokenManager, repo SessionRepository, required bool) (int64, int) {
	cookie, cookieErr := r.Cookie("access_token")
	headers := r.Header.Values("Authorization")
	if cookieErr != nil {
		// r.Cookie 读取失败时仍需排查原始 Cookie 头中是否携带了畸形的 access_token 字段，避免静默降级为访客。
		for _, raw := range r.Header.Values("Cookie") {
			for part := range strings.SplitSeq(raw, ";") {
				name, _, _ := strings.Cut(strings.TrimSpace(part), "=")
				if name == "access_token" {
					return 0, 401
				}
			}
		}
		if len(headers) == 0 && !required {
			return 0, 0
		}
		if len(headers) != 1 || !bearerPrefix.MatchString(headers[0]) {
			return 0, 401
		}
	} else if cookie.Value == "" {
		return 0, 401
	}
	claims, err := codec.Verify(accessToken(r), auth.Access)
	if err != nil {
		return 0, 401
	}
	n, err := repo.Touch(r.Context(), claims)
	if err != nil {
		return 0, 503
	}
	if n == 1 {
		return claims.UserID, 0
	}
	// Touch 未命中活跃会话时，排查是否为合法存活会话但账号处于停用/封禁状态，以返回更精确的 403。
	if store, ok := repo.(searchSessionStatus); ok {
		forbidden, err := store.SearchSessionForbidden(r.Context(), claims)
		if err != nil {
			return 0, 503
		}
		if forbidden {
			return 0, 403
		}
	}
	return 0, 401
}

// searchResources 映射全局搜索预览支持的 HTTP 方法+路径到内部资源标识。
var searchResources = map[string]string{
	"GET /api/v2/search":                     "search",
	"GET /api/v2/search/suggestions":         "suggestions",
	"GET /api/v2/search/trending":            "trending",
	"GET /api/v2/users/me/search-history":    "history",
	"DELETE /api/v2/users/me/search-history": "delete",
}

// globalSearchRoute 接管所有全局搜索预览端点；未开启预览密钥或路径不匹配时返回 false 交由后续路由处理。
func globalSearchRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, config RefreshConfig) bool {
	resource := searchResources[r.Method+" "+r.URL.EscapedPath()]
	if len(config.searchPreview) == 0 || resource == "" {
		return false
	}
	viewer, status := searchIdentity(r, codec, repo, resource == "history" || resource == "delete")
	if status != 0 {
		searchHTTPError(w, r, status)
		return true
	}
	// 将查看者身份编码进游标绑定字段，防止访客与不同登录用户之间跨身份复用分页游标。
	binding := "guest"
	if viewer > 0 {
		binding = strconv.FormatInt(viewer, 10)
	}
	q, err := parseGlobalSearch(resource, r.URL.RawQuery, binding, config.searchPreview)
	if err != nil {
		searchHTTPError(w, r, 400)
		return true
	}
	sources, _ := repo.(searchSources)
	history, _ := repo.(searchHistory)
	events, _ := config.Admission.(searchTrends)
	data, next, err := q.execute(r.Context(), sources, history, events, viewer)
	if err != nil {
		searchHTTPError(w, r, 503)
		return true
	}
	var meta any
	if resource == "search" || resource == "history" {
		var cursor *string
		if next != nil {
			s := q.cursor(*next, config.searchPreview)
			cursor = &s
		}
		meta = map[string]any{"limit": q.limit, "next_cursor": cursor}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "success", "data": data, "meta": meta})
	return true
}

// execute 按搜索资源类型分发具体查询，并在综合搜索首页成功后副作用写入用户搜索历史与公开热搜事件。
func (q searchRequest) execute(ctx context.Context, sources searchSources, history searchHistory, events searchTrends, viewer int64) (any, *searchPosition, error) {
	historyRoute := q.resource == "history" || q.resource == "delete"
	recordHistory := q.resource == "search" && q.after == nil && viewer > 0
	// 在真正执行查询前一次性核验所需存储实现是否已注入，避免半途失败。
	if (historyRoute || recordHistory) && history == nil || !historyRoute && sources == nil || q.resource == "trending" && events == nil {
		return nil, nil, errSessionStore
	}
	switch q.resource {
	case "history":
		return q.historyPage(ctx, history, viewer)
	case "delete":
		count, err := history.DeleteSearchHistory(ctx, viewer, q.term, q.clear)
		return map[string]int64{"deleted": count}, nil, err
	case "trending":
		// 热搜排行聚合前，按当前查看者权限回查每个来源实体是否仍然公开且可见。
		data, err := events.RankSearchTerms(ctx, q.window, q.limit, func(kind, id string) (func(string) bool, error) {
			return searchSourceMatcher(ctx, sources, viewer, kind, id)
		})
		return data, nil, err
	case "suggestions":
		data, err := q.suggestions(ctx, sources, viewer)
		return data, nil, err
	}
	data, next, public, err := q.search(ctx, sources, viewer)
	if err != nil || q.after != nil {
		return data, next, err
	}
	if recordHistory {
		if err := history.SaveSearch(ctx, viewer, q.term, q.display); err != nil {
			return nil, nil, err
		}
	}
	// 仅当本次搜索命中了至少一条可公开访问的实体时才记录热搜事件，且上报失败不阻断主搜索响应。
	if events != nil && public != nil {
		_ = events.RecordSearchEvent(ctx, q.term, public.kind, public.id)
	}
	return data, next, nil
}

// historyPage 使用 limit+1 探路读取单页搜索历史，并在存在后续记录时返回当前页末条位置作为下一页游标。
func (q searchRequest) historyPage(ctx context.Context, s searchHistory, viewer int64) (any, *searchPosition, error) {
	type entry struct {
		Query     string `json:"query"`
		UpdatedAt string `json:"updated_at"`
	}
	list := []entry{}
	after := cmp.Or(q.after, &searchPosition{})
	var last searchPosition
	more := false
	err := s.VisitSearchHistory(ctx, viewer, after.stamp, after.term, q.limit+1, func(term, display, at string) {
		if len(list) == q.limit {
			more = true
			return
		}
		list = append(list, entry{display, at})
		last = searchPosition{stamp: at, term: term}
	})
	if more {
		return list, &last, err
	}
	return list, nil, err
}
