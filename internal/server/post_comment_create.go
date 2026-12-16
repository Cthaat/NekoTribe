// 本文件实现帖子评论及回复创建端点（createPostComment）与评论通知派发逻辑（deliverCommentNotification）。
// 核心流程：鉴权并校验帖子 ID -> 解析可选 parent_comment_id 与非空正文 -> 写入评论 ->
// 向帖子作者发送 comment_created 通知、向不同作者的父评论作者发送 comment_reply 通知 -> 补全作者公开资料并返回。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"math"
	"net/http"
	"strconv"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// commentNoticeContext 汇总构造评论通知所需的触发者昵称、帖子作者 ID 以及评论/帖子摘要片段。
type commentNoticeContext struct {
	ActorName                   string
	PostAuthor                  int64
	CommentExcerpt, PostExcerpt json.RawMessage
}

// commentParentNotice 封装回复通知所需的父评论作者 ID 与父评论摘要。
type commentParentNotice struct {
	Author  int64
	Excerpt json.RawMessage
}

// commentCreateStore 定义发表评论及关联通知查询、落库所需的仓储方法集合。
type commentCreateStore interface {
	CreatePostComment(context.Context, int64, int64, string, *int64) (PostComment, error)
	CommentNoticeContext(context.Context, int64, int64, int64) (commentNoticeContext, error)
	CommentParentNotice(context.Context, int64, int64) (commentParentNotice, error)
	StoreCommentNotification(context.Context, notificationInput) (*notificationStored, error)
	NotificationByID(context.Context, int64, int64) (NotificationItem, bool, error)
}

// optionalCommentParent 解析可选的正整数资源 ID（复用于 parent_comment_id 及发帖引用 ID）：
// 允许 nil 或空字符串表示未传；字符串或整型 JSON 数值必须落在 JS 安全正整数范围 [1, 2^53-1] 内。
func optionalCommentParent(value any) (*int64, bool) {
	if value == nil {
		return nil, true
	}
	var id int64
	switch v := value.(type) {
	case string:
		if v == "" {
			return nil, true
		}
		if !publicID.MatchString(v) {
			return nil, false
		}
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return nil, false
		}
		id = n
	case float64:
		// 拒绝小数、零值、负数及超出 IEEE-754 安全整数上限的值。
		if v < 1 || v > 9007199254740991 || math.Trunc(v) != v {
			return nil, false
		}
		id = int64(v)
	default:
		return nil, false
	}
	if id < 1 || id > 9007199254740991 {
		return nil, false
	}
	return &id, true
}

