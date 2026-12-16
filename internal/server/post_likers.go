// 本文件实现帖子点赞用户列表的查询仓储与 HTTP 处理函数。
// 通过 contracts.PostLikersSQL 契约 SQL 同时校验帖子可见性、统计总点赞数并按页拉取点赞者公开资料。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// postLikersSQL 在启动阶段加载点赞者列表分页 SQL 契约，缺失时 panic 阻断启动。
var postLikersSQL = func() string {
	var statements struct{ List string }
	if err := json.Unmarshal(contracts.PostLikersSQL, &statements); err != nil || statements.List == "" {
		panic("invalid post likers SQL contract")
	}
	return statements.List
}()

// postLikersStore 定义帖子点赞用户列表的只读查询接口。
type postLikersStore interface {
	ListPostLikers(context.Context, int64, int64, SessionPage) ([]PublicUser, int64, bool, error)
}

// ListPostLikers 分页查询可见帖子的点赞用户列表与总点赞数。
// 契约 SQL 对可见帖子至少返回 1 行（无点赞时以空用户占位），借此用 found 区分“帖子不可见/不存在”与“空列表”。
func (s OracleSessions) ListPostLikers(ctx context.Context, viewer, id int64, page SessionPage) ([]PublicUser, int64, bool, error) {
	rows, err := s.DB.QueryContext(ctx, postLikersSQL, sql.Named("post_id", id), sql.Named("viewer_id", viewer),
		sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	if err != nil {
		return nil, 0, false, errSessionStore
	}
	defer rows.Close()
	var found bool
	var total int64
	users := []PublicUser{}
	for rows.Next() {
		found = true
		user, err := scanPublicUser(rows, &total)
		if err != nil {
			return nil, 0, false, errSessionStore
		}
		// 过滤零点赞时由左连接产生的占位空行（user_id 为 0）。
		if user.UserID > 0 {
			users = append(users, user)
		}
	}
	if rows.Err() != nil {
		return nil, 0, false, errSessionStore
	}
	return users, total, found, nil
}

// getPostLikers 处理点赞者列表 GET 请求：完成鉴权与帖子 ID 校验后拉取分页数据、规范化头像 URL 并输出关系分页响应。
func getPostLikers(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, raw string) {
	viewer, id, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return
	}
	store, ok := repository.(postLikersStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	page := sessionPagination(parseSessionQuery(r.URL.RawQuery))
	users, total, found, err := store.ListPostLikers(r.Context(), viewer, id, page)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "帖子不存在", nil)
		return
	}
	for i := range users {
		users[i].AvatarURL, err = normalizeAvatarURL(config.Storage, users[i].AvatarURL)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
	}
	writeRelationshipPage(w, users, total, page)
}
