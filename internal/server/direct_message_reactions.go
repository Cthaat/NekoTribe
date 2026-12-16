// direct_message_reactions.go 负责私信单条详情查询与表情表态增删的 HTTP 路由及 Oracle 事务实现。
// 核心流程：匹配单条消息或 reactions 子路径 -> 鉴权与路径 ID 解析 -> 事务内锁会话验证成员资格与目标消息、幂等增删表态并回读完整消息。
// 关键不变量：扩展表 schema 就绪校验在事务前完成；仅当表态实际发生变化（changed==true）时向对端广播实时消息更新事件。
package server

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// directExactStore 定义按会话与消息 ID 精确查询单条私信详情的仓储接口。
type directExactStore interface {
	GetDirectMessage(context.Context, int64, int64, int64, StorageURLPolicy) (DirectMessage, error)
}

// directReactionStore 定义私信表情表态添加与移除的仓储接口。
type directReactionStore interface {
	SetDirectReaction(context.Context, int64, int64, int64, string, bool, StorageURLPolicy) (directReactionResult, error)
}

// directUpdatePublisher 定义私信内容或表态变更后的实时通知发布接口。
type directUpdatePublisher interface {
	PublishDirectUpdated(context.Context, int64, int64, int64, int64) error
}

// directReactionResult 携带表态更新后的最新私信快照、对端用户 ID 以及是否实际产生了变更。
type directReactionResult struct {
	message DirectMessage
	target  int64
	changed bool
}

// SetDirectReaction 校验 emoji 规范性并申请已完成扩展 schema 校验的连接，随后在事务中应用表态变更。
func (s OracleSessions) SetDirectReaction(ctx context.Context, actor, conversation, message int64, emoji string, add bool, storage StorageURLPolicy) (directReactionResult, error) {
	// 防止非 HTTP 入口绕过裁剪检查传入带空白字符或越界长度的 emoji。
	if !validDirectEmoji(emoji) || strings.TrimFunc(emoji, jsTrimSpace) != emoji {
		return directReactionResult{}, errConversationInvalid
	}
	conn, err := s.directExtrasConnection(ctx)
	if err != nil {
		return directReactionResult{}, err
	}
	defer conn.Close()
	return setDirectReactionOn(ctx, conn, actor, conversation, message, emoji, add, storage)
}

// setDirectReactionOn 在事务内锁会话鉴权、确认目标消息存在、执行幂等表态写入并回读最新消息快照。
func setDirectReactionOn(ctx context.Context, connection directTxBeginner, actor, conversation, message int64, emoji string, add bool, storage StorageURLPolicy) (directReactionResult, error) {
	tx, err := connection.BeginTx(ctx, nil)
	if err != nil {
		return directReactionResult{}, errSessionStore
	}
	defer tx.Rollback()
	var target, found int64
	conversationID, messageID, actorID := sql.Named("conversation_id", conversation), sql.Named("message_id", message), sql.Named("user_id", actor)
	// 先锁会话确认当前用户为合法参与者，并提取对端用户 ID 用于后续实时推送。
	err = tx.QueryRowContext(ctx, directSendAccessSQL, actorID, conversationID).Scan(&target)
	if errors.Is(err, sql.ErrNoRows) {
		return directReactionResult{}, errDirectConversationForbidden
	}
	if err != nil || target <= 0 || target > maxSocketID || target == actor {
		return directReactionResult{}, errSessionStore
	}
	// 校验目标消息归属该会话且未被软删除。
	err = tx.QueryRowContext(ctx, directExtrasContract.SQL["query_message"], conversationID, messageID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return directReactionResult{}, errDirectMessageMissing
	}
	if err != nil || found != message {
		return directReactionResult{}, errSessionStore
	}
	query := directExtrasContract.SQL["remove_reaction"]
	if add {
		query = directExtrasContract.SQL["add_reaction"]
	}
	// 增删表态语句本身保持幂等，受影响行数只允许为 0（无变化）或 1（实际新增/删除）。
	changed, err := postTxExecute(ctx, tx, query, messageID, actorID, sql.Named("emoji", emoji))
	if err != nil || changed < 0 || changed > 1 {
		return directReactionResult{}, errSessionStore
	}
	// 在同一事务内回读完整私信及聚合后的最新表态列表再提交。
	result, err := readDirectExactMessage(ctx, tx, actor, conversation, message, storage)
	if err != nil {
		return directReactionResult{}, err
	}
	if tx.Commit() != nil {
		return directReactionResult{}, errSessionStore
	}
	return directReactionResult{message: result, target: target, changed: changed == 1}, nil
}

