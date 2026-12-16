// comment_like.go 负责帖子评论点赞/取消点赞的 HTTP 处理、Oracle 幂等读写与点赞通知落库推送。
// 核心流程：鉴权与目标解析 -> 按 HTTP 方法幂等变更点赞记录并回读计数 -> 仅在新产生点赞时生成通知并尝试实时推送。
// 关键不变量：可见性同时要求帖子/评论未删、双方作者激活、通过帖子权限校验且无双向拉黑；通知实时推送失败仅打日志，不影响主响应。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"log"
	"net/http"
)

// commentLikeStore 定义评论点赞所需的仓储能力，包括点赞状态变更、通知落库准备与通知详情回读。
type commentLikeStore interface {
	SetCommentLike(context.Context, int64, int64, bool) (float64, bool, bool, error)
	PrepareCommentLikeNotification(context.Context, int64, int64) (int64, *notificationStored, error)
	NotificationByID(context.Context, int64, int64) (NotificationItem, bool, error)
}

// setCommentLike 处理评论点赞（POST）与取消点赞（DELETE）请求，并在首次点赞时触发通知投递。
func setCommentLike(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, raw string) {
	user, id, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return
	}
	store, ok := repository.(commentLikeStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// POST 表示点赞，其余路由允许方法（DELETE）表示取消点赞。
	liked := r.Method == http.MethodPost
	count, inserted, visible, err := store.SetCommentLike(r.Context(), user, id, liked)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !visible {
		respond(w, 404, 40401, "评论不存在", nil)
		return
	}
	// 仅在本次确实新插入点赞记录时发送通知，避免重复点击点赞导致通知风暴。
	if inserted {
		recipient, stored, err := store.PrepareCommentLikeNotification(r.Context(), user, id)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		if stored != nil {
			// 回读刚创建的通知并水合展示字段，再按用户推送偏好尝试发布实时事件。
			item, found, err := store.NotificationByID(r.Context(), recipient, stored.ID)
			if err != nil {
				respond(w, 500, 50001, "服务器内部错误", nil)
				return
			}
			if found {
				if hydrateNotification(r.Context(), repository, recipient, &item, config.Storage) != nil {
					respond(w, 500, 50001, "服务器内部错误", nil)
					return
				}
				// 实时通道不可用或发布失败时仅记录告警，不阻断已经成功的点赞业务响应。
				if stored.PushEnabled && (config.NotificationPublisher == nil || config.NotificationPublisher.Publish(r.Context(), recipient, "notification_created", map[string]any{"notification": item, "notification_type": "like"}) != nil) {
					log.Print("notification delivery unavailable")
				}
			}
		}
	}
	respond(w, 200, 200, "success", struct {
		ID    int64   `json:"comment_id"`
		Liked bool    `json:"is_liked"`
		Count float64 `json:"likes_count"`
	}{id, liked, count})
}

// visibleCommentScopeSQL 统一定义评论对观察者的可见范围：评论与帖子均未删除、双方作者均为活跃账号、
// 满足 fn_can_view_post 帖子访问权限，且观察者与评论作者之间不存在任一方向的拉黑关系。
const visibleCommentScopeSQL = ` FROM n_comments c
JOIN n_posts p ON p.post_id=c.post_id
JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1
JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1
WHERE c.is_deleted=0 AND p.is_deleted=0
  AND fn_can_view_post(:viewer_id,c.post_id)=1
  AND NOT EXISTS (
    SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id)
       OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id)
  )`
const commentLikeScopeSQL = visibleCommentScopeSQL + ` AND c.comment_id=:comment_id`
const commentLikeVisibleSQL = `SELECT c.comment_id` + commentLikeScopeSQL
const commentLikeCountSQL = `SELECT NVL((SELECT s.likes_count FROM n_comment_stats s WHERE s.comment_id=c.comment_id),0)` + commentLikeScopeSQL
const commentLikeExistsSQL = `EXISTS (SELECT 1` + commentLikeScopeSQL + `)`

// commentLikeVisible 校验目标评论当前是否对指定用户可见。
func (s OracleSessions) commentLikeVisible(ctx context.Context, user, id int64) (bool, error) {
	var found int64
	err := s.DB.QueryRowContext(ctx, commentLikeVisibleSQL, sql.Named("comment_id", id), sql.Named("viewer_id", user)).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errSessionStore
	}
	return true, nil
}