// createPostComment 处理发表评论/回复请求：
// 先持久化评论，再依次向帖子作者与父评论作者（去重）生成通知，最后加载评论者公开资料组装响应体。
func createPostComment(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, raw string) {
	user, post, ok := interactionIdentity(w, r, codec, repository, raw)
	if !ok {
		return
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	parent, ok := optionalCommentParent(body["parent_comment_id"])
	if !ok {
		respond(w, 400, 40001, "parent_comment_id 参数错误", nil)
		return
	}
	content := loginString(body["content"])
	if content == "" {
		respond(w, 400, 40001, "content 不能为空", nil)
		return
	}
	store, ok := repository.(commentCreateStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	comment, err := store.CreatePostComment(r.Context(), user, post, content, parent)
	if err != nil {
		// 将仓储哨兵错误映射为禁言 403 或资源不可用 404。
		switch {
		case errors.Is(err, errPublishForbidden):
			respond(w, 403, 40301, publishPolicy.Message, nil)
		case errors.Is(err, errCommentPostUnavailable):
			respond(w, 404, 40401, "帖子不存在", nil)
		case errors.Is(err, errCommentParentUnavailable):
			respond(w, 404, 40401, "父评论不存在", nil)
		case errors.Is(err, errCommentUnavailable):
			respond(w, 404, 40401, "评论不存在", nil)
		default:
			respond(w, 500, 50001, "服务器内部错误", nil)
		}
		return
	}
	// 读取通知上下文并向帖子作者发送新评论通知（自评过滤由底层 storeNotification 统一处理）。
	notice, err := store.CommentNoticeContext(r.Context(), user, post, comment.ID)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	postMeta := struct {
		PostID         int64           `json:"post_id"`
		TargetPostID   int64           `json:"target_post_id"`
		CommentID      int64           `json:"comment_id"`
		CommentExcerpt json.RawMessage `json:"comment_excerpt"`
		PostExcerpt    json.RawMessage `json:"post_excerpt"`
		Event          string          `json:"event"`
	}{post, post, comment.ID, notice.CommentExcerpt, notice.PostExcerpt, "comment_created"}
	if notice.PostAuthor > 0 {
		encoded, e := json.Marshal(postMeta)
		if e != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		resource := "comment"
		input := notificationInput{UserID: notice.PostAuthor, ActorID: &user, Type: "comment", Title: notice.ActorName + " 评论了你的推文", Message: "你的推文收到了一条新评论。", ResourceType: &resource, ResourceID: &comment.ID, Priority: "normal", MetadataJSON: string(encoded)}
		if deliverCommentNotification(r.Context(), repository, store, config, input) != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
	}
	// 若为楼中楼回复且父评论作者不同于帖子作者，则额外向父评论作者发送 comment_reply 通知，避免同一人收到双通知。
	if parent != nil {
		parentNotice, e := store.CommentParentNotice(r.Context(), *parent, notice.PostAuthor)
		if e != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
		if parentNotice.Author > 0 && parentNotice.Author != notice.PostAuthor {
			meta := struct {
				PostID         int64           `json:"post_id"`
				TargetPostID   int64           `json:"target_post_id"`
				CommentID      int64           `json:"comment_id"`
				ParentID       int64           `json:"parent_comment_id"`
				CommentExcerpt json.RawMessage `json:"comment_excerpt"`
				ParentExcerpt  json.RawMessage `json:"parent_comment_excerpt"`
				PostExcerpt    json.RawMessage `json:"post_excerpt"`
				Event          string          `json:"event"`
			}{post, post, comment.ID, *parent, notice.CommentExcerpt, parentNotice.Excerpt, notice.PostExcerpt, "comment_reply"}
			encoded, e := json.Marshal(meta)
			if e != nil {
				respond(w, 500, 50001, "服务器内部错误", nil)
				return
			}
			resource := "comment"
			input := notificationInput{UserID: parentNotice.Author, ActorID: &user, Type: "comment", Title: notice.ActorName + " 回复了你的评论", Message: "你的评论收到了一条新回复。", ResourceType: &resource, ResourceID: &comment.ID, Priority: "normal", MetadataJSON: string(encoded)}
			if deliverCommentNotification(r.Context(), repository, store, config, input) != nil {
				respond(w, 500, 50001, "服务器内部错误", nil)
				return
			}
		}
	}
	// 补全作者公开资料、归一化头像 URL 以及初始互动统计与浏览者权限状态。
	profiles, ok := repository.(publicProfileStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	author, found, err := profiles.PublicProfile(r.Context(), user, user)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "用户不存在", nil)
		return
	}
	author.AvatarURL, err = normalizeAvatarURL(config.Storage, author.AvatarURL)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	comment.Author = author
	comment.Stats = commentStats{comment.LikesCount, comment.RepliesCount}
	comment.Viewer = commentViewer{Liked: false, CanDelete: true}
	respond(w, 200, 200, "comment created", comment)
}

// deliverCommentNotification 落库评论通知并回读水合后尝试实时推送；
// 若通知因策略被抑制（stored == nil）或未查回则静默跳过，实时推送失败仅打日志降级，不影响主流程成功。
func deliverCommentNotification(ctx context.Context, repository SessionRepository, store commentCreateStore, config RefreshConfig, input notificationInput) error {
	stored, err := store.StoreCommentNotification(ctx, input)
	if err != nil {
		return err
	}
	if stored == nil {
		return nil
	}
	item, found, err := store.NotificationByID(ctx, input.UserID, stored.ID)
	if err != nil {
		return err
	}
	if !found {
		return nil
	}
	if err = hydrateNotification(ctx, repository, input.UserID, &item, config.Storage); err != nil {
		return err
	}
	if stored.PushEnabled && (config.NotificationPublisher == nil || config.NotificationPublisher.Publish(ctx, input.UserID, "notification_created", map[string]any{"notification": item, "notification_type": "comment"}) != nil) {
		log.Print("notification delivery unavailable")
	}
	return nil
}
