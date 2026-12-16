// home_feed.go 负责加载首页动态 SQL 契约，并提供群组动态信息流（GET /api/v2/feed/groups）的仓储查询与路由处理。
// 核心流程：启动时解析 contracts.HomeFeed 校验契约非空；请求到来后分页拉取群组帖子基础行，再逐条水合媒体、投票及 Markdown 扩展数据。
// 关键不变量：外层查询必须显式以 SELECT 开头以兼容 Oracle 驱动语句分类，且返回前需校验权限标记 allowed == 1。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// homeFeedDefinition 映射 contracts.HomeFeed 契约 JSON，保存首页推荐与群组动态三条 SQL 模板。
type homeFeedDefinition struct {
	RecommendationRecency string `json:"recommendationRecency"`
	RecommendationScore   string `json:"recommendationScore"`
	GroupActivity         string `json:"groupActivity"`
}

// homeFeed 在包初始化阶段解析并强制校验首页动态契约，契约损坏或缺项时立即 panic 阻断启动。
var homeFeed = func() homeFeedDefinition {
	var definition homeFeedDefinition
	if json.Unmarshal(contracts.HomeFeed, &definition) != nil || definition.RecommendationScore == "" ||
		definition.RecommendationRecency == "" || definition.GroupActivity == "" {
		panic("invalid home feed contract")
	}
	return definition
}()

// groupActivityPost 在标准群组帖子结构基础上附加所属群组名称，用于首页群组动态列表返回。
type groupActivityPost struct {
	groupPost
	GroupName string `json:"group_name"`
}

// groupActivityStore 定义首页群组动态分页查询的仓储契约，解耦 HTTP 路由与 Oracle 实现。
type groupActivityStore interface {
	ListGroupActivity(context.Context, int64, SessionPage, StorageURLPolicy) ([]groupActivityPost, int64, error)
}

// ListGroupActivity 查询指定用户可见的群组动态分页列表及总条数，并对命中的帖子完成关联字段水合。
func (s OracleSessions) ListGroupActivity(ctx context.Context, viewer int64, page SessionPage, storage StorageURLPolicy) ([]groupActivityPost, int64, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer conn.Close()
	// The Oracle driver classifies statements by their first keyword.
	// 外层显式包一层 SELECT 并按创建时间与 post_id 倒序排列，确保分页顺序稳定且被驱动识别为查询语句。
	query := "SELECT * FROM (" + homeFeed.GroupActivity + ") ORDER BY created_at DESC, post_id DESC"
	rows, err := conn.QueryContext(ctx, query, sql.Named("viewer_id", viewer),
		sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()
	type entry struct {
		row  groupPostRow
		name sql.NullString
	}
	var entries []entry
	var allowed, total int64
	for rows.Next() {
		var v entry
		// 除通用帖子列外，额外扫描所属群组名称；空结果页仍可能返回仅含 allowed/total 的占位行，因此仅收集有效 post_id。
		scanner := scannerWithExtra{row: rows, extra: []any{&v.name}}
		if err := v.row.scan(scanner, &allowed, &total); err != nil {
			return nil, 0, errSessionStore
		}
		if v.row.id.Valid {
			entries = append(entries, v)
		}
	}
	// 确认结果集迭代与关闭无异常，且契约 SQL 返回的访问允许标记为 1。
	if rows.Err() != nil || rows.Close() != nil || allowed != 1 {
		return nil, 0, errSessionStore
	}
	// 复用同一数据库连接，逐条水合帖子基础关联信息（媒体/作者）及投票、Markdown 等扩展内容。
	items := make([]groupActivityPost, 0, len(entries))
	for _, entry := range entries {
		post, err := hydrateGroupPost(ctx, conn, viewer, entry.row, storage)
		if err != nil {
			return nil, 0, err
		}
		if err := hydrateGroupPostExtras(ctx, conn, viewer, &post); err != nil {
			return nil, 0, err
		}
		items = append(items, groupActivityPost{groupPost: post, GroupName: entry.name.String})
	}
	return items, total, nil
}

// groupActivityRoute 处理 GET /api/v2/feed/groups 请求，完成鉴权、分页查询、扩展模块降级错误映射与元信息封装。
func groupActivityRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, storage StorageURLPolicy) bool {
	if r.Method != http.MethodGet || r.URL.EscapedPath() != "/api/v2/feed/groups" {
		return false
	}
	// 鉴权并解析当前登录浏览者 ID，失败时 interactionActor 已直接写回响应。
	viewer, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return true
	}
	store, ok := repo.(groupActivityStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	page := sessionPagination(parseSessionQuery(r.URL.RawQuery))
	items, total, err := store.ListGroupActivity(r.Context(), viewer, page, storage)
	// 投票或 Markdown 子模块不可用时按各自约定状态码透传降级错误，其余异常归口为 500。
	switch {
	case errors.Is(err, errPostPollUnavailable):
		failure := postPollFailure(err)
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
	case errors.Is(err, errPostMarkdownUnavailable):
		failure := postMarkdownFailure(err)
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		meta := map[string]any{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "success", "data": items, "meta": meta})
	}
	return true
}
