// 文件职责：处理已发送频道消息的各类写变更——编辑正文（PATCH）、软删除（DELETE）、置顶切换（PUT pin-status）
// 以及表情回应增删（POST/DELETE reactions）。
// 核心流程：反查消息所属频道 -> 加频道与成员锁并锁定目标消息行（附带话题可见性守卫）-> 按操作类型执行细粒度权限校验 ->
// 落库并维护频道摘要/回读消息 -> 提交后触发未读变更并向频道房间发布实时 WebSocket 事件。
// 关键不变量：删除消息后必须重算频道消息数与最新消息摘要（话题模式下排除孤儿回复），且实时事件推送使用 WithoutCancel 避免客户端断连中断广播。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"unicode/utf16"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// chatMutation 封装对单条频道消息的变更请求（kind 取值 edit/delete/pin/react/unreact）。
type chatMutation struct {
	kind    string
	content string
	pinned  bool
	emoji   string
}

// chatMutationResult 承载变更落库后的所属频道 ID 及最新消息投影（删除操作仅填充 channel）。
type chatMutationResult struct {
	channel int64
	message chatMessage
}

// chatMutationStore 定义频道消息写变更的仓储接口。
type chatMutationStore interface {
	MutateChatMessage(context.Context, int64, int64, chatMutation, StorageURLPolicy) (chatMutationResult, error)
}

var (
	// errChatMessageMissing 表示目标消息不存在、已软删除、类型不支持编辑或对当前观察者不可见。
	errChatMessageMissing    = errors.New("chat message missing")
	// errChatMutationForbidden 表示用户虽有权访问频道，但缺乏执行本次消息操作的角色或作者身份。
	errChatMutationForbidden = errors.New("chat message mutation forbidden")
)

// chatMutationChannelSQL 在加锁前根据 message_id 反查未删除消息所属频道。
const chatMutationChannelSQL = `SELECT channel_id FROM n_chat_messages WHERE message_id=:message_id AND is_deleted=0`

// chatReactionAddSQL 幂等添加单条 emoji 表情回应。
const chatReactionAddSQL = `MERGE INTO n_chat_message_reactions r
USING (SELECT :message_id AS message_id,:user_id AS user_id,:emoji AS emoji FROM dual) src
ON (r.message_id=src.message_id AND r.user_id=src.user_id AND r.emoji=src.emoji)
WHEN NOT MATCHED THEN INSERT (message_id,user_id,emoji) VALUES (src.message_id,src.user_id,src.emoji)`

// chatReactionRemoveSQL 幂等移除当前用户在目标消息上的指定 emoji 回应。
const chatReactionRemoveSQL = `DELETE FROM n_chat_message_reactions WHERE message_id=:message_id AND user_id=:user_id AND emoji=:emoji`

// chatMutationTargetSQL 在持群/成员锁后对目标消息加行锁并读取作者与消息类型，防止并发删改竞态。
const chatMutationTargetSQL = `SELECT author_id,message_type FROM n_chat_messages
WHERE message_id=:message_id AND channel_id=:channel_id AND is_deleted=0 FOR UPDATE`

// chatEditSQL 更新文本消息正文并记录 edited_at。
const chatEditSQL = `UPDATE n_chat_messages SET content=:content,edited_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
WHERE message_id=:message_id AND is_deleted=0`

// chatPinSQL 更新消息置顶状态。
const chatPinSQL = `UPDATE n_chat_messages SET is_pinned=:is_pinned,updated_at=CURRENT_TIMESTAMP
WHERE message_id=:message_id AND is_deleted=0`

// chatDeleteSQL 对消息执行软删除并审计记录删除操作者与时间。
const chatDeleteSQL = `UPDATE n_chat_messages SET is_deleted=1,deleted_by=:user_id,deleted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
WHERE message_id=:message_id AND is_deleted=0`

