// 文件职责：提供频道历史消息分页/搜索读取（GET /api/v2/chat/channels/{id}/messages），
// 同时分派同路径 POST 请求至发送逻辑，并承载频道消息通用的结构体定义、投影扫描器与附件/表情回应批量装配器。
// 核心流程：加锁校验频道权限 -> 按倒序分页窗口查询并正序输出 -> 批量回填媒体附件与表情回应 ->
// 非搜索模式读取第 1 页时自动推进已读游标并触发未读变更通知。
// 上下游交互：scanChatMessage/scanLegacyChatMessage/loadChatMessageDetails/collectChatRows 被发送、变更、话题与全局搜索模块广泛复用。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// chatMessage 表示频道消息的完整对外 JSON 视图，包含作者公开资料、引用摘要、媒体附件、
// 聚合表情回应、操作权限标记以及可选的话题根 ID/回复计数。
type chatMessage struct {
	ID               int64          `json:"message_id"`
	ChannelID        int64          `json:"channel_id"`
	GroupID          int64          `json:"group_id"`
	Kind             string         `json:"message_type"`
	Content          string         `json:"content"`
	Author           PublicUser     `json:"author"`
	Reply            *chatReply     `json:"reply_to"`
	Media            []PostMedia    `json:"media"`
	Reactions        []chatReaction `json:"reactions"`
	Pinned           bool           `json:"is_pinned"`
	Deleted          bool           `json:"is_deleted"`
	CanDelete        bool           `json:"can_delete"`
	CanPin           bool           `json:"can_pin"`
	CreatedAt        string         `json:"created_at"`
	UpdatedAt        string         `json:"updated_at"`
	EditedAt         *string        `json:"edited_at"`
	DeletedAt        *string        `json:"deleted_at"`
	ThreadRootID     *int64         `json:"thread_root_id,omitempty"`
	ThreadReplyCount *int64         `json:"thread_reply_count,omitempty"`
}

// chatReply 表示消息内嵌的被引用（回复）目标消息摘要。
type chatReply struct {
	ID         int64  `json:"message_id"`
	Content    string `json:"content"`
	AuthorName string `json:"author_name"`
}

// chatReaction 表示消息上某单一 emoji 的聚合回应计数及当前用户是否已回应。
type chatReaction struct {
	Emoji   string `json:"emoji"`
	Count   int64  `json:"count"`
	Reacted bool   `json:"reacted_by_me"`
}

// chatMessageHistoryStore 定义频道消息历史与频道内搜索的仓储接口。
type chatMessageHistoryStore interface {
	ListChatMessages(context.Context, int64, int64, SessionPage, chatMessageSearch, StorageURLPolicy) ([]chatMessage, int64, error)
}

// chatMessageScopeSQL 定义频道消息查询的基础过滤条件，后续会在其后追加搜索谓词与话题可见性守卫。
const chatMessageScopeSQL = `WHERE m.channel_id=:channel_id AND m.is_deleted=0`

// chatMessagePageSQL 构造频道历史分页 CTE：内层按时间倒序编排 rn 以便第 1 页取最新消息，
// 同时关联作者公开视图、观察者与作者关系函数以及未删除的引用消息预览。
const chatMessagePageSQL = `WITH message_page AS (
  SELECT m.message_id,m.channel_id,m.group_id,m.author_id AS user_id,m.message_type,m.content,
m.is_pinned,m.is_deleted,m.created_at,m.updated_at,m.edited_at,m.deleted_at,
u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,
u.followers_count,u.following_count,u.posts_count,u.likes_count,
fn_get_user_relationship(:viewer_id,u.user_id) AS relation,
rm.message_id AS reply_id,rm.content AS reply_content,COALESCE(ru.display_name,ru.username) AS reply_author_name,
  ROW_NUMBER() OVER (ORDER BY m.created_at DESC,m.message_id DESC) AS rn
  FROM n_chat_messages m
  JOIN v_user_profile_public u ON u.user_id=m.author_id
  LEFT JOIN n_chat_messages rm ON rm.message_id=m.reply_to_message_id AND rm.channel_id=m.channel_id AND rm.is_deleted=0
  LEFT JOIN n_users ru ON ru.user_id=rm.author_id
  ` + chatMessageScopeSQL

