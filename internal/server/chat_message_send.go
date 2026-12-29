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
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

type chatSendInput struct {
	idempotencyKey, bodyDigest string
	content                    string
	reply, threadRoot          *int64
	media                      []int64
	thread                     chatThreadConfig
}

type chatSendStore interface {
	SendChatMessage(context.Context, int64, int64, chatSendInput, StorageURLPolicy) (chatMessage, error)
}

var (
	errChatCannotSpeak     = errors.New("cannot speak in channel")
	errChatUnsupportedKind = errors.New("channel does not support text")
	errChatReply           = errors.New("invalid reply")
	errChatAttachment      = errors.New("invalid attachment")
	errChatKeyConflict     = errors.New("message idempotency conflict")
	errChatKeyUnavailable  = errors.New("message idempotency unavailable")
	errChatCommitUnknown   = errors.New("message commit outcome unknown")
)

const chatSendAccessSQL = `SELECT c.group_id,c.channel_type,gm.status,
CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END
FROM n_chat_channels c JOIN n_group_members gm ON gm.group_id=c.group_id
WHERE c.channel_id=:channel_id AND gm.user_id=:user_id`

const chatSendReplySQL = `SELECT message_id FROM n_chat_messages
WHERE message_id=:message_id AND channel_id=:channel_id AND is_deleted=0 FOR UPDATE`

const chatSendMediaSQL = `SELECT media_id,storage_key FROM n_media_assets
WHERE media_id=:media_id AND owner_user_id=:user_id AND status='ready' FOR UPDATE`

const chatSendInsertSQL = `INSERT INTO n_chat_messages
(message_id,channel_id,group_id,author_id,message_type,content,reply_to_message_id)
VALUES (:message_id,:channel_id,:group_id,:user_id,'text',:content,:reply)`

const chatSendAttachSQL = `INSERT INTO n_chat_message_media (chat_message_media_id,message_id,media_id,position)
VALUES (seq_chat_message_media_id.NEXTVAL,:message_id,:media_id,:position)`

const chatSendSummarySQL = `UPDATE n_chat_channels SET last_message_id=:message_id,
last_message_at=CURRENT_TIMESTAMP,message_count=message_count+1,updated_at=CURRENT_TIMESTAMP
WHERE channel_id=:channel_id AND is_deleted=0`

func (s OracleSessions) SendChatMessage(ctx context.Context, user, channel int64, input chatSendInput, storage StorageURLPolicy) (chatMessage, error) {
	var message chatMessage
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return message, errSessionStore
	}
	defer tx.Rollback()
	if err := lockChatChannelAccess(ctx, tx, user, channel); err != nil {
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
	if status != "active" || kind == "announcement" && manage != 1 {
		return message, errChatCannotSpeak
	}
	if kind != "text" && kind != "announcement" {
		return message, errChatUnsupportedKind
	}

	if err := checkPublishAccess(ctx, tx, user); err != nil {
		return message, err
	}
	threaded, err := chatThreadColumn(ctx, tx)
	if err != nil {
		return message, err
	}
	var found int64
	if input.threadRoot != nil {
		if !threaded || !input.thread.enabled || !input.thread.writeEnabled || readyChatThread(ctx, tx, input.thread) != nil {
			return message, errChatThreadUnavailable
		}
		if err := lockChatThreadTargets(ctx, tx, input, user, channel, group); err != nil {
			return message, err
		}
	} else if input.reply != nil {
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
	if err != nil {
		return chatMessage{}, errSessionStore
	}
	if tx.Commit() != nil {
		if input.idempotencyKey != "" {
			return chatMessage{}, errChatCommitUnknown
		}
		return chatMessage{}, errSessionStore
	}
	s.unreadChannelChanged(ctx, channel)
	return message, nil
}

const reservedChatForward = "forward_from_message_id 暂不支持"
const invalidChatThreadRoot = "thread_root_id 参数错误"

var messageKeyPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

func messageRequestKey(header http.Header, body map[string]any) (string, bool) {
	var key string
	if values := header.Values("Idempotency-Key"); len(values) > 0 {
		if len(values) != 1 || !messageKeyPattern.MatchString(values[0]) {
			return "", false
		}
		key = values[0]
	}
	if value, ok := body["client_message_id"]; ok {
		id, ok := value.(string)
		if !ok || !messageKeyPattern.MatchString(id) || key != "" && key != id {
			return "", false
		}
		key = id
	}
	return key, true
}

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
	key, ok := messageRequestKey(r.Header, body)
	if !ok {
		return input, "Idempotency-Key 参数错误"
	}
	if key != "" {
		input.idempotencyKey = key
		input.bodyDigest = bytesDigest(raw)
	}
	return input, ""
}

