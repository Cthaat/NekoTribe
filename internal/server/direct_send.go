// direct_send.go 负责私信发送（纯文本及带引用回复/私有媒体附件）的资格校验、Oracle 事务写入、通知生成与实时投递。
// 核心流程：解析并限长校验请求 -> 事务内锁会话、校验收信策略/发言权限/回复与附件锁 -> 写入消息与扩展表、更新会话快照与发送者已读游标、创建通知 -> 提交后刷新双方未读缓存并广播实时事件。
// 关键不变量：双向拉黑直接阻断，陌生人须满足允许陌生人私信或同处共同活跃群组；纯附件消息以单空格落库并在通知预览中显示“附件”；实时推送失败不回滚已落库消息。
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
)

// 私信发送对象校验相关的业务错误：目标用户不存在、存在拉黑关系、拒绝陌生人私信。
var (
	errDirectRecipientMissing = errors.New("recipient missing")
	errDirectBlocked          = errors.New("direct message blocked")
	errDirectStrangers        = errors.New("recipient rejects stranger messages")
)

// directSendStore 定义纯文本私信发送与通知回读的仓储接口。
type directSendStore interface {
	SendDirectMessage(context.Context, int64, int64, string, StorageURLPolicy) (directSendResult, error)
	NotificationByID(context.Context, int64, int64) (NotificationItem, bool, error)
}

// directExtrasSendStore 定义携带回复引用或私有附件的私信扩展发送仓储接口。
type directExtrasSendStore interface {
	SendDirectMessageWithExtras(context.Context, int64, int64, chatSendInput, StorageURLPolicy) (directSendResult, error)
}

// directSendResult 聚合发送事务提交后的消息实体、对端 ID、已存通知元数据与发送者已读推进回执。
type directSendResult struct {
	message DirectMessage
	target  int64
	notice  *notificationStored
	read    directReadAdvance
}

// directSendAccessSQL 锁定会话行并推导出对端用户 ID，被历史、发送、表态与已读游标链路共同作为统一锁序入口。
const directSendAccessSQL = `SELECT CASE WHEN user_low_id=:user_id THEN user_high_id ELSE user_low_id END
FROM n_direct_conversations WHERE conversation_id=:conversation_id AND is_deleted=0
AND (user_low_id=:user_id OR user_high_id=:user_id) FOR UPDATE`

// directRecipientSQL 查询目标活跃用户的陌生人私信开关、双方社交关系以及共同加入的活跃群组数量。
const directRecipientSQL = `SELECT NVL(us.allow_dm_from_strangers,0),
fn_get_user_relationship(:sender_id,u.user_id),
(SELECT COUNT(*) FROM n_group_members sender
 JOIN n_group_members recipient ON recipient.group_id=sender.group_id
 JOIN n_groups g ON g.group_id=sender.group_id
 WHERE sender.user_id=:sender_id AND recipient.user_id=u.user_id
 AND sender.status IN ('active','muted') AND recipient.status IN ('active','muted')
 AND g.is_active=1 AND g.is_deleted=0)
FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id
WHERE u.user_id=:target_user_id AND u.is_active=1`

// directMessageByIDSQL 回读刚插入的私信及发送者公开资料（与本人关系恒为 self）。
const directMessageByIDSQL = `SELECT dm.message_id,dm.conversation_id,dm.sender_id,dm.content,dm.is_deleted,
dm.created_at,dm.updated_at,dm.edited_at,dm.deleted_at,u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,
u.is_verified,u.followers_count,u.following_count,u.posts_count,u.likes_count,'self' AS relation
FROM n_direct_messages dm JOIN v_user_profile_public u ON u.user_id=dm.sender_id
WHERE dm.message_id=:message_id AND dm.sender_id=:sender_id`

// checkDirectRecipient 校验发送者是否具备向目标用户发起私聊或发送私信的资格。
func checkDirectRecipient(ctx context.Context, query notificationQueryer, sender, recipient int64) error {
	var strangers, groups int64
	var relation sql.NullString
	err := query.QueryRowContext(ctx, directRecipientSQL, sql.Named("sender_id", sender),
		sql.Named("target_user_id", recipient)).Scan(&strangers, &relation, &groups)
	if errors.Is(err, sql.ErrNoRows) {
		return errDirectRecipientMissing
	}
	if err != nil {
		return errSessionStore
	}
	// 任一方向存在拉黑直接拒绝；互关或对方已关注我时免受陌生人限制；其余需满足允许陌生人私信或有共同有效群组。
	switch relation.String {
	case "blocked_by", "blocking":
		return errDirectBlocked
	case "mutual_follow", "followed_by":
	default:
		if strangers != 1 && groups == 0 {
			return errDirectStrangers
		}
	}
	return nil
}

// SendDirectMessage 在普通连接池上发送纯文本私信。
func (s OracleSessions) SendDirectMessage(ctx context.Context, actor, conversation int64, content string, storage StorageURLPolicy) (directSendResult, error) {
	return sendDirectMessageOn(ctx, s.DB, actor, conversation, chatSendInput{content: content}, storage)
}