// chatDeleteSummarySQL 在非话题表结构下维护删除后的频道消息计数；仅当被删消息正好是最新消息时回退 last_message_id/at。
const chatDeleteSummarySQL = `UPDATE n_chat_channels c
SET message_count=GREATEST(c.message_count-1,0),
last_message_id=CASE WHEN c.last_message_id=:message_id THEN
 (SELECT MAX(m.message_id) FROM n_chat_messages m WHERE m.channel_id=c.channel_id AND m.is_deleted=0)
 ELSE c.last_message_id END,
last_message_at=CASE WHEN c.last_message_id=:message_id THEN
 (SELECT MAX(m.created_at) KEEP (DENSE_RANK LAST ORDER BY m.message_id) FROM n_chat_messages m
  WHERE m.channel_id=c.channel_id AND m.is_deleted=0)
 ELSE c.last_message_at END,
updated_at=CURRENT_TIMESTAMP WHERE c.channel_id=:channel_id AND c.is_deleted=0`

// chatDeleteThreadSummarySQL 在话题模式下全量重算频道摘要：若删除的是话题根消息，其孤儿子回复会被
// chatThreadRootGuard 同步排除在计数与最新消息之外，确保频道摘要与根存活不变量一致。
var chatDeleteThreadSummarySQL = `UPDATE n_chat_channels c
SET (message_count,last_message_id,last_message_at)=(
 SELECT COUNT(*),MAX(m.message_id),MAX(m.created_at) KEEP (DENSE_RANK LAST ORDER BY m.message_id)
 FROM n_chat_messages m WHERE m.channel_id=c.channel_id AND m.group_id=c.group_id
 AND m.is_deleted=0` + chatThreadRootGuard("m") + `),
updated_at=CURRENT_TIMESTAMP WHERE c.channel_id=:channel_id AND c.is_deleted=0`

// MutateChatMessage 在单事务内完成消息编辑、删除、置顶或表情回应，并按操作类型校验权限矩阵：
// edit（仅文本消息+作者本人+active 未禁言+全局发布策略）；delete（作者或管理员）；pin（仅管理员）；react/unreact（频道可达成员）。
func (s OracleSessions) MutateChatMessage(ctx context.Context, user, id int64, change chatMutation, storage StorageURLPolicy) (chatMutationResult, error) {
	var out chatMutationResult
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return out, errSessionStore
	}
	defer tx.Rollback()
	messageBind, userBind := sql.Named("message_id", id), sql.Named("user_id", user)
	err = tx.QueryRowContext(ctx, chatMutationChannelSQL, messageBind).Scan(&out.channel)
	if errors.Is(err, sql.ErrNoRows) {
		return out, errChatMessageMissing
	}
	if err != nil {
		return out, errSessionStore
	}
	if err := lockChatChannelAccess(ctx, tx, user, out.channel); err != nil {
		return out, err
	}
	channelBind := sql.Named("channel_id", out.channel)
	var group, manage, author int64
	var channelType, status, messageType string
	if err := tx.QueryRowContext(ctx, chatSendAccessSQL, channelBind, userBind).Scan(&group, &channelType, &status, &manage); err != nil {
		return out, errSessionStore
	}
	threaded, err := chatThreadColumn(ctx, tx)
	if err != nil {
		return out, err
	}
	view := threadViewer(ctx, user)
	targetSQL := chatMutationTargetSQL
	// 话题模式下锁行查询附带观察者可见性守卫，阻止对不可见（被拉黑/入群前/孤儿）消息执行任何写操作。
	if threaded {
		targetSQL = chatThreadLegacyLockSQL(targetSQL, view)
	}
	err = tx.QueryRowContext(ctx, targetSQL, view.binds(targetSQL, messageBind, channelBind)...).Scan(&author, &messageType)
	if errors.Is(err, sql.ErrNoRows) {
		return out, errChatMessageMissing
	}
	if err != nil {
		return out, errSessionStore
	}

	var query string
	args := []any{messageBind}
	switch change.kind {
	case "edit":
		// 系统消息不可编辑；禁言成员与非作者均无编辑权限，同时受全局发布风控策略约束。
		if messageType != "text" {
			return out, errChatMessageMissing
		}
		if author != user || status != "active" {
			return out, errChatMutationForbidden
		}
		if err := checkPublishAccess(ctx, tx, user); err != nil {
			return out, err
		}
		query = chatEditSQL
		args = append(args, sql.Named("content", change.content))
	case "delete":
		if author != user && manage != 1 {
			return out, errChatMutationForbidden
		}
		query = chatDeleteSQL
		args = append(args, userBind)
	case "pin":
		if manage != 1 {
			return out, errChatMutationForbidden
		}
		query = chatPinSQL
		args = append(args, sql.Named("is_pinned", chatPrivateFlag(change.pinned)))
	case "react", "unreact":
		query = chatReactionAddSQL
		if change.kind == "unreact" {
			query = chatReactionRemoveSQL
		}
		args = append(args, userBind, sql.Named("emoji", change.emoji))
	default:
		return out, errSessionStore
	}
	// 表情回应的 MERGE/DELETE 允许影响 0 行以实现幂等；其余变更必须精确影响 1 行。
	if change.kind == "react" || change.kind == "unreact" {
		if _, err := tx.ExecContext(ctx, query, args...); err != nil {
			return out, errSessionStore
		}
	} else if err := writeOneChatRow(ctx, tx, query, args...); err != nil {
		return out, err
	}
	if change.kind == "delete" {
		summarySQL, binds := chatDeleteSummarySQL, []any{messageBind, channelBind}
		if threaded {
			summarySQL, binds = chatDeleteThreadSummarySQL, []any{channelBind}
		}
		if err := writeOneChatRow(ctx, tx, summarySQL, binds...); err != nil {
			return out, err
		}
	} else {
		out.message, err = readChatMessage(ctx, tx, user, out.channel, id, manage == 1, threaded, storage)
		if err != nil {
			return out, err
		}
	}
	if tx.Commit() != nil {
		return chatMutationResult{}, errSessionStore
	}
	if change.kind == "delete" {
		s.unreadChannelChanged(ctx, out.channel)
	}
	return out, nil
}

