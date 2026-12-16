// 文件职责：处理群组频道消息发送（POST /api/v2/chat/channels/{id}/messages）以及频道房间实时事件发布（Redis Pub/Sub）。
// 核心流程：解析与校验消息正文/引用/话题根/去重附件 -> 事务内依次获取群锁、成员锁、话题根或引用消息锁、按 ID 排序的媒体资产锁 ->
// 写入消息与媒体关联并更新频道摘要 -> 回读完整消息、提交事务并触发未读变更 -> 将去观察者化消息发布至 ws:chat:channel:{id}。
// 关键不变量：锁获取遵循“群 -> 成员 -> 话题根 -> 被引用子消息 -> 排序媒体资产”的全局偏序以防死锁；
// 广播消息经 neutralChatMessage 剥离个人权限与关系字段，避免跨用户泄漏观察者状态。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"
)

// chatSendInput 封装发送频道消息所需的已校验输入载荷及话题特性配置。
type chatSendInput struct {
	content           string
	reply, threadRoot *int64
	media             []int64
	thread            chatThreadConfig
}

// chatSendStore 定义发送频道消息的持久化仓储接口。
type chatSendStore interface {
	SendChatMessage(context.Context, int64, int64, chatSendInput, StorageURLPolicy) (chatMessage, error)
}

var (
	// errChatCannotSpeak 表示成员被禁言或非管理员试图在公告频道发言。
	errChatCannotSpeak     = errors.New("cannot speak in channel")
	// errChatUnsupportedKind 表示目标频道类型（如语音/视频频道）不支持发送文字消息。
	errChatUnsupportedKind = errors.New("channel does not support text")
	// errChatReply 表示引用的目标消息不存在、已删除或对当前观察者不可见。
	errChatReply           = errors.New("invalid reply")
	// errChatAttachment 表示引用的媒体资产不属于当前用户、未就绪或违反私密媒体绑定约束。
	errChatAttachment      = errors.New("invalid attachment")
)

// chatSendAccessSQL 查询频道归属群组、频道类型、成员发言状态及管理权限，被发送与变更逻辑共用。
const chatSendAccessSQL = `SELECT c.group_id,c.channel_type,gm.status,
CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END
FROM n_chat_channels c JOIN n_group_members gm ON gm.group_id=c.group_id
WHERE c.channel_id=:channel_id AND gm.user_id=:user_id`

// chatSendReplySQL 锁定普通回复的目标消息，防止校验后被并发删除。
const chatSendReplySQL = `SELECT message_id FROM n_chat_messages
WHERE message_id=:message_id AND channel_id=:channel_id AND is_deleted=0 FOR UPDATE`

// chatSendMediaSQL 校验媒体资产归属当前发送者且状态为 ready，并加行锁以防并发绑定或删除。
const chatSendMediaSQL = `SELECT media_id,storage_key FROM n_media_assets
WHERE media_id=:media_id AND owner_user_id=:user_id AND status='ready' FOR UPDATE`

// chatSendInsertSQL 写入普通频道文本消息（非话题回复）。
const chatSendInsertSQL = `INSERT INTO n_chat_messages
(message_id,channel_id,group_id,author_id,message_type,content,reply_to_message_id)
VALUES (:message_id,:channel_id,:group_id,:user_id,'text',:content,:reply)`

// chatSendAttachSQL 按前端传入顺序将媒体附件绑定至新消息。
const chatSendAttachSQL = `INSERT INTO n_chat_message_media (chat_message_media_id,message_id,media_id,position)
VALUES (seq_chat_message_media_id.NEXTVAL,:message_id,:media_id,:position)`

// chatSendSummarySQL 原子推进频道最新消息指针与消息总数。
const chatSendSummarySQL = `UPDATE n_chat_channels SET last_message_id=:message_id,
last_message_at=CURRENT_TIMESTAMP,message_count=message_count+1,updated_at=CURRENT_TIMESTAMP
WHERE channel_id=:channel_id AND is_deleted=0`