// SendDirectMessageWithExtras 先确认私信扩展表 schema 就绪，再在独立连接上发送带回复或附件的私信。
func (s OracleSessions) SendDirectMessageWithExtras(ctx context.Context, actor, conversation int64, input chatSendInput, storage StorageURLPolicy) (directSendResult, error) {
	conn, err := s.directExtrasConnection(ctx)
	if err != nil {
		return directSendResult{}, err
	}
	defer conn.Close()
	return sendDirectMessageOn(ctx, conn, actor, conversation, input, storage)
}

// sendDirectMessageOn 在单事务内完成会话加锁鉴权、收信/发言/回复/附件校验、消息落库、会话更新、已读推进及通知写入。
func sendDirectMessageOn(ctx context.Context, connection directTxBeginner, actor, conversation int64, input chatSendInput, storage StorageURLPolicy) (directSendResult, error) {
	tx, err := connection.BeginTx(ctx, nil)
	if err != nil {
		return directSendResult{}, errSessionStore
	}
	defer tx.Rollback()
	var result directSendResult
	conversationBind := sql.Named("conversation_id", conversation)
	actorBind := sql.Named("user_id", actor)
	senderBind := sql.Named("sender_id", actor)
	// 1) 锁定私聊会话校验参与者身份并确定对端用户。
	err = tx.QueryRowContext(ctx, directSendAccessSQL, actorBind, conversationBind).Scan(&result.target)
	if errors.Is(err, sql.ErrNoRows) {
		return directSendResult{}, errDirectConversationForbidden
	}
	if err != nil || result.target == actor || result.target <= 0 {
		return directSendResult{}, errSessionStore
	}
	// 2) 依次校验对端收信策略、发送者全局发言权限、被引用消息归属以及待挂载私有附件的排他锁。
	if err := checkDirectRecipient(ctx, tx, actor, result.target); err != nil {
		return directSendResult{}, err
	}
	if err := checkPublishAccess(ctx, tx, actor); err != nil {
		return directSendResult{}, err
	}
	if err := validateDirectReply(ctx, tx, conversation, input.reply); err != nil {
		return directSendResult{}, err
	}
	if err := lockDirectAttachments(ctx, tx, actor, input.media); err != nil {
		return directSendResult{}, err
	}
	var messageID int64
	if err := tx.QueryRowContext(ctx, `SELECT seq_direct_message_id.NEXTVAL FROM dual`).Scan(&messageID); err != nil || messageID < 1 || messageID > maxSocketID {
		return directSendResult{}, errSessionStore
	}
	messageBind := sql.Named("message_id", messageID)
	// execOne 要求每条关键写语句严格影响 1 行，任何异常均回滚整笔发送事务。
	execOne := func(ctx context.Context, query string, binds ...any) error {
		result, err := tx.ExecContext(ctx, query, binds...)
		if err != nil {
			return errSessionStore
		}
		if count, err := result.RowsAffected(); err != nil || count != 1 {
			return errSessionStore
		}
		return nil
	}
	const insert = `INSERT INTO n_direct_messages (message_id,conversation_id,sender_id,content)
VALUES (:message_id,:conversation_id,:sender_id,:content)`
	const update = `UPDATE n_direct_conversations SET last_message_id=:message_id,last_message_at=CURRENT_TIMESTAMP,
message_count=message_count+1,updated_at=CURRENT_TIMESTAMP WHERE conversation_id=:conversation_id`
	// Oracle 将空字符串视作 NULL，纯附件消息正文填入单空格占位并在读取时通过 directVisibleContent 还原。
	content := input.content
	if content == "" {
		content = " "
	}
	// 3) 写入主消息、可选回复关联与按顺序编号的附件关联，并刷新会话最近消息与计数。
	if execOne(ctx, insert, messageBind, conversationBind, senderBind, sql.Named("content", content)) != nil {
		return directSendResult{}, errSessionStore
	}
	if input.reply != nil {
		if err := execOne(ctx, directExtrasContract.SQL["insert_reply"], messageBind, sql.Named("reply_to_message_id", *input.reply)); err != nil {
			return directSendResult{}, err
		}
	}
	for index, mediaID := range input.media {
		if err := execOne(ctx, directExtrasContract.SQL["insert_media"], messageBind, sql.Named("media_id", mediaID), sql.Named("position", index+1)); err != nil {
			return directSendResult{}, err
		}
	}
	if execOne(ctx, update, messageBind, conversationBind) != nil {
		return directSendResult{}, errSessionStore
	}
	// 4) 发送成功后顺带将发送者自己的已读游标推进至本条新消息。
	changed, err := advanceDirectRead(ctx, tx, actor, conversation, messageID)
	if err != nil {
		return directSendResult{}, err
	}
	if changed {
		result.read = directReadAdvance{result.target, messageID}
	}
	// 5) 回读完整消息（含扩展信息与规范化头像），用于返回给调用方和推送实时通道。
	result.message, err = scanDirectMessage(tx.QueryRowContext(ctx, directMessageByIDSQL, messageBind, senderBind), actor)
	if err != nil {
		return directSendResult{}, errSessionStore
	}
	if input.reply != nil || len(input.media) > 0 {
		items := []DirectMessage{result.message}
		if err := loadDirectMessageExtras(ctx, tx, actor, items, false); err != nil {
			return directSendResult{}, err
		}
		result.message = items[0]
	}
	author := &result.message.Author
	author.AvatarURL, err = normalizeAvatarURL(storage, author.AvatarURL)
	if err != nil {
		return directSendResult{}, errSessionStore
	}
	// 6) 构造对端站内私信通知并在同一事务中持久化，提交后失效双方未读汇总缓存。
	name := author.DisplayName
	if name == "" {
		name = author.Username
	}
	if name == "" {
		name = "有人"
	}
	preview := directPreview(input.content)
	if preview == "" {
		preview = "附件"
	}
	metadata, err := json.Marshal(map[string]any{"conversation_id": conversation, "event": "direct_message_created"})
	if err != nil {
		return directSendResult{}, errSessionStore
	}
	kind := "direct_message"
	result.notice, err = storeNotificationWith(ctx, tx, execOne, notificationInput{
		UserID: result.target, ActorID: &actor, Type: kind, Title: name + " 给你发来私信",
		Message: preview, ResourceType: &kind, ResourceID: &messageID, Priority: "normal", MetadataJSON: string(metadata),
	})
	if err != nil || tx.Commit() != nil {
		return directSendResult{}, errSessionStore
	}
	unreadCommitted(ctx, actor, result.target)
	return result, nil
}

