// direct_history.go 负责私聊消息历史分页/搜索读取、可选自动标记已读，以及 /messages 端点的 GET/POST 路由分发。
// 核心流程：校验令牌并触活会话 -> POST 转交发送处理器，GET 事务内锁会话鉴权、按搜索谓词分页读取消息与扩展数据并按需推进已读游标。
// 关键不变量：自动标记已读仅在未启用搜索且处于第 1 页时生效；历史查询在旧库无扩展表时允许平滑降级（allowLegacy=true）。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// DirectMessage 表示私聊消息完整对外结构，包含作者资料、删除权限及可选回复、附件与表态。
type DirectMessage struct {
	ID             int64          `json:"message_id"`
	ConversationID int64          `json:"conversation_id"`
	Content        string         `json:"content"`
	Author         PublicUser     `json:"author"`
	IsDeleted      bool           `json:"is_deleted"`
	CanDelete      bool           `json:"can_delete"`
	CreatedAt      string         `json:"created_at"`
	UpdatedAt      string         `json:"updated_at"`
	EditedAt       *string        `json:"edited_at"`
	DeletedAt      *string        `json:"deleted_at"`
	Reply          *chatReply     `json:"reply_to,omitempty"`
	Media          []PostMedia    `json:"media,omitempty"`
	Reactions      []chatReaction `json:"reactions,omitempty"`
}

// directHistoryStore 定义私信历史消息查询与联动标记已读的仓储接口。
type directHistoryStore interface {
	ListDirectMessages(context.Context, int64, int64, SessionPage, bool, chatMessageSearch) ([]DirectMessage, int64, directReadAdvance, error)
}

// errDirectConversationForbidden 表示私聊会话不存在、已软删或当前用户并非该会话参与者。
var errDirectConversationForbidden = errors.New("direct conversation inaccessible")

// directHistoryAccessSQL 锁定会话行并验证当前用户是否具有访问权限。
const directHistoryAccessSQL = `SELECT conversation_id FROM n_direct_conversations
WHERE conversation_id=:conversation_id AND is_deleted=0
  AND (user_low_id=:user_id OR user_high_id=:user_id)
FOR UPDATE`

// directHistoryScopeSQL 与计数/分页语句模板配合动态搜索谓词，按时间与 ID 倒序截取窗口页。
const directHistoryScopeSQL = `FROM n_direct_messages dm
  JOIN v_user_profile_public u ON u.user_id=dm.sender_id
  WHERE dm.conversation_id=:conversation_id AND dm.is_deleted=0`
const directHistoryCountSQL = `SELECT COUNT(*) ` + directHistoryScopeSQL

const directHistoryPageSQL = `SELECT message_id,conversation_id,sender_id,content,is_deleted,
created_at,updated_at,edited_at,deleted_at,username,avatar_url,display_name,bio,location,website,
is_verified,followers_count,following_count,posts_count,likes_count,relation
FROM (
  SELECT dm.message_id,dm.conversation_id,dm.sender_id,dm.content,dm.is_deleted,
    dm.created_at,dm.updated_at,dm.edited_at,dm.deleted_at,
    u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,
    u.followers_count,u.following_count,u.posts_count,u.likes_count,
    fn_get_user_relationship(:viewer_id,u.user_id) AS relation,
    ROW_NUMBER() OVER (ORDER BY dm.created_at DESC,dm.message_id DESC) AS rn
  ` + directHistoryScopeSQL