// chatMessagePageWindowSQL 截取出分页窗口并重新按时间正序排列输出，同时通过 totals LEFT JOIN 保证总条数始终返回。
const chatMessagePageWindowSQL = `
), totals AS (SELECT COUNT(*) AS total FROM message_page)
SELECT p.*,t.total FROM totals t
LEFT JOIN message_page p ON p.rn BETWEEN :start_row AND :end_row
ORDER BY p.created_at ASC,p.message_id ASC`

// chatMessageByIDSQL 按 channel_id 与 message_id 精确查询单条未删除消息，供发送/编辑/置顶/回应后回读及实时投递使用。
const chatMessageByIDSQL = `SELECT m.message_id,m.channel_id,m.group_id,m.author_id AS user_id,m.message_type,m.content,
m.is_pinned,m.is_deleted,m.created_at,m.updated_at,m.edited_at,m.deleted_at,
u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,
u.followers_count,u.following_count,u.posts_count,u.likes_count,
fn_get_user_relationship(:viewer_id,u.user_id) AS relation,
rm.message_id AS reply_id,rm.content AS reply_content,COALESCE(ru.display_name,ru.username) AS reply_author_name
  FROM n_chat_messages m
  JOIN v_user_profile_public u ON u.user_id=m.author_id
  LEFT JOIN n_chat_messages rm ON rm.message_id=m.reply_to_message_id AND rm.channel_id=m.channel_id AND rm.is_deleted=0
  LEFT JOIN n_users ru ON ru.user_id=rm.author_id
WHERE m.channel_id=:channel_id AND m.message_id=:message_id AND m.is_deleted=0`

// chatMessageAccessSQL 校验频道访问权限并返回当前用户的管理权限标识（can_manage），用于填充 can_pin/can_delete。
const chatMessageAccessSQL = `SELECT CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage
FROM n_chat_channels c JOIN n_groups g ON g.group_id=c.group_id
JOIN n_group_members gm ON gm.group_id=c.group_id AND gm.user_id=:user_id
WHERE c.channel_id=:channel_id AND c.is_deleted=0 AND g.is_active=1 AND g.is_deleted=0
AND gm.status IN ('active','muted') AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))`

// chatMessageMediaSQL 按消息集合批量加载关联媒体资产，并按前端展示顺序 position 排列。
const chatMessageMediaSQL = `SELECT a.message_id,ma.media_id,ma.media_type,ma.file_name,ma.public_url,ma.file_size,ma.mime_type,
ma.width,ma.height,ma.duration,ma.thumbnail_url,ma.alt_text,ma.description,ma.status,ma.created_at
FROM n_chat_message_media a JOIN n_media_assets ma ON ma.media_id=a.media_id
WHERE a.message_id IN (%s) ORDER BY a.message_id,a.position,a.chat_message_media_id`

// chatMessageReactionsSQL 按消息集合批量聚合 emoji 回应计数，并计算当前用户是否已回应。
const chatMessageReactionsSQL = `SELECT message_id,emoji,COUNT(*) AS reaction_count,
MAX(CASE WHEN user_id=:viewer_id THEN 1 ELSE 0 END) AS reacted_by_me
FROM n_chat_message_reactions WHERE message_id IN (%s)
GROUP BY message_id,emoji ORDER BY message_id,reaction_count DESC,emoji ASC`