// SetCommentLike 幂等地写入或删除评论点赞记录，并返回最新点赞数、是否新插入及评论是否可见。
func (s OracleSessions) SetCommentLike(ctx context.Context, user, id int64, liked bool) (float64, bool, bool, error) {
	visible, err := s.commentLikeVisible(ctx, user, id)
	if err != nil || !visible {
		return 0, false, visible, err
	}
	// 写操作同样内嵌 commentLikeExistsSQL 守卫；点赞通过 NOT EXISTS 保持并发幂等。
	query := `DELETE FROM n_comment_likes WHERE comment_id=:comment_id AND user_id=:viewer_id AND ` + commentLikeExistsSQL
	if liked {
		query = `INSERT INTO n_comment_likes (comment_id,user_id) SELECT :comment_id,:viewer_id FROM dual WHERE ` + commentLikeExistsSQL + ` AND NOT EXISTS (SELECT 1 FROM n_comment_likes WHERE comment_id=:comment_id AND user_id=:viewer_id)`
	}
	changed, err := s.execute(ctx, query, sql.Named("comment_id", id), sql.Named("viewer_id", user))
	if err != nil {
		return 0, false, false, err
	}
	// 受影响行数为 0 时需区分“幂等重复提交”与“并发期间评论被删/不可见”，因此复检一次可见性。
	if changed == 0 {
		visible, err = s.commentLikeVisible(ctx, user, id)
		if err != nil || !visible {
			return 0, false, visible, err
		}
	}
	// 回读统计表中的最新点赞总数；若此时评论已不可见则按不存在返回。
	var count sql.NullFloat64
	err = s.DB.QueryRowContext(ctx, commentLikeCountSQL, sql.Named("comment_id", id), sql.Named("viewer_id", user)).Scan(&count)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, false, nil
	}
	if err != nil {
		return 0, false, false, errSessionStore
	}
	return count.Float64, liked && changed > 0, true, nil
}

// PrepareCommentLikeNotification 为评论点赞组装摘要元数据并持久化一条站内通知；自赞或目标不可见时返回 nil。
func (s OracleSessions) PrepareCommentLikeNotification(ctx context.Context, actor, id int64) (int64, *notificationStored, error) {
	var author, post sql.NullInt64
	var comment sql.NullString
	const source = `SELECT c.user_id,c.post_id,DBMS_LOB.SUBSTR(c.content,4000,1)` + commentLikeScopeSQL
	err := s.DB.QueryRowContext(ctx, source, sql.Named("comment_id", id), sql.Named("viewer_id", actor)).Scan(&author, &post, &comment)
	// 评论不可见、归属异常或用户给自己点赞时无需生成通知。
	if errors.Is(err, sql.ErrNoRows) || err == nil && (!author.Valid || author.Int64 <= 0 || author.Int64 == actor || !post.Valid) {
		return 0, nil, nil
	}
	if err != nil {
		return 0, nil, errSessionStore
	}
	// 查询点赞者昵称（优先 display_name，缺失时退回 username 或兜底文案“有人”）。
	var name sql.NullString
	err = s.DB.QueryRowContext(ctx, `SELECT COALESCE(display_name,username) FROM n_users WHERE user_id=:user_id`, sql.Named("user_id", actor)).Scan(&name)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, nil, errSessionStore
	}
	actorName := "有人"
	if name.Valid && name.String != "" {
		actorName = name.String
	}
	// 补充所属帖子正文片段，供通知卡片展示上下文摘要。
	var postContent sql.NullString
	err = s.DB.QueryRowContext(ctx, `SELECT DBMS_LOB.SUBSTR(content,4000,1) FROM n_posts WHERE post_id=:post_id AND is_deleted=0`, sql.Named("post_id", post.Int64)).Scan(&postContent)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, nil, errSessionStore
	}
	meta, err := json.Marshal(struct {
		PostID         int64           `json:"post_id"`
		TargetPostID   int64           `json:"target_post_id"`
		CommentID      int64           `json:"comment_id"`
		CommentExcerpt json.RawMessage `json:"comment_excerpt"`
		PostExcerpt    json.RawMessage `json:"post_excerpt"`
		Event          string          `json:"event"`
	}{post.Int64, post.Int64, id, postLikeExcerpt(comment), postLikeExcerpt(postContent), "comment_like"})
	if err != nil {
		return 0, nil, errSessionStore
	}
	resource := "comment"
	stored, err := s.storeNotification(ctx, notificationInput{UserID: author.Int64, ActorID: &actor, Type: "like", Title: actorName + " 赞了你的评论", Message: "你的评论收到了一次点赞。", ResourceType: &resource, ResourceID: &id, Priority: "normal", MetadataJSON: string(meta)})
	return author.Int64, stored, err
}