// SendChatMessage 在单事务内完成权限/风控校验、目标消息与媒体资产加锁、消息落库、频道摘要更新与回读。
// 当携带 threadRoot 时，将无权访问频道统一折叠为 errChatThreadMissing（404）以防止探测私密频道话题，
// 并要求数据库话题列与 B22 目录校验全部就绪后方可写入。
func (s OracleSessions) SendChatMessage(ctx context.Context, user, channel int64, input chatSendInput, storage StorageURLPolicy) (chatMessage, error) {
	var message chatMessage
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return message, errSessionStore
	}
	defer tx.Rollback()
	if err := lockChatChannelAccess(ctx, tx, user, channel); err != nil {
		// 话题回复路径对无权访问的频道返回 404，避免通过错误码差异泄露私密频道或话题存在性。
		if input.threadRoot != nil && errors.Is(err, errChatGroupForbidden) {
			return message, errChatThreadMissing
		}
		return message, err
	}

	channelBind, userBind := sql.Named("channel_id", channel), sql.Named("user_id", user)
	var group, manage int64
	var kind, status string
	if err := tx.QueryRowContext(ctx, chatSendAccessSQL, channelBind, userBind).Scan(&group, &kind, &status, &manage); err != nil {
		return message, errSessionStore
	}
	// 仅 active 成员可发言，且公告频道（announcement）只允许群管理员发帖。
	if status != "active" || kind == "announcement" && manage != 1 {
		return message, errChatCannotSpeak
	}
	if kind != "text" && kind != "announcement" {
		return message, errChatUnsupportedKind
	}

	// 检查用户全局发布权限（如账号封禁/禁言策略）。
	if err := checkPublishAccess(ctx, tx, user); err != nil {
		return message, err
	}
	threaded, err := chatThreadColumn(ctx, tx)
	if err != nil {
		return message, err
	}
	var found int64
	if input.threadRoot != nil {
		// 话题回复写入必须同时满足：表列存在、读写开关均开启、以及话题目录与时区基线就绪。
		if !threaded || !input.thread.enabled || !input.thread.writeEnabled || readyChatThread(ctx, tx, input.thread) != nil {
			return message, errChatThreadUnavailable
		}
		if err := lockChatThreadTargets(ctx, tx, input, user, channel, group); err != nil {
			return message, err
		}
	} else if input.reply != nil {
		// 非话题引用在存在话题列时需附带观察者可见性守卫，禁止引用不可见或已被屏蔽的消息。
		view := threadViewer(ctx, user)
		query := chatSendReplySQL
		if threaded {
			query = chatThreadLegacyLockSQL(query, view)
		}
		err := tx.QueryRowContext(ctx, query, view.binds(query, sql.Named("message_id", *input.reply), channelBind)...).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return message, errChatReply
		}
		if err != nil {
			return message, errSessionStore
		}
	}
	// Lock assets in ID order across concurrent sends while preserving input order on insert.
	mediaLocks := slices.Clone(input.media)
	slices.Sort(mediaLocks)
	for _, media := range mediaLocks {
		var key sql.NullString
		mediaBind := sql.Named("media_id", media)
		err := tx.QueryRowContext(ctx, chatSendMediaSQL, mediaBind, userBind).Scan(&found, &key)
		if errors.Is(err, sql.ErrNoRows) {
			return message, errChatAttachment
		}
		if err != nil {
			return message, errSessionStore
		}
		// 校验私密媒体资产仅限绑定到 chat 场景且未被其他不兼容资源复用。
		if err := checkPrivateMediaBinding(ctx, tx, key.String, "chat", mediaBind, 0, errChatAttachment); err != nil {
			return message, err
		}
	}

	var id int64
	if err := tx.QueryRowContext(ctx, "SELECT seq_chat_message_id.NEXTVAL FROM dual").Scan(&id); err != nil || id < 1 || id > maxSocketID {
		return message, errSessionStore
	}
	messageBind := sql.Named("message_id", id)
	insertSQL := chatSendInsertSQL
	binds := []any{messageBind, channelBind, sql.Named("group_id", group), userBind,
		sql.Named("content", input.content), sql.Named("reply", input.reply)}
	if input.threadRoot != nil {
		insertSQL = chatThreadSendInsertSQL
		binds = append(binds, sql.Named("thread_root_id", *input.threadRoot))
	}
	if writeOneChatRow(ctx, tx, insertSQL, binds...) != nil {
		return message, errSessionStore
	}
	for position, media := range input.media {
		if writeOneChatRow(ctx, tx, chatSendAttachSQL, messageBind, sql.Named("media_id", media), sql.Named("position", position+1)) != nil {
			return message, errSessionStore
		}
	}
	if writeOneChatRow(ctx, tx, chatSendSummarySQL, messageBind, channelBind) != nil {
		return message, errSessionStore
	}
	message, err = readChatMessage(ctx, tx, user, channel, id, manage == 1, threaded, storage)
	if err != nil || tx.Commit() != nil {
		return chatMessage{}, errSessionStore
	}
	s.unreadChannelChanged(ctx, channel)
	return message, nil
}

