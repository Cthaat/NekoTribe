// 本文件实现帖子逻辑删除功能（deletePost HTTP 端点与 OracleSessions.DeletePost）。
// 通过先查询归属再执行带作者与未删除条件的 UPDATE，精确区分帖子不存在（404）、非作者越权（422）与删除成功（200）。
package server

import (
	"context"
	"database/sql"
	"errors"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"net/http"
)

// postDeleteResult 表示删帖操作的三态业务结果：不存在/已删、非作者本人、已逻辑删除。
type postDeleteResult uint8

const (
	postMissing postDeleteResult = iota
	postNotOwner
	postDeleted
)

// postDeleteStore 抽象帖子逻辑删除仓储能力。
type postDeleteStore interface {
	DeletePost(context.Context, int64, int64) (postDeleteResult, error)
}

// deletePost 处理 DELETE /api/v2/posts/{id} 请求：鉴权并校验路径 ID，按删帖结果返回 404/422/200/500。
func deletePost(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, raw string) {
	user, id, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return
	}
	store, ok := repository.(postDeleteStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	result, err := store.DeletePost(r.Context(), user, id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	switch result {
	case postMissing:
		respond(w, 404, 40401, "帖子不存在", nil)
	case postNotOwner:
		respond(w, 422, 42201, "只能删除自己的帖子", nil)
	case postDeleted:
		respond(w, 200, 200, "post deleted", nil)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
}

// DeletePost 先查询未删除帖子的 author_id 以判断归属，再执行条件化软删除（is_deleted=1）；
// 若并发重复删除导致受影响行数为 0，归类为 postMissing（404）。
func (s OracleSessions) DeletePost(ctx context.Context, user, id int64) (postDeleteResult, error) {
	const read = `SELECT author_id FROM n_posts WHERE post_id=:post_id AND is_deleted=0`
	var owner int64
	err := s.DB.QueryRowContext(ctx, read, sql.Named("post_id", id)).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return postMissing, nil
	}
	if err != nil {
		return postMissing, errSessionStore
	}
	if owner != user {
		return postNotOwner, nil
	}
	// 更新语句再次限定 author_id 与 is_deleted=0，保证并发删除下仅单次生效。
	const update = `UPDATE n_posts SET is_deleted=1 WHERE post_id=:post_id AND author_id=:user_id AND is_deleted=0`
	changed, err := s.execute(ctx, update, sql.Named("post_id", id), sql.Named("user_id", user))
	if err != nil {
		return postMissing, err
	}
	if changed == 0 {
		return postMissing, nil
	}
	if changed != 1 {
		return postMissing, errSessionStore
	}
	return postDeleted, nil
}