// scanChatMessage 扫描不带分页总数的单条消息投影行，允许调用方通过 extra 接收末尾附加列（如 UTC 时间）。
func scanChatMessage(row notificationScanner, viewer int64, manage bool, extra ...any) (chatMessage, error) {
	return scanChatMessageProjection(row, viewer, manage, nil, extra...)
}

// scanChatMessageProjection 将标准 27 列消息投影（及可选的附加列与分页总数 total）解码为 chatMessage。
// 当分页查询越界返回 NULL 哨兵行时（total!=nil 且 id 无效），保留已扫描的 total 并返回零值消息。
func scanChatMessageProjection(row notificationScanner, viewer int64, manage bool, total *int64, extra ...any) (chatMessage, error) {
	message := chatMessage{Media: []PostMedia{}, Reactions: []chatReaction{}, CanPin: manage}
	var id, channel, group, authorID sql.NullInt64
	var kind sql.NullString
	if total != nil {
		extra = append(extra, total)
	}
	var content, username, avatar, display, bio, location, website, relation, replyContent, replyAuthor sql.NullString
	var pinned, deleted, verified, followers, following, posts, likes, replyID sql.NullInt64
	var created, updated, edited, removed sql.NullTime
	author := &message.Author
	err := row.Scan(append([]any{&id, &channel, &group, &authorID, &kind, &content,
		&pinned, &deleted, &created, &updated, &edited, &removed, &username, &avatar, &display, &bio, &location, &website,
		&verified, &followers, &following, &posts, &likes, &relation, &replyID, &replyContent, &replyAuthor}, extra...)...)
	if err != nil {
		return chatMessage{}, err
	}
	if total != nil && !id.Valid {
		return chatMessage{}, nil // The total remains available past the last row.
	}
	if !id.Valid || !channel.Valid || !group.Valid || !authorID.Valid || id.Int64 <= 0 {
		return chatMessage{}, errSessionStore
	}
	message.ID, message.ChannelID, message.GroupID, author.UserID = id.Int64, channel.Int64, group.Int64, authorID.Int64
	message.Kind = kind.String
	if message.Kind != "text" && message.Kind != "system" {
		return chatMessage{}, errSessionStore
	}
	message.Content, message.Pinned, message.Deleted = content.String, pinned.Int64 == 1, deleted.Int64 == 1
	message.CanDelete = manage || author.UserID == viewer
	message.CreatedAt, message.UpdatedAt = timestampOrEmpty(created), timestampOrEmpty(updated)
	message.EditedAt, message.DeletedAt = profileDate(edited), profileDate(removed)
	if replyID.Valid {
		message.Reply = &chatReply{replyID.Int64, replyContent.String, replyAuthor.String}
	}
	author.Username, author.AvatarURL, author.DisplayName = username.String, avatar.String, display.String
	author.Bio, author.Location, author.Website = bio.String, location.String, website.String
	author.IsVerified, author.FollowersCount, author.FollowingCount = verified.Int64, followers.Int64, following.Int64
	author.PostsCount, author.LikesCount, author.OnlineStatus = posts.Int64, likes.Int64, "offline"
	rel := relation.String
	if !relation.Valid {
		rel = "none"
	}
	author.Relationship = SelfRelationship{
		Relation: rel, IsSelf: rel == "self", IsFollowing: rel == "following" || rel == "mutual_follow",
		IsBlocked: rel == "blocked_by", IsBlocking: rel == "blocking",
	}
	return message, nil
}

// scanLegacyChatMessage 适配历史分页查询（含 rn）与话题扩展列（thread_root_id、thread_reply_count）的扫描顺序。
func scanLegacyChatMessage(row notificationScanner, viewer int64, manage, threaded bool, total *int64) (chatMessage, error) {
	var rank, root, count sql.NullInt64
	var fields []any
	if total != nil {
		fields = append(fields, &rank)
	}
	if threaded {
		fields = append(fields, &root, &count)
	}
	message, err := scanChatMessageProjection(row, viewer, manage, total, fields...)
	if err != nil || !threaded || message.ID == 0 {
		return message, err
	}
	if root.Valid {
		message.ThreadRootID = &root.Int64
	}
	message.ThreadReplyCount = &count.Int64
	return message, nil
}

