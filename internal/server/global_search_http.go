package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// Only the explicitly selected frozen development snapshot exposes these routes.
const searchPreviewDigest = "547f05c11a14f0a4bdce4985f20672a84e591db469ac44b3da21a98faabb37ac"

func searchPreviewKey(get func(string) string) ([]byte, error) {
	if get("NEKO_GO_SEARCH_PREVIEW") == "" {
		return nil, nil
	}
	if get("NEKO_GO_SEARCH_PREVIEW") != searchPreviewDigest {
		return nil, errConfig
	}
	key, ok := searchDecode(get("SEARCH_CURSOR_KEY_B64URL"))
	if !ok || len(key) != 32 {
		return nil, errConfig
	}
	return key, nil
}

func searchHTTPError(w http.ResponseWriter, r *http.Request, status int) {
	msg := http.StatusText(status)
	code := status*100 + 1
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": true, "url": r.URL.EscapedPath(), "statusCode": status, "statusMessage": msg, "message": msg,
		"data": map[string]any{"code": code, "message": msg, "data": nil, "meta": nil}})
}

type searchSessionStatus interface {
	SearchSessionForbidden(context.Context, auth.Claims) (bool, error)
}

func searchIdentity(r *http.Request, codec *auth.TokenManager, repo SessionRepository, required bool) (int64, int) {
	cookie, cookieErr := r.Cookie("access_token")
	headers := r.Header.Values("Authorization")
	if cookieErr != nil {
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
	token := accessToken(r)
	if token == "" {
		return 0, 401
	}
	claims, err := codec.Verify(token, auth.Access)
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

func searchResource(method, path string) string {
	if method == http.MethodDelete && path == "/api/v2/users/me/search-history" {
		return "delete"
	}
	if method != http.MethodGet {
		return ""
	}
	switch path {
	case "/api/v2/search":
		return "search"
	case "/api/v2/search/suggestions":
		return "suggestions"
	case "/api/v2/search/trending":
		return "trending"
	case "/api/v2/users/me/search-history":
		return "history"
	}
	return ""
}

func globalSearchRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, config RefreshConfig) bool {
	resource := searchResource(r.Method, r.URL.EscapedPath())
	if len(config.searchPreview) == 0 || resource == "" {
		return false
	}
	viewer, status := searchIdentity(r, codec, repo, resource == "history" || resource == "delete")
	if status != 0 {
		searchHTTPError(w, r, status)
		return true
	}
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

func (q searchRequest) execute(ctx context.Context, sources searchSources, history searchHistory, events searchTrends, viewer int64) (any, *searchPosition, error) {
	switch q.resource {
	case "history", "delete":
		if history == nil {
			return nil, nil, errSessionStore
		}
		if q.resource == "delete" {
			count, err := history.DeleteSearchHistory(ctx, viewer, q.term, q.clear)
			return map[string]int64{"deleted": count}, nil, err
		}
		return q.historyPage(ctx, history, viewer)
	case "trending":
		if events == nil || sources == nil {
			return nil, nil, errSessionStore
		}
		data, err := q.trends(ctx, sources, events, viewer)
		return data, nil, err
	case "suggestions":
		if sources == nil {
			return nil, nil, errSessionStore
		}
		data, err := q.suggestions(ctx, sources, viewer)
		return data, nil, err
	}
	if sources == nil {
		return nil, nil, errSessionStore
	}
	data, next, public, err := q.search(ctx, sources, viewer)
	if err != nil || q.after != nil {
		return data, next, err
	}
	if viewer > 0 {
		if history == nil {
			return nil, nil, errSessionStore
		}
		if err := history.SaveSearch(ctx, viewer, q.term, q.display); err != nil {
			return nil, nil, err
		}
	}
	if events != nil && public != nil {
		_ = events.RecordSearchEvent(ctx, q.term, public.kind, public.id)
	}
	return data, next, nil
}

func (q searchRequest) historyPage(ctx context.Context, s searchHistory, viewer int64) (any, *searchPosition, error) {
	type entry struct {
		Query     string `json:"query"`
		UpdatedAt string `json:"updated_at"`
	}
	list := []entry{}
	stamp, key := "", ""
	if q.after != nil {
		stamp, key = q.after.stamp, q.after.term
	}
	var last searchPosition
	more := false
	err := s.VisitSearchHistory(ctx, viewer, stamp, key, q.limit+1, func(term, display, at string) {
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