// directPathID 解码并校验 URL 路径段中的正整数 ID，非法或超过 maxSocketID 时返回 0。
func directPathID(raw string) int64 {
	decoded, err := url.PathUnescape(raw)
	if err != nil || !publicID.MatchString(decoded) {
		return 0
	}
	id, err := strconv.ParseInt(decoded, 10, 64)
	if err != nil || id < 1 || id > maxSocketID {
		return 0
	}
	return id
}

// directMessageExtrasRoute 统一拦截单条私信 GET 查询与 reactions POST/DELETE 表态请求。
func directMessageExtrasRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/direct-conversations/")
	if !ok {
		return false
	}
	parts := strings.Split(path, "/")
	// 仅命中 /{cid}/messages/{mid} (GET) 或 /{cid}/messages/{mid}/reactions (POST|DELETE)。
	exact := len(parts) == 3 && parts[1] == "messages" && r.Method == http.MethodGet
	reaction := len(parts) == 4 && parts[1] == "messages" && parts[3] == "reactions" && (r.Method == http.MethodPost || r.Method == http.MethodDelete)
	if !exact && !reaction {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	actor, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	conversation, message := directPathID(parts[0]), directPathID(parts[2])
	if conversation == 0 || message == 0 {
		respond(w, 400, 40001, "私信参数错误", nil)
		return true
	}
	ctx := r.Context()
	var receipt DirectMessage
	var err error
	if exact {
		if store, ok := repository.(directExactStore); ok {
			receipt, err = store.GetDirectMessage(ctx, actor, conversation, message, config.Storage)
		} else {
			err = errDirectExtrasUnavailable
		}
	} else {
		// 限制表态请求体最多 4 KiB，多读 1 字节用于精确识别超长负载。
		body, readErr := io.ReadAll(io.LimitReader(r.Body, 4097))
		emoji, parseErr := parseDirectReaction(body)
		if readErr != nil || len(body) > 4096 || parseErr != nil {
			respond(w, 400, 40001, "emoji 参数错误", nil)
			return true
		}
		if store, ok := repository.(directReactionStore); ok {
			var result directReactionResult
			result, err = store.SetDirectReaction(ctx, actor, conversation, message, emoji, r.Method == http.MethodPost, config.Storage)
			if err == nil {
				receipt = result.message
				// 仅在表态状态确实变化时广播消息更新事件，推送失败仅记日志不影响主响应。
				if publisher, ok := config.DirectEvents.(directUpdatePublisher); ok && result.changed {
					if err := publisher.PublishDirectUpdated(ctx, actor, result.target, conversation, message); err != nil {
						log.Print("direct message update delivery unavailable")
					}
				}
			}
		} else {
			err = errDirectExtrasUnavailable
		}
	}
	// 统一映射鉴权、缺失、服务未就绪及参数错误到响应码。
	switch {
	case err == nil:
		respond(w, 200, 200, "success", receipt)
	case errors.Is(err, errDirectConversationForbidden):
		respond(w, 403, 40301, "无权访问该私聊会话", nil)
	case errors.Is(err, errDirectMessageMissing):
		respond(w, 404, 40401, "私信不存在", nil)
	case errors.Is(err, errDirectExtrasUnavailable):
		respond(w, 503, 50301, "私信服务暂不可用", nil)
	case errors.Is(err, errConversationInvalid):
		respond(w, 400, 40001, "私信参数错误", nil)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
	return true
}
