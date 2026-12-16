// direct_delete.go 负责私信单条消息软删除的 HTTP 路由处理、Oracle 事务删除与实时删除事件推送。
// 核心流程：鉴权与路径 ID 解析 -> 事务内依次锁会话与锁消息验证发送者归属 -> 软删消息、刷新会话摘要并脱敏通知 -> 失效未读缓存并推送事件。
// 关键不变量：仅发送者本人可删；已删除消息保持幂等成功且返回 recipient=0 避免重复广播；先锁会话再锁消息以维持一致加锁顺序。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// errDirectMessageMissing 与 errDirectDeleteForbidden 分别表示目标私信不存在及无权删除他人私信。
var errDirectMessageMissing = errors.New("direct message missing")
var errDirectDeleteForbidden = errors.New("direct delete forbidden")

// directDeleteSQL 在启动时从嵌入契约加载私信删除事务所需的五条 SQL 语句。
var directDeleteSQL = func() struct {
	LockConversation, LockMessage, DeleteMessage, RefreshConversation, RedactNotification string
} {
	var statements struct {
		LockConversation, LockMessage, DeleteMessage, RefreshConversation, RedactNotification string
	}
	if json.Unmarshal(contracts.DirectMessageDelete, &statements) != nil || statements.RedactNotification == "" {
		panic("invalid direct message delete contract")
	}
	return statements
}()

// directDeleteStore 定义私信删除仓储能力，返回实际需要通知的对端用户 ID（幂等已删时为 0）。
type directDeleteStore interface {
	DeleteDirectMessage(context.Context, int64, int64, int64) (int64, error)
}

// directDeletePublisher 定义私信删除实时事件的广播接口。
type directDeletePublisher interface {
	PublishDirectDeleted(context.Context, int64, int64, int64, int64) error
}

// DeleteDirectMessage 在事务内软删除单条私信、刷新会话最新消息快照并脱敏关联通知；
// 返回对端 recipient ID 供调用方决定是否推送实时删除事件（消息早已删除时返回 0）。
func (s OracleSessions) DeleteDirectMessage(ctx context.Context, actor, conversation, message int64) (int64, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return 0, errSessionStore
	}
	defer tx.Rollback()
	conversationID := sql.Named("conversation_id", conversation)
	messageID := sql.Named("message_id", message)
	userID := sql.Named("user_id", actor)
	var recipient, sender, deleted int64
	// 先锁定会话确认当前用户为合法成员并取出对端用户 ID，保证与发送/更新链路一致的锁序。
	if err = tx.QueryRowContext(ctx, directDeleteSQL.LockConversation, userID, conversationID).Scan(&recipient); errors.Is(err, sql.ErrNoRows) {
		return 0, errDirectConversationForbidden
	} else if err != nil || recipient <= 0 || recipient > maxSocketID || recipient == actor {
		return 0, errSessionStore
	}
	// 再锁定目标消息校验其归属与当前删除状态。
	if err = tx.QueryRowContext(ctx, directDeleteSQL.LockMessage, conversationID, messageID).Scan(&sender, &deleted); errors.Is(err, sql.ErrNoRows) {
		return 0, errDirectMessageMissing
	} else if err != nil {
		return 0, errSessionStore
	}
	if sender != actor {
		return 0, errDirectDeleteForbidden
	}
	// 已经软删除的消息直接回滚只读事务并返回 0，保持接口幂等且不重复推送事件。
	if deleted == 1 {
		if tx.Rollback() != nil {
			return 0, errSessionStore
		}
		return 0, nil
	}
	execOne := func(statement string, args ...any) bool {
		result, err := tx.ExecContext(ctx, statement, args...)
		if err != nil {
			return false
		}
		count, err := result.RowsAffected()
		return err == nil && count == 1
	}
	// 软删除消息并重算会话 last_message 指针，两步均严格要求命中且仅命中 1 行。
	if !execOne(directDeleteSQL.DeleteMessage, conversationID, messageID, userID) ||
		!execOne(directDeleteSQL.RefreshConversation, conversationID) {
		return 0, errSessionStore
	}
	// 脱敏该消息曾产生的站内私信通知内容，避免已撤回正文继续残留于通知列表。
	if _, err := tx.ExecContext(ctx, directDeleteSQL.RedactNotification, messageID, userID); err != nil || tx.Commit() != nil {
		return 0, errSessionStore
	}
	// 事务提交后失效对端未读汇总缓存，保证未读计数及时回落。
	unreadCommitted(ctx, recipient)
	return recipient, nil
}

// directMessageDeleteRoute 匹配并处理 DELETE /api/v2/chat/direct-conversations/{conversation_id}/messages/{message_id}。
func directMessageDeleteRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, events directEventPublisher) bool {
	if r.Method != http.MethodDelete {
		return false
	}
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/direct-conversations/")
	parts := strings.Split(path, "/")
	if !ok || len(parts) != 3 || parts[1] != "messages" || parts[0] == "" || parts[2] == "" {
		return false
	}
	actor, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	// 严格解码并校验路径中的正整数 ID，拒绝非法字符或越界值。
	parse := func(raw string) int64 {
		decoded, err := url.PathUnescape(raw)
		if err != nil || !publicID.MatchString(decoded) {
			return 0
		}
		id, err := strconv.ParseInt(decoded, 10, 64)
		if err != nil || id > maxSocketID {
			return 0
		}
		return id
	}
	conversation, message := parse(parts[0]), parse(parts[2])
	if conversation == 0 {
		respond(w, 400, 40001, "conversation_id 参数错误", nil)
		return true
	}
	if message == 0 {
		respond(w, 400, 40001, "message_id 参数错误", nil)
		return true
	}
	store, ok := repository.(directDeleteStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	recipient, err := store.DeleteDirectMessage(r.Context(), actor, conversation, message)
	switch {
	case err == nil:
		// 仅在本次真正执行了删除（recipient > 0）时广播实时删除事件，投递异常仅打日志。
		if publisher, ok := events.(directDeletePublisher); ok && recipient > 0 {
			if err := publisher.PublishDirectDeleted(r.Context(), actor, recipient, conversation, message); err != nil {
				log.Print("direct deletion delivery unavailable")
			}
		}
		respond(w, 200, 200, "direct message deleted", nil)
	case errors.Is(err, errDirectConversationForbidden):
		respond(w, 403, 40301, "无权访问该私聊会话", nil)
	case errors.Is(err, errDirectDeleteForbidden):
		respond(w, 403, 40301, "无权删除该私信", nil)
	case errors.Is(err, errDirectMessageMissing):
		respond(w, 404, 40401, "私信不存在", nil)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
	return true
}
