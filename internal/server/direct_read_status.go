// direct_read_status.go 负责私聊会话已读状态查询、已读游标单调推进及实时已读回执广播。
// 核心流程：加载聊天实时细节契约 -> GET 查询双方已读游标与未读数，PUT 在事务内校验游标归属、单调推进已读位置并回读状态 -> 广播已读回执。
// 关键不变量：已读游标必须指向本会话内存在的消息且只进不退；仅在游标实际推进时失效未读缓存并以去取消上下文推送实时事件。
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

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// chatRealtimeDetailsDefinition 描述输入状态节流/TTL 及私聊已读与实时投递相关的契约 SQL。
type chatRealtimeDetailsDefinition struct {
	TypingMinIntervalMS int64 `json:"typing_min_interval_ms"`
	TypingTTLMS         int64 `json:"typing_ttl_ms"`
	SQL                 map[string]string
}

// chatRealtimeDetails 在启动时反序列化并校验聊天实时细节契约，缺失关键 SQL 时直接 panic。
var chatRealtimeDetails = func() chatRealtimeDetailsDefinition {
	var contract chatRealtimeDetailsDefinition
	if json.Unmarshal(contracts.ChatRealtimeDetails, &contract) != nil ||
		contract.TypingMinIntervalMS <= 0 || contract.TypingTTLMS <= 0 ||
		contract.SQL["read_status"] == "" || contract.SQL["advance_read"] == "" ||
		contract.SQL["direct_read_delivery"] == "" || contract.SQL["direct_typing_peer"] == "" {
		panic("invalid chat realtime details contract")
	}
	return contract
}()

// markDirectReadSQL 供历史拉取、发消息与显式标记已读三条链路共用的单调推进 SQL；
// errDirectReadCursor 表示客户端传入的已读消息游标不属于当前会话或无效。
var (
	markDirectReadSQL   = chatRealtimeDetails.SQL["advance_read"]
	errDirectReadCursor = errors.New("invalid direct read cursor")
)

// directReadStatus 表示当前用户视角下私聊会话的双方已读游标与本人未读条数。
type directReadStatus struct {
	ConversationID               int64  `json:"conversation_id"`
	LastReadMessageID            *int64 `json:"last_read_message_id"`
	ParticipantLastReadMessageID *int64 `json:"participant_last_read_message_id"`
	UnreadCount                  int64  `json:"unread_count"`
}

// directReadAdvance 记录已提交的已读游标推进结果，供路由层向对端推送实时已读回执。
type directReadAdvance struct {
	target, message int64
}

// directReadStore 定义私聊已读状态查询与游标推进仓储接口。
type directReadStore interface {
	DirectReadStatus(context.Context, int64, int64) (directReadStatus, error)
	AdvanceDirectRead(context.Context, int64, int64, int64) (directReadStatus, directReadAdvance, error)
}

// directReadPublisher 定义私聊已读回执实时推送接口。
type directReadPublisher interface {
	PublishDirectRead(context.Context, int64, int64, int64, int64) error
}

// publishDirectReadAdvance 在已读游标确实前移时向对端异步语义推送已读事件；
// 使用 context.WithoutCancel 避免 HTTP 响应即将完成时过早取消实时投递。
func publishDirectReadAdvance(ctx context.Context, events directEventPublisher, actor, conversation int64, advance directReadAdvance) {
	if publisher, ok := events.(directReadPublisher); ok && advance.message != 0 {
		if err := publisher.PublishDirectRead(context.WithoutCancel(ctx), actor, advance.target, conversation, advance.message); err != nil {
			log.Print("direct read status delivery unavailable")
		}
	}
}

// readDirectStatus 读取指定用户在会话中的本人/对端已读游标及未读计数；未命中行视为无权访问该会话。
func readDirectStatus(ctx context.Context, query notificationQueryer, actor, conversation int64) (directReadStatus, error) {
	var status directReadStatus
	err := query.QueryRowContext(ctx, chatRealtimeDetails.SQL["read_status"], sql.Named("conversation_id", conversation),
		sql.Named("user_id", actor)).Scan(&status.ConversationID, &status.LastReadMessageID, &status.ParticipantLastReadMessageID, &status.UnreadCount)
	if errors.Is(err, sql.ErrNoRows) {
		return directReadStatus{}, errDirectConversationForbidden
	}
	if err != nil {
		return directReadStatus{}, errSessionStore
	}
	return status, nil
}

// advanceDirectRead 在既有事务中单调推进已读游标；仅当新游标大于原值并更新了 1 行时返回 true。
func advanceDirectRead(ctx context.Context, tx *sql.Tx, actor, conversation, message int64) (bool, error) {
	count, err := postTxExecute(ctx, tx, markDirectReadSQL, sql.Named("conversation_id", conversation),
		sql.Named("user_id", actor), sql.Named("last_read_message_id", message))
	if err != nil || count < 0 || count > 1 {
		return false, errSessionStore
	}
	return count == 1, nil
}

