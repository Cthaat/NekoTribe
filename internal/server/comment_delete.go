// comment_delete.go 负责帖子评论的软删除接口处理与 Oracle 持久化实现。
// 核心流程：鉴权并解析评论 ID -> 校验评论归属与所属帖子可见性 -> 执行带权限守卫的软删除。
// 关键不变量：所有读写均附加未删除标记与 fn_can_view_post 权限约束，避免越权删除或泄露不可见帖子的评论状态。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// commentDeleteResult 表示评论删除仓储操作返回的业务结果枚举。
type commentDeleteResult uint8

const (
	// commentMissing 表示评论不存在、已删除或所属帖子对当前用户不可见。
	commentMissing commentDeleteResult = iota
	// commentNotOwner 表示评论存在且可见，但当前用户并非该评论作者。
	commentNotOwner
	// commentDeleted 表示评论已成功执行软删除。
	commentDeleted
)

// commentDeleteStore 定义评论删除的持久化能力接口，由 OracleSessions 实现。
type commentDeleteStore interface {
	DeletePostComment(context.Context, int64, int64) (commentDeleteResult, error)
}

// deletePostComment 处理删除帖子评论的 HTTP 请求，完成身份与参数校验后将仓储结果映射为标准状态码。
func deletePostComment(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, raw string) {
	// 复用互动鉴权逻辑，统一提取当前用户 ID 与合法的目标评论 ID。
	user, id, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return
	}
	store, ok := repository.(commentDeleteStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	result, err := store.DeletePostComment(r.Context(), user, id)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 将细粒度业务状态转换为对应的 HTTP/业务响应码。
	switch result {
	case commentMissing:
		respond(w, 404, 40401, "评论不存在", nil)
	case commentNotOwner:
		respond(w, 422, 42201, "只能删除自己的评论", nil)
	case commentDeleted:
		respond(w, 200, 200, "comment deleted", nil)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
}

// DeletePostComment 在 Oracle 中校验评论可见性与归属后执行条件软删除。
func (s OracleSessions) DeletePostComment(ctx context.Context, user, id int64) (commentDeleteResult, error) {
	// 先联查帖子表并通过 fn_can_view_post 过滤，将不可见帖子下的评论与不存在统一视为 commentMissing。
	const read = `SELECT c.user_id FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id WHERE c.comment_id=:comment_id AND c.is_deleted=0 AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,c.post_id)=1`
	var owner int64
	err := s.DB.QueryRowContext(ctx, read, sql.Named("comment_id", id), sql.Named("viewer_id", user)).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return commentMissing, nil
	}
	if err != nil {
		return commentMissing, errSessionStore
	}
	if owner != user {
		return commentNotOwner, nil
	}
	// 更新语句再次携带作者、未删除、可见性与帖子存在守卫，防止读写之间发生并发删除或权限变化。
	const update = `UPDATE n_comments c SET is_deleted=1 WHERE c.comment_id=:comment_id AND c.user_id=:user_id AND c.is_deleted=0 AND fn_can_view_post(:user_id,c.post_id)=1 AND EXISTS (SELECT 1 FROM n_posts p WHERE p.post_id=c.post_id AND p.is_deleted=0)`
	changed, err := s.execute(ctx, update, sql.Named("comment_id", id), sql.Named("user_id", user))
	if err != nil {
		return commentMissing, err
	}
	// 受影响行数为 0 说明并发期间评论已被删除或帖子不再满足可见条件。
	if changed == 0 {
		return commentMissing, nil
	}
	return commentDeleted, nil
}
