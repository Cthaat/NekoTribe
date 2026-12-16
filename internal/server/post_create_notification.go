// 本文件实现发帖成功后的通知派发流程（notifyPostCreated / deliverPostCreateNotification）
// 及对应的 Oracle 数据查询方法（作者显示名、原帖作者、帖子摘要与 @提及接收人解析）。
// 所有通知逻辑均在发帖主事务提交后执行，覆盖回复、转发、引用与去重后的 @提及四类事件。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
)

// postCreateNoticeStore 组合发帖通知阶段所需的上下文读取与通知持久化能力。
type postCreateNoticeStore interface {
	postNotificationDeliveryStore
	PostCreateActorName(context.Context, int64) (string, error)
	PostCreateSourceAuthor(context.Context, int64) (int64, error)
	PostCreateExcerpt(context.Context, int64) (json.RawMessage, error)
	ResolvePostMentionRecipient(context.Context, float64) (int64, error)
}

// postNotificationDeliveryStore 抽象发帖通知落库与回读接口。
type postNotificationDeliveryStore interface {
	StorePostCreateNotification(context.Context, notificationInput) (*notificationStored, error)
	NotificationByID(context.Context, int64, int64) (NotificationItem, bool, error)
}

// notifyPostCreated 根据帖子类型（回复/转发/引用）向原帖作者派发互动通知，
// 再遍历去重后的 Mentions 列表向有效被提及用户派发 mention 通知。
func notifyPostCreated(ctx context.Context, repository SessionRepository, store postCreateNoticeStore, config RefreshConfig, actor, post int64, input PostCreateInput) error {
	actorName, err := store.PostCreateActorName(ctx, actor)
	if err != nil {
		return err
	}
	resource := "post"
	notice := notificationInput{ActorID: &actor, ResourceType: &resource, ResourceID: &post, Priority: "normal"}
	var source *int64
	meta := struct {
		SourcePostID   int64           `json:"source_post_id"`
		TargetPostID   int64           `json:"target_post_id"`
		ActionPostID   int64           `json:"action_post_id"`
		PostExcerpt    json.RawMessage `json:"post_excerpt"`
		ReplyExcerpt   json.RawMessage `json:"reply_excerpt,omitempty"`
		RetweetExcerpt json.RawMessage `json:"retweet_excerpt,omitempty"`
		QuoteExcerpt   json.RawMessage `json:"quote_excerpt,omitempty"`
		Event          string          `json:"event"`
	}{ActionPostID: post}
	actionExcerpt := postLikeExcerpt(sql.NullString{String: input.Content, Valid: input.Content != ""})
	// 根据互斥的引用字段决定互动通知的类型、标题文案与元数据事件标识。
	switch {
	case input.ReplyToPostID != nil:
		source = input.ReplyToPostID
		notice.Type, notice.Title, notice.Message = "comment", actorName+" 回复了你的推文", "你的推文收到了一条新回复。"
		meta.ReplyExcerpt, meta.Event = actionExcerpt, "post_reply"
	case input.RepostOfPostID != nil:
		source = input.RepostOfPostID
		notice.Type, notice.Title, notice.Message = "retweet", actorName+" 转发了你的推文", "你的推文被转发了。"
		meta.RetweetExcerpt, meta.Event = actionExcerpt, "post_repost"
	case input.QuotedPostID != nil:
		source = input.QuotedPostID
		notice.Type, notice.Title, notice.Message = "retweet", actorName+" 引用了你的推文", "你的推文被引用了。"
		meta.QuoteExcerpt, meta.Event = actionExcerpt, "post_quote"
	}
	// 若存在被引用的原帖且原帖未删除，向原帖作者投递回复/转发/引用通知。
	if source != nil {
		notice.UserID, err = store.PostCreateSourceAuthor(ctx, *source)
		if err != nil {
			return err
		}
		if notice.UserID != 0 {
			meta.SourcePostID, meta.TargetPostID = *source, *source
			meta.PostExcerpt, err = store.PostCreateExcerpt(ctx, *source)
			if err != nil {
				return err
			}
			encoded, err := json.Marshal(meta)
			if err != nil {
				return errSessionStore
			}
			notice.MetadataJSON = string(encoded)
			if err = deliverPostCreateNotification(ctx, repository, store, config, notice); err != nil {
				return err
			}
		}
	}
	// 对 @提及列表按原始数值去重后逐一处理；按 Nuxt 既有行为先读取新帖摘要，再过滤无效值/自提及/不存在用户。
	seen := make(map[float64]struct{}, len(input.Mentions))
	for _, user := range input.Mentions {
		if _, exists := seen[user]; exists {
			continue
		}
		seen[user] = struct{}{}
		// Nuxt builds each mention's metadata before resolving delivery eligibility.
		// Keep this read per mention, even for missing, inactive, or self recipients.
		excerpt, err := store.PostCreateExcerpt(ctx, post)
		if err != nil {
			return err
		}
		if user <= 0 || user == float64(actor) {
			continue
		}
		recipient, err := store.ResolvePostMentionRecipient(ctx, user)
		if err != nil {
			return err
		}
		if recipient == 0 {
			continue
		}
		encoded, err := json.Marshal(struct {
			TargetPostID int64           `json:"target_post_id"`
			PostExcerpt  json.RawMessage `json:"post_excerpt"`
			Event        string          `json:"event"`
		}{post, excerpt, "post_mention"})
		if err != nil {
			return errSessionStore
		}
		notice.UserID, notice.Type = recipient, "mention"
		notice.Title, notice.Message = actorName+" 提及了你", "你在一条推文中被提及。"
		notice.MetadataJSON = string(encoded)
		if err = deliverPostCreateNotification(ctx, repository, store, config, notice); err != nil {
			return err
		}
	}
	return nil
}

