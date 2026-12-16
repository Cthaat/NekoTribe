// 本文件实现用户搜索与推荐发现列表的 Oracle 查询和统一 HTTP 处理器。
// 核心流程：启动期加载 UserDiscoverySQL 契约语句；请求期鉴权并解析分页、排序、认证筛选或推荐上限参数，查询公开用户并规范化头像 URL 后返回响应。
// 关键不变量：推荐条数上限钳制在 50；搜索关键词沿用 JS 空白裁剪与无区域小写化，确保与前端/Node 后端匹配语义一致。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// userDiscoverySQL 在启动时反序列化用户搜索与推荐契约 SQL，契约异常则直接 panic。
var userDiscoverySQL = func() map[string]string {
	var statements map[string]string
	if err := json.Unmarshal(contracts.UserDiscoverySQL, &statements); err != nil {
		panic("invalid user discovery SQL contract")
	}
	return statements
}()

// userSearch 封装用户搜索的分页区间、模糊匹配模板、排序模式与认证用户过滤开关。
type userSearch struct {
	page          SessionPage
	pattern, sort string
	verified      int
}

// userDiscoveryStore 抽象用户搜索与推荐查询的仓储接口。
type userDiscoveryStore interface {
	SearchUsers(context.Context, int64, userSearch) ([]PublicUser, int64, error)
	RecommendUsers(context.Context, int64, float64) ([]PublicUser, error)
}

// SearchUsers 按条件分页检索公开用户并返回匹配总数。
func (s OracleSessions) SearchUsers(ctx context.Context, viewer int64, query userSearch) ([]PublicUser, int64, error) {
	return s.queryDiscoveryUsers(ctx, "search", sql.Named("viewer_id", viewer),
		sql.Named("pattern", query.pattern), sql.Named("sort_mode", query.sort), sql.Named("verified_only", query.verified),
		sql.Named("start_row", query.page.Start), sql.Named("end_row", query.page.End))
}

// RecommendUsers 按条数上限为当前查看者查询推荐关注用户列表。
func (s OracleSessions) RecommendUsers(ctx context.Context, viewer int64, limit float64) ([]PublicUser, error) {
	list, _, err := s.queryDiscoveryUsers(ctx, "recommendations", sql.Named("viewer_id", viewer), sql.Named("row_limit", limit))
	return list, err
}

// queryDiscoveryUsers 执行指定的用户发现 SQL 契约，扫描公开用户及分页总数并忽略 UserID 为 0 的计数占位行。
func (s OracleSessions) queryDiscoveryUsers(ctx context.Context, statement string, args ...any) ([]PublicUser, int64, error) {
	rows, err := s.DB.QueryContext(ctx, userDiscoverySQL[statement], args...)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()
	people := []PublicUser{}
	var total int64
	for rows.Next() {
		user, err := scanPublicUser(rows, &total)
		if err != nil {
			return nil, 0, errSessionStore
		}
		if user.UserID > 0 {
			people = append(people, user)
		}
	}
	if rows.Err() != nil {
		return nil, 0, errSessionStore
	}
	return people, total, nil
}

// listUserDiscovery 统一处理用户搜索（recommended=false）与用户推荐（recommended=true）路由：
// 校验登录态、解析参数、执行查询、批量规范化头像 URL，并按模式分别输出分页或限额列表响应。
func listUserDiscovery(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, recommended bool) {
	viewer, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return
	}
	store, ok := repository.(userDiscoveryStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	params := parseSessionQuery(r.URL.RawQuery)
	page := sessionPagination(params)
	// 推荐接口单次最多返回 50 条，防止客户端传入过大 limit。
	limit := math.Min(sessionQueryNumber(params, "limit", 10), 50)
	var users []PublicUser
	var total int64
	var err error
	if recommended {
		users, err = store.RecommendUsers(r.Context(), viewer, limit)
	} else {
		// 非白名单排序值统一收敛到默认的热度排序 popular。
		sort := listQueryString(params, "sort", "popular")
		if sort != "oldest" && sort != "newest" {
			sort = "popular"
		}
		verified := 0
		if listQueryString(params, "verified", "") == "true" {
			verified = 1
		}
		text := cases.Lower(language.Und).String(strings.TrimFunc(listQueryString(params, "q", ""), jsTrimSpace))
		users, total, err = store.SearchUsers(r.Context(), viewer, userSearch{page: page, pattern: "%" + text + "%", sort: sort, verified: verified})
	}
	// 将相对存储路径统一转换为对外可访问的头像 URL。
	if err == nil {
		for i := range users {
			users[i].AvatarURL, err = normalizeAvatarURL(config.Storage, users[i].AvatarURL)
			if err != nil {
				break
			}
		}
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !recommended {
		writeRelationshipPage(w, users, total, page)
		return
	}
	// 保证推荐结果为空时编码为 JSON 空数组 [] 而非 null。
	if users == nil {
		users = []PublicUser{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "success", "data": users, "meta": map[string]any{"limit": limit}})
}
