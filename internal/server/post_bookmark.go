// 本文件实现帖子收藏与取消收藏（setPostBookmark / SetPostBookmark），
// 同时提供帖子互动类接口共用的登录态校验（interactionActor）、路径 ID 解析（interactionIdentity）及可见性查询辅助。
// 取消收藏时若收藏夹子表已部署，会在同一用户行锁事务内级联清理对应的收藏夹条目。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strconv"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// postBookmarkStore 抽象帖子收藏状态的幂等写入接口。
type postBookmarkStore interface {
	SetPostBookmark(context.Context, int64, int64, bool) (bool, error)
}

// interactionIdentity 为帖子互动端点统一完成登录鉴权与路径 ID 解析（校验为 JS 安全正整数 <= 2^53-1）。
func interactionIdentity(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, raw string) (int64, int64, bool) {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return 0, 0, false
	}
	decoded, err := url.PathUnescape(raw)
	if err != nil || !publicID.MatchString(decoded) {
		respond(w, 400, 40001, "id 参数错误", nil)
		return 0, 0, false
	}
	id, err := strconv.ParseInt(decoded, 10, 64)
	if err != nil || id > 9007199254740991 {
		respond(w, 400, 40001, "id 参数错误", nil)
		return 0, 0, false
	}
	return user, id, true
}

// interactionActor 校验请求携带的 Access Token 并通过 Touch 刷新活跃会话，同时附加 private, no-store 禁缓存头；
// 鉴权失败时直接写入 401 响应并返回 false。
func interactionActor(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) (int64, bool) {
	w.Header().Set("Cache-Control", "private, no-store")
	token := accessToken(r)
	if token == "" {
		respond(w, 401, 40101, "请先登录", nil)
		return 0, false
	}
	claims, err := codec.Verify(token, auth.Access)
	if err != nil {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return 0, false
	}
	if n, err := repository.Touch(r.Context(), claims); err != nil || n != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return 0, false
	}
	return claims.UserID, true
}

// setPostBookmark 处理帖子收藏（POST）与取消收藏（DELETE）请求，
// 根据数据库可见性与收藏夹 Schema 状态返回 200/404/503/500。
func setPostBookmark(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, raw string) {
	viewer, id, valid := interactionIdentity(w, r, codec, repository, raw)
	if !valid {
		return
	}
	store, ok := repository.(postBookmarkStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	saved := r.Method == http.MethodPost
	visible, err := store.SetPostBookmark(r.Context(), viewer, id, saved)
	if errors.Is(err, errBookmarkSchema) {
		bookmarkJSONWriter{w, r.URL.EscapedPath()}.writeError(503, 50301, "收藏夹暂不可用")
		return
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !visible {
		respond(w, 404, 40401, "帖子不存在", nil)
		return
	}
	respond(w, 200, 200, "success", struct {
		PostID int64 `json:"post_id"`
		Saved  bool  `json:"is_bookmarked"`
	}{id, saved})
}

// 帖子可见性判断（含数据库策略函数 fn_can_view_post）、幂等收藏写入与按可见性守卫的删除 SQL。
const bookmarkVisibilitySQL = `SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:user_id,p.post_id)=1`
const insertBookmarkSQL = `INSERT INTO n_post_bookmarks (post_id,user_id) SELECT :post_id,:user_id FROM dual WHERE fn_can_view_post(:user_id,:post_id)=1 AND NOT EXISTS (SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id)`
const deleteBookmarkSQL = `DELETE FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id AND fn_can_view_post(:user_id,:post_id)=1`

// bookmarkVisible 检查指定帖子对当前浏览者是否未删除且可见（复用于收藏、评论与引用帖校验）。
func (s OracleSessions) bookmarkVisible(ctx context.Context, viewer, id int64) (bool, error) {
	return bookmarkVisible(ctx, s.DB, viewer, id)
}

// bookmarkVisible 在任意查询器（连接池或事务）上执行帖子可见性校验。
func bookmarkVisible(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, viewer, id int64) (bool, error) {
	var found int64
	err := q.QueryRowContext(ctx, bookmarkVisibilitySQL, sql.Named("post_id", id), sql.Named("user_id", viewer)).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errSessionStore
	}
	return true, nil
}

// lockBookmarkOwner 锁定当前操作者用户行，用于串行化同一用户的收藏与收藏夹变更，避免并发脏写。
func lockBookmarkOwner(ctx context.Context, tx *sql.Tx, viewer int64) error {
	var locked int64
	if err := tx.QueryRowContext(ctx, lockLoginUserSQL, sql.Named("user_id", viewer)).Scan(&locked); err != nil {
		return errSessionStore
	}
	return nil
}

// SetPostBookmark 在单事务内以用户行锁串行化执行收藏或取消收藏：
// 写前写后两次核验帖子可见性以防范并发删帖/拉黑竞态；取消收藏且收藏夹表已存在时级联清理收藏夹关联条目。
func (s OracleSessions) SetPostBookmark(ctx context.Context, viewer, id int64, saved bool) (bool, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, errSessionStore
	}
	defer tx.Rollback()
	if err := lockBookmarkOwner(ctx, tx, viewer); err != nil {
		return false, err
	}
	visible, err := bookmarkVisible(ctx, tx, viewer, id)
	if err != nil || !visible {
		return visible, err
	}
	post, user := sql.Named("post_id", id), sql.Named("user_id", viewer)
	query := insertBookmarkSQL
	if !saved {
		query = deleteBookmarkSQL
		// 若收藏夹扩展表存在，先确认其结构就绪并移除该用户下对应帖子的所有收藏夹归属记录。
		absent, err := bookmarkSchemaAbsent(ctx, tx)
		if err != nil {
			return false, err
		}
		if !absent {
			if err := bookmarkSchemaReady(ctx, tx); err != nil {
				return false, err
			}
			const removeItems = `DELETE FROM n_bookmark_collection_items WHERE post_id=:post_id AND owner_id=:user_id`
			if _, err := tx.ExecContext(ctx, removeItems, post, user); err != nil {
				return false, errBookmarkSchema
			}
		}
	}
	if _, err := postTxExecute(ctx, tx, query, post, user); err != nil {
		return false, err
	}
	// 提交前二次复核可见性，防止写入窗口期间帖子被删除或作者拉黑导致返回误导状态。
	visible, err = bookmarkVisible(ctx, tx, viewer, id)
	if err != nil || !visible {
		return visible, err
	}
	if tx.Commit() != nil {
		return false, errSessionStore
	}
	return true, nil
}
