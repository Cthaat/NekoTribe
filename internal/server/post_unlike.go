// 本文件实现帖子取消点赞的 HTTP 处理函数与 Oracle 幂等删除逻辑。
// 取消点赞会校验帖子可见性（不可见/不存在统一返回 404），并回读统计表返回最新点赞数。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// postUnlikeStore 定义取消点赞的仓储抽象接口。
type postUnlikeStore interface {
	RemovePostLike(context.Context, int64, int64) (float64, bool, error)
}

// removePostLike 处理 DELETE 点赞请求：完成鉴权与帖子 ID 校验后幂等移除点赞并返回最新点赞总数。
func removePostLike(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, raw string) {
	viewer, id, valid := interactionIdentity(w, r, codec, repository, raw)
	if !valid {
		return
	}
	store, ok := repository.(postUnlikeStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	count, visible, err := store.RemovePostLike(r.Context(), viewer, id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !visible {
		respond(w, 404, 40401, "帖子不存在", nil)
		return
	}
	respond(w, 200, 200, "success", struct {
		PostID int64   `json:"post_id"`
		Liked  bool    `json:"is_liked"`
		Count  float64 `json:"likes_count"`
	}{id, false, count})
}

// deletePostLikeSQL 在删除点赞的同时复用 fn_can_view_post 守卫可见性；postLikeCountSQL 同时被点赞接口复用。
const deletePostLikeSQL = `DELETE FROM n_post_likes WHERE post_id=:post_id AND user_id=:user_id AND fn_can_view_post(:user_id,:post_id)=1`
const postLikeCountSQL = `SELECT likes_count FROM n_post_stats WHERE post_id=:post_id`

// RemovePostLike 幂等删除用户对帖子的点赞记录，返回最新点赞总数及帖子是否可见。
func (s OracleSessions) RemovePostLike(ctx context.Context, viewer, id int64) (float64, bool, error) {
	visible, err := s.bookmarkVisible(ctx, viewer, id)
	if err != nil || !visible {
		return 0, visible, err
	}
	changed, err := s.execute(ctx, deletePostLikeSQL, sql.Named("post_id", id), sql.Named("user_id", viewer))
	if err != nil {
		return 0, false, err
	}
	// 删除 0 行可能是原本未点赞，也可能是帖子并发不可见，需复核可见性以决定返回 200 还是 404。
	if changed == 0 {
		visible, err = s.bookmarkVisible(ctx, viewer, id)
		if err != nil || !visible {
			return 0, visible, err
		}
	}
	var count sql.NullFloat64
	err = s.DB.QueryRowContext(ctx, postLikeCountSQL, sql.Named("post_id", id)).Scan(&count)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, true, nil
	}
	if err != nil {
		return 0, false, errSessionStore
	}
	return count.Float64, true, nil
}