// deliverPostCreateNotification 持久化单条发帖相关通知并回读水合，若用户开启实时推送则尝试经发布器下发（失败仅记日志降级）。
func deliverPostCreateNotification(ctx context.Context, repository SessionRepository, store postNotificationDeliveryStore, config RefreshConfig, input notificationInput) error {
	stored, err := store.StorePostCreateNotification(ctx, input)
	if err != nil || stored == nil {
		return err
	}
	item, found, err := store.NotificationByID(ctx, input.UserID, stored.ID)
	if err != nil || !found {
		return err
	}
	if err = hydrateNotification(ctx, repository, input.UserID, &item, config.Storage); err != nil {
		return err
	}
	if stored.PushEnabled && (config.NotificationPublisher == nil || config.NotificationPublisher.Publish(ctx, input.UserID, "notification_created", map[string]interface{}{"notification": item, "notification_type": input.Type}) != nil) {
		log.Print("notification delivery unavailable")
	}
	return nil
}

// PostCreateActorName 查询发帖人展示名称（优先 display_name，其次 username），缺失时兜底返回 "有人"。
func (s OracleSessions) PostCreateActorName(ctx context.Context, actor int64) (string, error) {
	var name sql.NullString
	err := s.DB.QueryRowContext(ctx, `SELECT COALESCE(display_name,username) FROM n_users WHERE user_id=:user_id`, sql.Named("user_id", actor)).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) || err == nil && !name.Valid {
		return "有人", nil
	}
	if err != nil {
		return "", errSessionStore
	}
	return name.String, nil
}

// PostCreateSourceAuthor 查询未删除原帖的作者 ID，原帖已删除或不存在时返回 0。
func (s OracleSessions) PostCreateSourceAuthor(ctx context.Context, post int64) (int64, error) {
	var author sql.NullInt64
	err := s.DB.QueryRowContext(ctx, `SELECT author_id FROM n_posts WHERE post_id=:post_id AND is_deleted=0`, sql.Named("post_id", post)).Scan(&author)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, errSessionStore
	}
	return author.Int64, nil
}

// PostCreateExcerpt 截取未删除帖子的前 4000 字符并转换为通知元数据摘要 JSON；帖子缺失时返回 JSON null。
func (s OracleSessions) PostCreateExcerpt(ctx context.Context, post int64) (json.RawMessage, error) {
	var content sql.NullString
	err := s.DB.QueryRowContext(ctx, `SELECT DBMS_LOB.SUBSTR(content,4000,1) FROM n_posts WHERE post_id=:post_id AND is_deleted=0`, sql.Named("post_id", post)).Scan(&content)
	if errors.Is(err, sql.ErrNoRows) {
		return json.RawMessage("null"), nil
	}
	if err != nil {
		return nil, errSessionStore
	}
	return postLikeExcerpt(content), nil
}

// ResolvePostMentionRecipient 以原始 float64 精确绑定 user_id 查询被提及用户，
// 防止带小数的 JS 数值被截断后错误通知到相邻整数 ID 的用户；后续拉黑/偏好过滤交由 storeNotification 处理。
// Bind the original JavaScript number so a fractional mention cannot notify the
// user whose integer ID would result from truncation. Eligibility stays in storeNotification.
func (s OracleSessions) ResolvePostMentionRecipient(ctx context.Context, user float64) (int64, error) {
	var recipient sql.NullInt64
	err := s.DB.QueryRowContext(ctx, `SELECT user_id FROM n_users WHERE user_id=:user_id`, sql.Named("user_id", user)).Scan(&recipient)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, errSessionStore
	}
	return recipient.Int64, nil
}

// StorePostCreateNotification 委托通用通知持久化方法写入发帖通知记录。
func (s OracleSessions) StorePostCreateNotification(ctx context.Context, input notificationInput) (*notificationStored, error) {
	return s.storeNotification(ctx, input)
}