// writeOneChatRow 执行写语句并断言精确影响 1 行，确保所有非幂等更新未因并发条件失效而静默跳过。
func writeOneChatRow(ctx context.Context, tx *sql.Tx, query string, args ...any) error {
	result, err := tx.ExecContext(ctx, query, args...)
	if err != nil {
		return errSessionStore
	}
	if rows, err := result.RowsAffected(); err != nil || rows != 1 {
		return errSessionStore
	}
	return nil
}

// readChatMessage 在事务内回读单条完整消息（含话题统计、规范化头像、媒体附件与聚合表情回应）。
func readChatMessage(ctx context.Context, tx *sql.Tx, viewer, channel, id int64, manage, threaded bool, storage StorageURLPolicy) (chatMessage, error) {
	view := threadViewer(ctx, viewer)
	query := chatThreadLegacyMessageSQL(chatMessageByIDSQL, threaded, view)
	message, err := scanLegacyChatMessage(tx.QueryRowContext(ctx, query, view.binds(query, sql.Named("viewer_id", viewer),
		sql.Named("channel_id", channel), sql.Named("message_id", id))...), viewer, manage, threaded, nil)
	if err != nil {
		return chatMessage{}, errSessionStore
	}
	message.Author.AvatarURL, err = normalizeAvatarURL(storage, message.Author.AvatarURL)
	items := []chatMessage{message}
	if err != nil || loadChatMessageDetails(ctx, tx, viewer, items, storage) != nil {
		return chatMessage{}, errSessionStore
	}
	return items[0], nil
}