// timestampOrEmpty 将可空数据库时间格式化为 ISO 字符串，空值时返回空串。
func timestampOrEmpty(value sql.NullTime) string {
	if date := profileDate(value); date != nil {
		return *date
	}
	return ""
}

// ListChatMessages 分页读取频道历史消息或执行频道内条件搜索。
// 关键副作用：当且仅当处于非搜索模式、加载第 1 页且至少命中 1 条消息时，自动在同事务内将用户已读游标
// 推进至本页最新消息 ID，并在提交后触发未读计数刷新。
func (s OracleSessions) ListChatMessages(ctx context.Context, viewer, channel int64, page SessionPage, search chatMessageSearch, storage StorageURLPolicy) ([]chatMessage, int64, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer tx.Rollback()
	if err := lockChatChannelAccess(ctx, tx, viewer, channel); err != nil {
		return nil, 0, err
	}
	channelBind := sql.Named("channel_id", channel)
	userBind := sql.Named("user_id", viewer)
	var manage int64
	total := int64(-1)
	if err := tx.QueryRowContext(ctx, chatMessageAccessSQL, userBind, channelBind).Scan(&manage); err != nil {
		return nil, 0, chatChannelAccessError(err)
	}
	threaded, err := chatThreadColumn(ctx, tx)
	if err != nil {
		return nil, 0, err
	}
	view := threadViewer(ctx, viewer)
	predicates, filterBinds := search.predicates("m", "channel_sender")
	args := append([]any{sql.Named("viewer_id", viewer), channelBind}, filterBinds...)
	args = append(args, sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	query := chatThreadLegacyMessageSQL(chatMessagePageSQL, threaded, view) + predicates + chatMessagePageWindowSQL
	items, err := collectChatRows(ctx, tx, query, view.binds(query, args...), func(rows *sql.Rows) (chatMessage, error) {
		message, err := scanLegacyChatMessage(rows, viewer, manage == 1, threaded, &total)
		if err == nil && message.ID != 0 {
			message.Author.AvatarURL, err = normalizeAvatarURL(storage, message.Author.AvatarURL)
		}
		return message, err
	})
	if err != nil || total < 0 {
		return nil, 0, errSessionStore
	}
	// 分页越界时 totals LEFT JOIN 会产出单条 ID=0 的哨兵元素，清空以返回空数组。
	if len(items) == 1 && items[0].ID == 0 {
		items = items[:0]
	}
	if len(items) != 0 {
		if err := loadChatMessageDetails(ctx, tx, viewer, items, storage); err != nil {
			return nil, 0, errSessionStore
		}
		// 仅常规浏览最新一页时自动标记已读，搜索或翻看旧页不改变用户已读位置。
		if !search.active() && page.Page == 1 {
			if _, err := tx.ExecContext(ctx, mergeChatReadSQL, channelBind, userBind, sql.Named("message_id", items[len(items)-1].ID)); err != nil {
				return nil, 0, errSessionStore
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, 0, errSessionStore
	}
	if len(items) > 0 && !search.active() && page.Page == 1 {
		unreadCommitted(ctx, viewer)
	}
	return items, total, nil
}

// collectChatRows 在指定事务中执行查询并将结果集收集为泛型切片，统一负责错误传播与行关闭。
func collectChatRows[T any](ctx context.Context, tx *sql.Tx, query string, args []any, scan func(*sql.Rows) (T, error)) ([]T, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	return scanChatRows(rows, scan)
}

// scanChatRows 遍历 *sql.Rows 并通过自定义扫描闭包构建切片，始终确保关闭游标并检查 rows.Err()。
func scanChatRows[T any](rows *sql.Rows, scan func(*sql.Rows) (T, error)) ([]T, error) {
	defer rows.Close()
	items := make([]T, 0)
	for rows.Next() {
		value, err := scan(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, value)
	}
	return items, rows.Err()
}

// loadChatMessageDetails 使用两次批量 IN 查询为一组消息回填媒体附件（并规范化媒体 URL）与聚合表情回应，
// 避免按消息逐条查询引发 N+1 问题。
func loadChatMessageDetails(ctx context.Context, tx *sql.Tx, viewer int64, items []chatMessage, storage StorageURLPolicy) error {
	binds := make([]any, 0, len(items))
	placeholders := make([]string, 0, len(items))
	messages := make(map[int64]*chatMessage, len(items))
	for i := range items {
		key := "message_" + strconv.Itoa(i)
		binds = append(binds, sql.Named(key, items[i].ID))
		placeholders = append(placeholders, ":"+key)
		messages[items[i].ID] = &items[i]
	}
	in := strings.Join(placeholders, ",")
	rows, err := queryMediaProjection(ctx, tx, fmt.Sprintf(chatMessageMediaSQL, in), binds...)
	if err != nil {
		return err
	}
	_, err = scanChatRows(rows, func(rows *sql.Rows) (struct{}, error) {
		var id int64
		asset, err := scanPreviewMedia(ctx, rows, &id)
		if err != nil {
			return struct{}{}, err
		}
		message := messages[id]
		if message == nil {
			return struct{}{}, errSessionStore
		}
		if err := normalizePostMedia(storage, &asset); err != nil {
			return struct{}{}, err
		}
		message.Media = append(message.Media, asset)
		return struct{}{}, nil
	})
	if err != nil {
		return err
	}
	args := append([]any{sql.Named("viewer_id", viewer)}, binds...)
	_, err = collectChatRows(ctx, tx, fmt.Sprintf(chatMessageReactionsSQL, in), args, func(rows *sql.Rows) (struct{}, error) {
		var id, reacted int64
		var reaction chatReaction
		if err := rows.Scan(&id, &reaction.Emoji, &reaction.Count, &reacted); err != nil {
			return struct{}{}, err
		}
		message := messages[id]
		if message == nil {
			return struct{}{}, errSessionStore
		}
		reaction.Reacted = reacted == 1
		message.Reactions = append(message.Reactions, reaction)
		return struct{}{}, nil
	})
	return err
}

// chatMessageRoute 统一承接 /api/v2/chat/channels/{id}/messages 的 GET（分页/搜索历史）与 POST（发送消息）。
func chatMessageRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/channels/")
	raw, matched := strings.CutSuffix(path, "/messages")
	if (r.Method != http.MethodGet && r.Method != http.MethodPost) || !ok || !matched || raw == "" || strings.Contains(raw, "/") {
		return false
	}
	user, channel, valid := interactionIdentity(w, r, codec, repository, raw)
	if !valid {
		return true
	}
	if r.Method == http.MethodPost {
		sendChatMessage(w, r, repository, config, user, channel)
		return true
	}
	store, ok := repository.(chatMessageHistoryStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	query := parseSessionQuery(r.URL.RawQuery)
	page := sessionPagination(query)
	search, valid := parseChatMessageSearch(r.URL.RawQuery)
	if !valid {
		respond(w, 400, 40001, "消息搜索参数错误", nil)
		return true
	}
	items, total, err := store.ListChatMessages(r.Context(), user, channel, page, search, config.Storage)
	switch {
	case errors.Is(err, errChatThreadUnavailable):
		respond(w, 503, 50301, "聊天暂不可用", nil)
	case errors.Is(err, errChatGroupForbidden):
		respond(w, 403, 40301, "无权访问该聊天频道", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		if items == nil {
			items = []chatMessage{}
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": 200, "message": "success", "data": items,
			"meta": map[string]any{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)},
		})
	}
	return true
}