// scanDirectMessage 将数据库消息与作者联表行映射为 DirectMessage，并还原占位文本及计算删除权限。
func scanDirectMessage(row notificationScanner, viewer int64) (DirectMessage, error) {
	var message DirectMessage
	var content, username, avatar, display, bio, location, website, relation sql.NullString
	var deleted, verified, followers, following, posts, likes sql.NullInt64
	var createdAt, updatedAt, editedAt, deletedAt sql.NullTime
	author := &message.Author
	err := row.Scan(&message.ID, &message.ConversationID, &author.UserID,
		&content, &deleted, &createdAt, &updatedAt, &editedAt, &deletedAt,
		&username, &avatar, &display, &bio, &location, &website,
		&verified, &followers, &following, &posts, &likes, &relation)
	if err != nil {
		return DirectMessage{}, err
	}
	// 纯附件消息在库中以单空格占位，展示层还原为空串；仅发送者本人具备删除权限。
	message.Content = directVisibleContent(content.String)
	message.IsDeleted = deleted.Int64 != 0
	message.CanDelete = author.UserID == viewer
	if date := profileDate(createdAt); date != nil {
		message.CreatedAt = *date
	}
	if date := profileDate(updatedAt); date != nil {
		message.UpdatedAt = *date
	}
	message.EditedAt, message.DeletedAt = profileDate(editedAt), profileDate(deletedAt)
	author.Username, author.AvatarURL, author.DisplayName = username.String, avatar.String, display.String
	author.Bio, author.Location, author.Website = bio.String, location.String, website.String
	author.IsVerified, author.FollowersCount, author.FollowingCount = verified.Int64, followers.Int64, following.Int64
	author.PostsCount, author.LikesCount = posts.Int64, likes.Int64
	author.OnlineStatus = "offline"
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

// ListDirectMessages 在事务内校验会话归属、分页查询私信及其扩展信息，并按需推进已读游标。
func (s OracleSessions) ListDirectMessages(ctx context.Context, viewer, conversation int64, page SessionPage, markRead bool, search chatMessageSearch) ([]DirectMessage, int64, directReadAdvance, error) {
	var advance directReadAdvance
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, 0, advance, errSessionStore
	}
	defer tx.Rollback()
	conversationBind := sql.Named("conversation_id", conversation)
	viewerBind := sql.Named("user_id", viewer)
	var target, total int64
	// 先加行锁校验当前用户为会话成员并获取对端用户 ID，防止读取期间并发变更导致已读状态失真。
	err = tx.QueryRowContext(ctx, directSendAccessSQL, viewerBind, conversationBind).Scan(&target)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, 0, advance, errDirectConversationForbidden
	}
	if err != nil || target <= 0 || target > maxSocketID || target == viewer {
		return nil, 0, advance, errSessionStore
	}
	// 构造动态搜索过滤谓词，分别查询命中总数与当前分页窗口（外层窗口 SQL 按时间正序输出便于展示）。
	predicates, filterBinds := search.predicates("dm", "direct_sender")
	binds := append([]any{conversationBind}, filterBinds...)
	if err := tx.QueryRowContext(ctx, directHistoryCountSQL+predicates, binds...).Scan(&total); err != nil {
		return nil, 0, advance, errSessionStore
	}
	args := append([]any{sql.Named("viewer_id", viewer)}, binds...)
	args = append(args, sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	rows, err := tx.QueryContext(ctx, directHistoryPageSQL+predicates+chatMessageSearchWindowSQL, args...)
	if err != nil {
		return nil, 0, advance, errSessionStore
	}
	defer rows.Close()
	items := make([]DirectMessage, 0)
	for rows.Next() {
		message, err := scanDirectMessage(rows, viewer)
		if err != nil {
			return nil, 0, advance, errSessionStore
		}
		items = append(items, message)
	}
	// 必须在发起同事务后续查询前显式关闭游标，避免数据库连接池/驱动游标冲突。
	if rows.Err() != nil || rows.Close() != nil {
		return nil, 0, advance, errSessionStore
	}
	// 批量补齐附件、回复引用与表情表态；允许旧版库表结构缺省时静默跳过扩展读取。
	if err := loadDirectMessageExtras(ctx, tx, viewer, items, true); err != nil {
		return nil, 0, advance, err
	}
	// 仅在普通浏览首页且开启 markRead 时，将已读游标推进至本页末条（最新）消息，避免搜索或翻旧页误标已读。
	if markRead && !search.active() && page.Page == 1 && len(items) > 0 {
		message := items[len(items)-1].ID
		changed, err := advanceDirectRead(ctx, tx, viewer, conversation, message)
		if err != nil {
			return nil, 0, directReadAdvance{}, err
		}
		if changed {
			advance = directReadAdvance{target, message}
		}
	}
	if tx.Commit() != nil {
		return nil, 0, directReadAdvance{}, errSessionStore
	}
	// 仅当已读游标实际推进并提交后，才失效当前用户的未读汇总缓存。
	if advance.message != 0 {
		unreadCommitted(ctx, viewer)
	}
	return items, total, advance, nil
}

// directMessagesRoute 拦截 /api/v2/chat/direct-conversations/{id}/messages，完成鉴权后分发 POST 发送或 GET 历史查询。
func directMessagesRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		return false
	}
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/direct-conversations/")
	if !ok {
		return false
	}
	id, ok := strings.CutSuffix(path, "/messages")
	if !ok || id == "" || strings.Contains(id, "/") {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	// 校验访问令牌并触活当前会话，确保已吊销/过期会话无法访问私信。
	token := accessToken(r)
	if token == "" {
		respond(w, 401, 40101, "请先登录", nil)
		return true
	}
	claims, err := codec.Verify(token, auth.Access)
	if err != nil {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return true
	}
	if n, err := repository.Touch(r.Context(), claims); err != nil || n != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return true
	}
	id, err = url.PathUnescape(id)
	if err != nil {
		respond(w, 400, 40001, "conversation_id 参数错误", nil)
		return true
	}
	conversation, err := strconv.ParseInt(id, 10, 64)
	if err != nil || !publicID.MatchString(id) || conversation > maxSocketID {
		respond(w, 400, 40001, "conversation_id 参数错误", nil)
		return true
	}
	// POST 请求交由私信发送处理器执行。
	if r.Method == http.MethodPost {
		createDirectMessage(w, r, repository, config, claims.UserID, conversation)
		return true
	}
	store, ok := repository.(directHistoryStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	query := parseSessionQuery(r.URL.RawQuery)
	search, valid := parseChatMessageSearch(r.URL.RawQuery)
	if !valid {
		respond(w, 400, 40001, "消息搜索参数错误", nil)
		return true
	}
	// mark_read 默认开启；显式传参时仅接受单一布尔字符串 true/false。
	markRead := true
	if values, present := query["mark_read"]; present {
		if len(values) != 1 || (values[0] != "true" && values[0] != "false") {
			respond(w, 400, 40001, "mark_read 参数错误", nil)
			return true
		}
		markRead = values[0] == "true"
	}
	page := sessionPagination(query)
	items, total, advance, err := store.ListDirectMessages(r.Context(), claims.UserID, conversation, page, markRead, search)
	if errors.Is(err, errDirectConversationForbidden) {
		respond(w, 403, 40301, "无权访问该私聊会话", nil)
		return true
	}
	if errors.Is(err, errDirectExtrasUnavailable) {
		respond(w, 503, 50301, "私信服务暂不可用", nil)
		return true
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	// 若首页拉取推进了已读游标，向对端推送实时已读回执事件。
	publishDirectReadAdvance(r.Context(), config.DirectEvents, claims.UserID, conversation, advance)
	if items == nil {
		items = []DirectMessage{}
	}
	// 规范化消息作者头像 URL，确保输出地址符合当前存储策略。
	for i := range items {
		author := &items[i].Author
		author.AvatarURL, err = normalizeAvatarURL(config.Storage, author.AvatarURL)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code": 200, "message": "success", "data": items,
		"meta": map[string]any{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)},
	})
	return true
}