func chatSendID(value any) (int64, bool) {
	number, ok := value.(float64)
	if !ok || number < 1 || number > maxSocketID || float64(int64(number)) != number {
		return 0, false
	}
	return int64(number), true
}

func sendChatMessage(w http.ResponseWriter, r *http.Request, repository SessionRepository, config RefreshConfig, user, channel int64) {
	candidate := config.chatThread.enabled || config.chatThread.writeEnabled || config.chatGlobalSearch.enabled || config.callHistory.read || config.callHistory.record
	input, failure := parseChatSend(r, candidate)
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
	var message chatMessage
	var replay json.RawMessage
	var err error
	if input.idempotencyKey == "" {
		message, err = store.SendChatMessage(r.Context(), user, channel, input, config.Storage)
	} else {
		w.Header().Set("Cache-Control", "private, no-store")
		message, replay, err = sendChatOnce(r.Context(), store, config, user, channel, input)
	}
	switch {
	case errors.Is(err, errChatKeyConflict):
		respond(w, 409, 40901, "该幂等键已用于其他消息", nil)
	case errors.Is(err, errChatKeyUnavailable), errors.Is(err, errChatCommitUnknown):
		respond(w, 503, 50301, "聊天暂不可用", nil)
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
	case replay != nil:
		respond(w, 200, 200, "chat message created", replay)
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

const messageReceiptTTL = 15 * time.Minute

// MessageIdempotencyStore treats claims and receipts as opaque strings.
// ReserveMessage atomically installs the claim if absent and returns the
// current value. FinishMessage must compare the owner claim before replacing
// it with the committed receipt, or deleting it on an empty receipt.
type MessageIdempotencyStore interface {
	ReserveMessage(ctx context.Context, key, claim string, ttl time.Duration) (string, error)
	FinishMessage(ctx context.Context, key, claim, receipt string, ttl time.Duration) error
}

type messageReservation struct {
	value   string
	expires time.Time
}

type memoryMessageStore struct {
	mu        sync.Mutex
	entries   map[string]messageReservation
	now       func() time.Time
	nextSweep time.Time
}

func newMemoryMessageStore(now func() time.Time) *memoryMessageStore {
	return &memoryMessageStore{entries: make(map[string]messageReservation), now: now}
}

func (m *memoryMessageStore) ReserveMessage(ctx context.Context, key, claim string, ttl time.Duration) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	now := m.now()
	if e, ok := m.entries[key]; ok && now.Before(e.expires) {
		return e.value, nil
	}
	const capacity = 2048
	if !now.Before(m.nextSweep) || len(m.entries) >= capacity {
		m.nextSweep = now.Add(time.Minute)
		for k, e := range m.entries {
			if !now.Before(e.expires) {
				delete(m.entries, k)
			}
		}
		if len(m.entries) >= capacity {
			return "", errChatKeyUnavailable
		}
	}
	m.entries[key] = messageReservation{claim, now.Add(ttl)}
	return claim, nil
}

func (m *memoryMessageStore) FinishMessage(_ context.Context, key, claim, receipt string, ttl time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	current, ok := m.entries[key]
	if !ok || current.value != claim || !m.now().Before(current.expires) {
		return errChatKeyUnavailable
	}
	if receipt == "" {
		delete(m.entries, key)
	} else {
		m.entries[key] = messageReservation{receipt, m.now().Add(ttl)}
	}
	return nil
}

type messageRedis interface {
	Eval(context.Context, string, []string, ...interface{}) *redis.Cmd
}

var _ messageRedis = (*redis.Client)(nil)

type redisMessageStore struct{ client messageRedis }

const reserveMessageLua = `local value = redis.call('GET', KEYS[1])
if value then return value end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return ARGV[1]`

const finishMessageLua = `if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
end
return 1`

func (s redisMessageStore) ReserveMessage(ctx context.Context, key, claim string, ttl time.Duration) (string, error) {
	return s.client.Eval(ctx, reserveMessageLua, []string{key}, claim, ttl.Milliseconds()).Text()
}

func (s redisMessageStore) FinishMessage(ctx context.Context, key, claim, receipt string, ttl time.Duration) error {
	n, err := s.client.Eval(ctx, finishMessageLua, []string{key}, claim, receipt, ttl.Milliseconds()).Int64()
	if err != nil || n != 1 {
		return errChatKeyUnavailable
	}
	return nil
}

var localMessageStore = newMemoryMessageStore(time.Now)

func messageStoreFor(store chatSendStore, cfg RefreshConfig) MessageIdempotencyStore {
	if s, ok := store.(MessageIdempotencyStore); ok {
		return s
	}
	// Production already owns a shared Redis client. A Redis error must
	// never cause a fallback to an independent process-local reservation.
	if publisher, ok := cfg.NotificationPublisher.(*UserEventPublisher); ok && publisher != nil {
		if client, ok := publisher.client.(messageRedis); ok {
			return redisMessageStore{client}
		}
	}
	return localMessageStore
}

func waitForMessage(ctx context.Context, s MessageIdempotencyStore, key, claim, digest string) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for delay := 20 * time.Millisecond; ; delay = min(2*delay, 200*time.Millisecond) {
		value, err := s.ReserveMessage(ctx, key, claim, messageReceiptTTL)
		if err != nil {
			return nil, errChatKeyUnavailable
		}
		if value == claim {
			return nil, nil
		}
		stored, state, ok := strings.Cut(value, ":")
		if !ok {
			return nil, errChatKeyUnavailable
		}
		if stored != digest {
			return nil, errChatKeyConflict
		}
		if raw, ok := strings.CutPrefix(state, "done:"); ok {
			if !json.Valid([]byte(raw)) {
				return nil, errChatKeyUnavailable
			}
			return json.RawMessage(raw), nil
		}
		if !strings.HasPrefix(state, "pending:") {
			return nil, errChatKeyUnavailable
		}
		select {
		case <-ctx.Done():
			return nil, errChatKeyUnavailable
		case <-time.After(delay):
		}
	}
}