// DirectReadStatus 查询私聊会话当前已读状态。
func (s OracleSessions) DirectReadStatus(ctx context.Context, actor, conversation int64) (directReadStatus, error) {
	return readDirectStatus(ctx, s.DB, actor, conversation)
}

// AdvanceDirectRead 事务性地推进私聊已读游标并返回最新状态及待推送的推进回执。
func (s OracleSessions) AdvanceDirectRead(ctx context.Context, actor, conversation, message int64) (directReadStatus, directReadAdvance, error) {
	return advanceDirectReadOn(ctx, s.DB, actor, conversation, message)
}

// advanceDirectReadOn 在事务内锁会话鉴权、确认游标消息存在、推进已读位置并回读最新已读状态。
func advanceDirectReadOn(ctx context.Context, db directTxBeginner, actor, conversation, message int64) (directReadStatus, directReadAdvance, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return directReadStatus{}, directReadAdvance{}, errSessionStore
	}
	defer tx.Rollback()
	var target int64
	// 锁定会话验证参与者身份并取得对端用户 ID。
	err = tx.QueryRowContext(ctx, directSendAccessSQL, sql.Named("user_id", actor), sql.Named("conversation_id", conversation)).Scan(&target)
	if errors.Is(err, sql.ErrNoRows) {
		return directReadStatus{}, directReadAdvance{}, errDirectConversationForbidden
	}
	if err != nil || target < 1 || target > maxSocketID || target == actor {
		return directReadStatus{}, directReadAdvance{}, errSessionStore
	}
	// 复用引用消息校验逻辑确认游标消息确实位于该会话且未删除，防止伪造任意大消息 ID 污染游标。
	if err := validateDirectReply(ctx, tx, conversation, &message); err != nil {
		if errors.Is(err, errDirectReply) {
			err = errDirectReadCursor
		}
		return directReadStatus{}, directReadAdvance{}, err
	}
	changed, err := advanceDirectRead(ctx, tx, actor, conversation, message)
	if err != nil {
		return directReadStatus{}, directReadAdvance{}, err
	}
	status, err := readDirectStatus(ctx, tx, actor, conversation)
	if err != nil {
		return directReadStatus{}, directReadAdvance{}, err
	}
	if tx.Commit() != nil {
		return directReadStatus{}, directReadAdvance{}, errSessionStore
	}
	var advance directReadAdvance
	// 仅在游标真正前移并成功提交后才失效未读汇总缓存并构造实时回执载荷。
	if changed {
		unreadCommitted(ctx, actor)
		advance = directReadAdvance{target, message}
	}
	return status, advance, nil
}

// parseDirectReadCursor 严格解析仅包含单个合法数值字段 last_read_message_id 的 JSON 请求体。
func parseDirectReadCursor(body []byte) int64 {
	var data map[string]json.RawMessage
	if json.Unmarshal(body, &data) != nil || len(data) != 1 || hasTooManyJSONMembers(body, 1) {
		return 0
	}
	return numericChatSocketID(data["last_read_message_id"])
}

// directReadStatusRoute 匹配并处理 GET/PUT /api/v2/chat/direct-conversations/{id}/read-status。
func directReadStatusRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodPut {
		return false
	}
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/direct-conversations/")
	if !ok {
		return false
	}
	rawID, ok := strings.CutSuffix(path, "/read-status")
	if !ok || strings.Contains(rawID, "/") {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	actor, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	conversation := directPathID(rawID)
	if conversation == 0 {
		respond(w, 400, 40001, "conversation_id 参数错误", nil)
		return true
	}
	store, ok := repository.(directReadStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	var status directReadStatus
	var err error
	if r.Method == http.MethodGet {
		status, err = store.DirectReadStatus(r.Context(), actor, conversation)
	} else {
		// 限制请求体不超过 4 KiB 并解析合法游标，成功推进后广播实时已读状态。
		body, readErr := io.ReadAll(io.LimitReader(r.Body, 4097))
		cursor := parseDirectReadCursor(body)
		if readErr != nil || len(body) > 4096 || cursor == 0 {
			respond(w, 400, 40001, "last_read_message_id 参数错误", nil)
			return true
		}
		var advance directReadAdvance
		status, advance, err = store.AdvanceDirectRead(r.Context(), actor, conversation, cursor)
		if err == nil {
			publishDirectReadAdvance(r.Context(), config.DirectEvents, actor, conversation, advance)
		}
	}
	switch {
	case err == nil:
		respond(w, 200, 200, "success", status)
	case errors.Is(err, errDirectConversationForbidden):
		respond(w, 403, 40301, "无权访问该私聊会话", nil)
	case errors.Is(err, errDirectReadCursor):
		respond(w, 400, 40001, "last_read_message_id 参数错误", nil)
	default:
		respond(w, 500, 50001, "服务器内部错误", nil)
	}
	return true
}