// chatMutationRoute 路由并处理 /api/v2/chat/messages/{id}[/pin-status|/reactions] 的编辑、删除、置顶与回应请求。
// 事务成功后会将对应事件发布到频道房间（优先 ChatChannelEvents，回退 NotificationPublisher），推送失败仅记录日志不影响 HTTP 200。
func chatMutationRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/messages/")
	if !ok {
		return false
	}
	raw := path
	change := chatMutation{}
	message := ""
	reactionID, reactions := strings.CutSuffix(path, "/reactions")
	switch {
	case reactions && r.Method == http.MethodPost:
		raw, change.kind, message = reactionID, "react", "chat reaction created"
	case reactions && r.Method == http.MethodDelete:
		raw, change.kind, message = reactionID, "unreact", "chat reaction deleted"
	case r.Method == http.MethodPatch:
		change.kind, message = "edit", "chat message updated"
	case r.Method == http.MethodDelete:
		change.kind, message = "delete", "chat message deleted"
	case r.Method == http.MethodPut:
		var matched bool
		raw, matched = strings.CutSuffix(path, "/pin-status")
		if !matched {
			return false
		}
		change.kind, message = "pin", "chat message pin status updated"
	default:
		return false
	}
	if raw == "" || strings.Contains(raw, "/") {
		return false
	}
	user, id, valid := interactionIdentity(w, r, codec, repository, raw)
	if !valid {
		return true
	}
	if change.kind != "delete" {
		raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
		var body map[string]any
		if err != nil || len(raw) > 1<<20 || json.Unmarshal(raw, &body) != nil || body == nil {
			respond(w, 400, 40001, "请求体格式错误", nil)
			return true
		}
		switch change.kind {
		case "edit":
			content, _ := body["content"].(string)
			change.content = strings.TrimFunc(content, jsTrimSpace)
			if change.content == "" || len(change.content) > 4000 {
				respond(w, 400, 40001, "content 参数错误", nil)
				return true
			}
		case "pin":
			change.pinned = chatChannelBoolean(body["is_pinned"])
		case "react", "unreact":
			emoji, _ := body["emoji"].(string)
			change.emoji = strings.TrimFunc(emoji, jsTrimSpace)
			// 同时限制 UTF-8 字节长度（<=32）与 UTF-16 码元长度（<=16），与数据库列宽和 JS/Flutter 校验保持一致。
			if change.emoji == "" || len(change.emoji) > 32 || len(utf16.Encode([]rune(change.emoji))) > 16 {
				respond(w, 400, 40001, "emoji 参数错误", nil)
				return true
			}
		}
	}
	store, ok := repository.(chatMutationStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	out, err := store.MutateChatMessage(r.Context(), user, id, change, config.Storage)
	switch {
	case errors.Is(err, errChatThreadUnavailable):
		respond(w, 503, 50301, "聊天暂不可用", nil)
	case errors.Is(err, errChatMessageMissing):
		respond(w, 404, 40401, "聊天消息不存在", nil)
	case errors.Is(err, errPublishForbidden):
		respond(w, 403, 40301, publishPolicy.Message, nil)
	case errors.Is(err, errChatGroupForbidden), errors.Is(err, errChatMutationForbidden):
		respond(w, 403, 40301, "无权操作该聊天消息", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		var data any
		event := chatRoomEvent{channel: out.channel, kind: "chat_message_deleted", messageID: id}
		if change.kind != "delete" {
			data = out.message
			event.kind = "chat_message_updated"
			if change.kind == "react" || change.kind == "unreact" {
				event.kind = "chat_reaction_updated"
			}
			event.message = &out.message
		}
		publisher, ok := config.ChatChannelEvents.(chatRoomPublisher)
		if !ok {
			publisher, ok = config.NotificationPublisher.(chatRoomPublisher)
		}
		// 使用 WithoutCancel 脱离 HTTP 请求生命周期，确保客户端提前断开时房间广播仍能发往 Redis。
		if !ok || publisher.PublishChatRoomEvent(context.WithoutCancel(r.Context()), event) != nil {
			log.Print("chat message delivery unavailable")
		}
		respond(w, 200, 200, message, data)
	}
	return true
}