func sendChatOnce(ctx context.Context, store chatSendStore, cfg RefreshConfig, user, channel int64, input chatSendInput) (chatMessage, json.RawMessage, error) {
	var empty chatMessage
	token, err := randomUUID()
	if err != nil {
		return empty, nil, errChatKeyUnavailable
	}
	s := messageStoreFor(store, cfg)
	key := fmt.Sprintf("neko:chat:send:v1:%d:%d:%s", user, channel, bytesDigest([]byte(input.idempotencyKey)))
	claim := input.bodyDigest + ":pending:" + token
	replay, err := waitForMessage(ctx, s, key, claim, input.bodyDigest)
	if err != nil {
		return empty, nil, err
	}
	if replay != nil {
		if access, ok := store.(chatChannelAccess); ok {
			permitted, err := access.CanReadChatChannel(ctx, user, channel)
			if err != nil {
				return empty, nil, errChatKeyUnavailable
			}
			if !permitted {
				return empty, nil, errChatGroupForbidden
			}
		}
		return empty, replay, nil
	}

	// Bound the write well inside the reservation. If the connection goes
	// away after commit, keep the receipt before attempting delivery.
	write, cancel := context.WithTimeout(ctx, 30*time.Second)
	message, err := store.SendChatMessage(write, user, channel, input, cfg.Storage)
	cancel()
	if errors.Is(err, errChatCommitUnknown) {
		// Never release an ambiguous Oracle commit for immediate re-execution.
		return empty, nil, err
	}
	receipt := ""
	if err == nil {
		raw, marshalErr := json.Marshal(message)
		if marshalErr != nil {
			return empty, nil, errChatKeyUnavailable
		}
		receipt = input.bodyDigest + ":done:" + string(raw)
	}
	finish, stop := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer stop()
	if s.FinishMessage(finish, key, claim, receipt, messageReceiptTTL) != nil {
		// A committed message still needs its original response and broadcast.
		log.Print("chat message receipt update unavailable")
	}
	return message, nil, err
}

type chatMessagePublisher interface {
	PublishChatMessage(context.Context, chatMessage) error
}

type chatRoomEvent struct {
	channel   int64
	kind      string
	messageID int64
	message   *chatMessage
}

type chatRoomPublisher interface {
	PublishChatRoomEvent(context.Context, chatRoomEvent) error
}

func (p *UserEventPublisher) PublishChatMessage(ctx context.Context, message chatMessage) error {
	return p.PublishChatRoomEvent(ctx, chatRoomEvent{channel: message.ChannelID, kind: "chat_message", messageID: message.ID, message: &message})
}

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

func neutralChatMessage(message chatMessage) chatMessage {
	message.CanDelete, message.CanPin = false, false
	message.Author.Relationship = SelfRelationship{Relation: "none"}
	message.Reactions = slices.Clone(message.Reactions)
	for i := range message.Reactions {
		message.Reactions[i].Reacted = false
	}
	return message
}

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