// directPreview 折叠连续空白并按最多 80 个 UTF-16 码元截断正文，生成站内通知摘要预览。
func directPreview(content string) string {
	normalized := strings.Join(strings.FieldsFunc(content, jsTrimSpace), " ")
	units := 0
	for offset, r := range normalized {
		width := 1
		// 超出基本多文种平面的字符（如大部分 emoji）在 UTF-16 中占 2 个代理码元。
		if r > 0xffff {
			width = 2
		}
		if units+width > 80 {
			return normalized[:offset] + "..."
		}
		units += width
	}
	return normalized
}

// createDirectMessage 处理 POST /api/v2/chat/direct-conversations/{id}/messages，完成请求体解析、发送分发与实时事件推送。
func createDirectMessage(w http.ResponseWriter, r *http.Request, repository SessionRepository, config RefreshConfig, actor, conversation int64) {
	// 限制请求体最大 1 MiB（多读 1 字节以检测超限）。
	raw, readErr := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	input, parseErr := parseDirectSend(raw)
	if readErr != nil || len(raw) > 1<<20 || parseErr != nil {
		respond(w, 400, 40001, "私信内容或附件参数错误", nil)
		return
	}
	store, ok := repository.(directSendStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	var result directSendResult
	var err error
	// 携带回复或媒体附件时走带 schema 校验的扩展发送路径，纯文本走轻量发送路径。
	if input.reply != nil || len(input.media) > 0 {
		if extras, supported := repository.(directExtrasSendStore); supported {
			result, err = extras.SendDirectMessageWithExtras(r.Context(), actor, conversation, input, config.Storage)
		} else {
			err = errDirectExtrasUnavailable
		}
	} else {
		result, err = store.SendDirectMessage(r.Context(), actor, conversation, input.content, config.Storage)
	}
	switch {
	case errors.Is(err, errPublishForbidden):
		respond(w, 403, 40301, publishPolicy.Message, nil)
	case errors.Is(err, errDirectConversationForbidden):
		respond(w, 403, 40301, "无权访问该私聊会话", nil)
	case errors.Is(err, errDirectRecipientMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	case errors.Is(err, errDirectBlocked):
		respond(w, 403, 40301, "无法向该用户发送私信", nil)
	case errors.Is(err, errDirectStrangers):
		respond(w, 403, 40301, "对方不接收陌生人私信", nil)
	case errors.Is(err, errDirectReply):
		respond(w, 400, 40001, "无法引用该私信", nil)
	case errors.Is(err, errDirectAttachment):
		respond(w, 404, 40401, "私信附件不存在或不可用", nil)
	case errors.Is(err, errDirectExtrasUnavailable):
		respond(w, 503, 50301, "私信服务暂不可用", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		// 事务提交成功后尽力投递三类实时事件（新私信、发送者已读推进、站内通知），任一投递失败仅记日志。
		if config.DirectEvents == nil || config.DirectEvents.PublishDirect(r.Context(), actor, result.target, result.message) != nil {
			log.Print("direct message delivery unavailable")
		}
		publishDirectReadAdvance(r.Context(), config.DirectEvents, actor, conversation, result.read)
		if result.notice != nil && result.notice.PushEnabled {
			item, found, err := store.NotificationByID(r.Context(), result.target, result.notice.ID)
			if err != nil || !found || hydrateNotification(r.Context(), repository, result.target, &item, config.Storage) != nil ||
				config.NotificationPublisher == nil || config.NotificationPublisher.Publish(r.Context(), result.target, "notification_created", map[string]any{"notification": item, "notification_type": "direct_message"}) != nil {
				log.Print("notification delivery unavailable")
			}
		}
		respond(w, 200, 200, "direct message created", result.message)
	}
}