// reservedChatForward 与 invalidChatThreadRoot 用于在候选特性启用时标识需按 v2 错误格式响应的参数拒绝原因。
const reservedChatForward = "forward_from_message_id 暂不支持"
const invalidChatThreadRoot = "thread_root_id 参数错误"

// parseChatSend 解析发送消息 JSON 请求体，校验正文长度（<=4000 字节）、回复 ID、去重附件列表（<=32 项）
// 以及候选模式下对保留字段 forward_from_message_id 和 thread_root_id 的精确整数解析。
func parseChatSend(r *http.Request, candidate bool) (chatSendInput, string) {
	var input chatSendInput
	raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	var body map[string]any
	if err != nil || len(raw) > 1<<20 || json.Unmarshal(raw, &body) != nil || body == nil {
		return input, "请求体格式错误"
	}
	if _, supplied := body["forward_from_message_id"]; candidate && supplied {
		return input, reservedChatForward
	}
	if _, supplied := body["thread_root_id"]; candidate && supplied {
		// Re-read the exact JSON integer to avoid accepting numbers rounded by
		// the legacy field decoder near the safe integer boundary.
		var exact map[string]json.RawMessage
		var id int64
		if json.Unmarshal(raw, &exact) != nil || json.Unmarshal(exact["thread_root_id"], &id) != nil || !usableChatReadID(id) {
			return input, invalidChatThreadRoot
		}
		input.threadRoot = &id
	}
	if value := body["content"]; value != nil {
		text, ok := value.(string)
		if !ok {
			return input, "content 参数错误"
		}
		input.content = strings.TrimFunc(text, jsTrimSpace)
	}
	if len(input.content) > 4000 {
		return input, "content 超过最大长度"
	}
	if value := body["reply_to_message_id"]; value != nil {
		id, ok := chatSendID(value)
		if !ok {
			return input, "reply_to_message_id 参数错误"
		}
		input.reply = &id
	}
	if value, supplied := body["media_ids"]; supplied {
		items, ok := value.([]any)
		if !ok || len(items) > 32 {
			return input, "media_ids 参数错误"
		}
		seen := make(map[int64]bool, len(items))
		for _, item := range items {
			id, ok := chatSendID(item)
			if !ok || seen[id] {
				return input, "media_ids 参数错误"
			}
			seen[id] = true
			input.media = append(input.media, id)
		}
	}
	if input.content == "" && len(input.media) == 0 {
		return input, "消息内容或附件不能为空"
	}
	return input, ""
}

