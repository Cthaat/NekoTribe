// 本文件实现发表帖子评论的 Oracle 仓储写入逻辑（CreatePostComment）。
// 核心步骤：校验目标帖子与父评论可见性并推导 root_comment_id -> 在事务内检查发帖/评论权限并执行条件化 INSERT ->
// 当并发删帖/删父评论导致 0 行受影响时精确区分失败原因 -> 从视图 v_post_comment_list_item 回读新评论记录。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// 评论创建阶段用于区分 404 原因的哨兵错误：目标帖子不可见、父评论不可见、新建评论回读不可见。
var (
	errCommentPostUnavailable   = errors.New("post unavailable")
	errCommentParentUnavailable = errors.New("parent comment unavailable")
	errCommentUnavailable       = errors.New("comment unavailable")
)

// 父评论作用域过滤、根评论 ID 推导、带并发守卫的条件插入以及创建后视图回读 SQL。
const replyParentScopeSQL = visibleCommentScopeSQL + ` AND c.post_id=:post_id AND c.comment_id=:parent_comment_id`
const replyRootSQL = `SELECT NVL(c.root_comment_id,c.comment_id)` + replyParentScopeSQL
const insertCommentSQL = `INSERT INTO n_comments (comment_id,post_id,user_id,parent_comment_id,root_comment_id,content)
SELECT :comment_id,:post_id,:viewer_id,:parent_comment_id,:root_comment_id,:content FROM dual
WHERE fn_can_view_post(:viewer_id,:post_id)=1
  AND EXISTS (SELECT 1 FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0)
  AND (:parent_comment_id IS NULL OR EXISTS (SELECT 1` + replyParentScopeSQL + `))`
const createdCommentSQL = `SELECT c.comment_id,c.post_id,c.user_id,c.parent_comment_id,c.root_comment_id,DBMS_LOB.SUBSTR(c.content,4000,1),c.created_at,c.updated_at,c.likes_count,c.replies_count,0 AS is_liked FROM v_post_comment_list_item c WHERE c.comment_id=:comment_id AND c.post_id=:post_id AND c.user_id=:viewer_id AND fn_can_view_post(:viewer_id,c.post_id)=1`

// CreatePostComment 独立提交评论写入事务（后续回读与通知派发在事务外进行）：
// 顶级评论将 root_comment_id 设为自身 ID，回复评论继承父评论的 root_comment_id（或其自身 ID）。
// CreatePostComment commits the insert independently of later reads and notification delivery.
func (s OracleSessions) CreatePostComment(ctx context.Context, user, post int64, content string, parent *int64) (PostComment, error) {
	visible, err := s.bookmarkVisible(ctx, user, post)
	if err != nil {
		return PostComment{}, err
	}
	if !visible {
		return PostComment{}, errCommentPostUnavailable
	}
	var id int64
	if err = s.DB.QueryRowContext(ctx, `SELECT seq_comment_id.NEXTVAL FROM dual`).Scan(&id); err != nil {
		return PostComment{}, errSessionStore
	}
	root := id
	if parent != nil {
		// 校验父评论归属当前帖子且对当前用户可见，并解析楼层所属的根评论 ID。
		err = s.DB.QueryRowContext(ctx, replyRootSQL, sql.Named("parent_comment_id", *parent), sql.Named("post_id", post), sql.Named("viewer_id", user)).Scan(&root)
		if errors.Is(err, sql.ErrNoRows) {
			return PostComment{}, errCommentParentUnavailable
		}
		if err != nil {
			return PostComment{}, errSessionStore
		}
	}
	// 在同一事务内核验用户发言/发布权限并执行带可见性守卫的条件插入。
	changed, err := statementTransaction(ctx, s.DB, func(tx *sql.Tx) (int64, error) {
		if err := checkPublishAccess(ctx, tx, user); err != nil {
			return 0, err
		}
		return postTxExecute(ctx, tx, insertCommentSQL, sql.Named("comment_id", id), sql.Named("post_id", post), sql.Named("viewer_id", user), sql.Named("parent_comment_id", parent), sql.Named("root_comment_id", root), sql.Named("content", content))
	})
	if err != nil {
		return PostComment{}, err
	}
	// 条件插入返回 0 行说明在并发窗口内帖子或父评论失效，二次复核帖子可见性以返回准确的 404 错误类型。
	if changed == 0 {
		visible, err = s.bookmarkVisible(ctx, user, post)
		if err != nil {
			return PostComment{}, err
		}
		if !visible {
			return PostComment{}, errCommentPostUnavailable
		}
		if parent != nil {
			return PostComment{}, errCommentParentUnavailable
		}
		return PostComment{}, errCommentPostUnavailable
	}
	// 从评论列表视图回读数据库填充的时间戳与计数字段。
	item, err := scanPostComment(s.DB.QueryRowContext(ctx, createdCommentSQL, sql.Named("comment_id", id), sql.Named("post_id", post), sql.Named("viewer_id", user)))
	if errors.Is(err, sql.ErrNoRows) {
		return PostComment{}, errCommentUnavailable
	}
	if err != nil {
		return PostComment{}, errSessionStore
	}
	return item, nil
}