// chatSendID 从 JSON 解码后的 float64 提取安全整数范围内的正整数 ID（1..maxSocketID）。
func chatSendID(value any) (int64, bool) {
	number, ok := value.(float64)
	if !ok || number < 1 || number > maxSocketID || float64(int64(number)) != number {
		return 0, false
	}
	return int64(number), true
}

// sendChatMessage 处理 POST /api/v2/chat/channels/{id}/messages：解析载荷、校验话题写开关、
// 持久化消息并在成功后异步广播 chat_message 事件。
func sendChatMessage(w http.ResponseWriter, r *http.Request, repository SessionRepository, config RefreshConfig, user, channel int64) {
	// 只要启用了任一 R2/B22 候选能力，就激活对 thread_root_id 和保留字段 forward_from_message_id 的解析校验。
	candidate := config.chatThread.enabled || config.chatThread.writeEnabled || config.chatGlobalSearch.enabled || config.callHistory.read || config.callHistory.record
	input, failure := parseChatSend(r, candidate)
	// 涉及话题根或保留转发字段的请求统一切换为 v2 错误包装器，以保持新契约错误格式与 no-store 头。
	if input.threadRoot != nil || failure == invalidChatThreadRoot || failure == reservedChatForward {
		w = chatReadResponseWriter{w, r.URL.EscapedPath()}
	}
	if failure != "" {
		respond(w, 400, 40001, failure, nil)
		return
	}
	input.thread = config.chatThread
	if input.threadRoot != nil && (!input.thread.enabled || !input.thread.writeEnabled) {
		respond(w, 503, 50301, "聊天暂不可用", nil)
		return
	}
	store, ok := repository.(chatSendStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	message, err := store.SendChatMessage(r.Context(), user, channel, input, config.Storage)
	switch {
	case errors.Is(err, errChatThreadMissing):
		respond(w, 404, 40401, "聊天消息不存在", nil)
	case errors.Is(err, errChatThreadUnavailable):
		respond(w, 503, 50301, "聊天暂不可用", nil)
	case errors.Is(err, errPublishForbidden):
		respond(w, 403, 40301, publishPolicy.Message, nil)
	case errors.Is(err, errChatGroupForbidden):
		respond(w, 403, 40301, "无权访问该聊天频道", nil)
	case errors.Is(err, errChatCannotSpeak):
		respond(w, 403, 40301, "当前群组状态不允许发送消息", nil)
	case errors.Is(err, errChatUnsupportedKind):
		respond(w, 400, 40001, "该频道类型暂不支持文字消息", nil)
	case errors.Is(err, errChatReply):
		respond(w, 400, 40001, "回复消息不存在", nil)
	case errors.Is(err, errChatAttachment):
		respond(w, 400, 40001, "附件不存在或无权使用", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		publisher, ok := config.ChatChannelEvents.(chatMessagePublisher)
		if !ok {
			publisher, ok = config.NotificationPublisher.(chatMessagePublisher)
		}
		if !ok || publisher.PublishChatMessage(context.WithoutCancel(r.Context()), message) != nil {
			log.Print("chat message delivery unavailable")
		}
		respond(w, 200, 200, "chat message created", message)
	}
}

// chatMessagePublisher 定义新建频道消息的实时发布接口。
type chatMessagePublisher interface {
	PublishChatMessage(context.Context, chatMessage) error
}

// chatRoomEvent 表示待广播至频道房间的统一消息变更事件（新建/更新/回应/删除）。
type chatRoomEvent struct {
	channel   int64
	kind      string
	messageID int64
	message   *chatMessage
}

// chatRoomPublisher 定义频道房间级事件的通用发布接口。
type chatRoomPublisher interface {
	PublishChatRoomEvent(context.Context, chatRoomEvent) error
}

// PublishChatMessage 将新建频道消息封装为 chat_message 房间事件并发布到 Redis Pub/Sub。
func (p *UserEventPublisher) PublishChatMessage(ctx context.Context, message chatMessage) error {
	return p.PublishChatRoomEvent(ctx, chatRoomEvent{channel: message.ChannelID, kind: "chat_message", messageID: message.ID, message: &message})
}

// PublishChatRoomEvent 编码并向目标频道的 Redis 频道发布房间事件帧。
func (p *UserEventPublisher) PublishChatRoomEvent(ctx context.Context, event chatRoomEvent) error {
	if p == nil || p.clock == nil {
		return errNotificationEvent
	}
	payload, err := encodeChatRoomEvent(event, p.serverID, p.clock().UnixMilli())
	if err != nil {
		return err
	}
	return p.publishChatRoomPayload(ctx, event.channel, payload)
}

// encodeChatRoomEvent 校验事件归属一致性、将附带消息去观察者化（viewer_neutral=true）并序列化为 WebSocket 帧。
func encodeChatRoomEvent(event chatRoomEvent, serverID string, timestamp int64) ([]byte, error) {
	if serverID == "" || !usableChatReadID(event.channel) || !usableChatReadID(event.messageID) {
		return nil, errNotificationEvent
	}
	data := map[string]any{"channel_id": event.channel, "server_id": serverID}
	if event.message != nil {
		message := *event.message
		if message.ChannelID != event.channel || message.ID != event.messageID {
			return nil, errNotificationEvent
		}
		message = neutralChatMessage(message)
		data["message"] = message
		data["viewer_neutral"] = true
	} else {
		data["message_id"] = event.messageID
	}
	return encodeChatRoomData(event.channel, event.kind, data, timestamp)
}

// neutralChatMessage 剥离消息中与特定查看者相关的权限、好友/拉黑关系及个人回应标记，
// 使广播副本可安全扇出给同一频道内的所有订阅者。
func neutralChatMessage(message chatMessage) chatMessage {
	message.CanDelete, message.CanPin = false, false
	message.Author.Relationship = SelfRelationship{Relation: "none"}
	message.Reactions = slices.Clone(message.Reactions)
	for i := range message.Reactions {
		message.Reactions[i].Reacted = false
	}
	return message
}

// publishChatRoomData 编码并发布非消息实体的频道房间事件（如 typing 信号）。
func (p *UserEventPublisher) publishChatRoomData(ctx context.Context, channel int64, kind string, data map[string]any) error {
	if p == nil || p.client == nil || p.clock == nil || p.serverID == "" || channel < 1 || channel > maxSocketID {
		return errNotificationEvent
	}
	payload, err := encodeChatRoomData(channel, kind, data, p.clock().UnixMilli())
	if err != nil {
		return err
	}
	return p.publishChatRoomPayload(ctx, channel, payload)
}

// encodeChatRoomData 组装外层 WebSocket 事件包络（输入状态事件不带 room 字段），
// 并强制校验序列化大小 <= 256 KiB 且能通过消费端 parseChatSocketEvent 校验。
func encodeChatRoomData(channel int64, kind string, data map[string]any, timestamp int64) ([]byte, error) {
	frame := map[string]any{"type": kind, "timestamp": timestamp, "data": data}
	if !isTypingEvent(kind) {
		frame["room"] = chatSocketRoom(channel)
	}
	payload, err := json.Marshal(frame)
	if err != nil || len(payload) > 262144 || !validChatSocketEvent(channel, payload) {
		return nil, errNotificationEvent
	}
	return payload, nil
}

// publishChatRoomPayload 在 1500ms 超时预算内将编码后的事件帧发布至 Redis 主题 ws:chat:channel:{id}。
func (p *UserEventPublisher) publishChatRoomPayload(ctx context.Context, channel int64, payload []byte) error {
	if p == nil || p.client == nil {
		return errNotificationEvent
	}
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	if p.client.Publish(ctx, fmt.Sprintf("ws:chat:channel:%d", channel), payload).Err() != nil {
		return errNotificationEvent
	}
	return nil
}
