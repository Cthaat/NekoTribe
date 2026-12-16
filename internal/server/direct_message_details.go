// direct_message_details.go 负责私信扩展数据（附件、引用回复、表情表态）的批量装配及单条私信详情查询。
// 核心流程：批量将消息 ID 列表编码为 JSON 传入契约 SQL 回填扩展字段；单条查询先校验扩展表 schema，再锁会话鉴权并读全量消息。
// 关键不变量：附件归属必须与消息作者一致且不超过上限、状态必须为 ready 且统一改写为私有媒体访问路径；每条消息至多绑定一条回复。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// loadDirectMessageExtras 在同一事务内为一批私信批量加载并回填附件、引用回复与表情表态；
// allowLegacy 为 true 时（如历史消息列表），若检测到扩展表尚未在当前库部署则静默跳过。
func loadDirectMessageExtras(ctx context.Context, tx *sql.Tx, viewer int64, items []DirectMessage, allowLegacy bool) error {
	if len(items) == 0 {
		return nil
	}
	// 建立 message_id -> 指针索引，便于后续三次批量查询按 O(1) 原地回填切片元素。
	ids := make([]int64, 0, len(items))
	messages := make(map[int64]*DirectMessage, len(items))
	for i := range items {
		ids = append(ids, items[i].ID)
		messages[items[i].ID] = &items[i]
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return errSessionStore
	}
	boundIDs := sql.Named("message_ids", string(encoded))
	// 1) 加载并校验私信附件：验证媒体归属与消息作者一致，且单条消息附件数未超契约上限。
	_, err = collectChatRows(ctx, tx, directExtrasContract.SQL["list_media"], []any{boundIDs}, func(row *sql.Rows) (struct{}, error) {
		id, owner, media, err := scanDirectMessageMedia(row)
		if err != nil {
			return struct{}{}, err
		}
		message := messages[id]
		if message == nil || owner != message.Author.UserID || len(message.Media) >= directExtrasContract.MaxMedia {
			return struct{}{}, errSessionStore
		}
		message.Media = append(message.Media, media)
		return struct{}{}, nil
	})
	if err != nil {
		// 兼容旧库未建扩展表的情况：仅在首次查询报错且确认为扩展表缺失时允许降级返回基础消息。
		if allowLegacy && directExtrasAbsent(ctx, tx, "any_extras_table_present", err) {
			return nil
		}
		return directExtrasReadError(err)
	}
	// 2) 加载引用回复摘要：强制每条消息至多关联一条合法回复，并还原被引用消息的占位空格。
	_, err = collectChatRows(ctx, tx, directExtrasContract.SQL["list_replies"], []any{boundIDs}, func(row *sql.Rows) (struct{}, error) {
		var id int64
		var reply chatReply
		var text, author sql.NullString
		if err := row.Scan(&id, &reply.ID, &text, &author); err != nil || reply.ID <= 0 || reply.ID > maxSocketID {
			return struct{}{}, errSessionStore
		}
		message := messages[id]
		if message == nil || message.Reply != nil {
			return struct{}{}, errSessionStore
		}
		reply.Content, reply.AuthorName = directVisibleContent(text.String), author.String
		message.Reply = &reply
		return struct{}{}, nil
	})
	if err != nil {
		return directExtrasReadError(err)
	}
	// 3) 加载聚合表情表态及当前 viewer 是否已表态标记。
	_, err = collectChatRows(ctx, tx, directExtrasContract.SQL["list_reactions"], []any{boundIDs, sql.Named("viewer_id", viewer)}, func(row *sql.Rows) (struct{}, error) {
		var id, reacted int64
		var reaction chatReaction
		if err := row.Scan(&id, &reaction.Emoji, &reaction.Count, &reacted); err != nil || !validDirectEmoji(reaction.Emoji) || reaction.Count < 1 || (reacted != 0 && reacted != 1) {
			return struct{}{}, errSessionStore
		}
		message := messages[id]
		if message == nil {
			return struct{}{}, errSessionStore
		}
		reaction.Reacted = reacted == 1
		message.Reactions = append(message.Reactions, reaction)
		return struct{}{}, nil
	})
	if err != nil {
		return directExtrasReadError(err)
	}
	return nil
}

// scanDirectMessageMedia 扫描单条私信媒体附件行，校验就绪状态并统一输出受鉴权的私有媒体访问路径。
func scanDirectMessageMedia(row notificationScanner) (int64, int64, PostMedia, error) {
	var id, owner int64
	var media PostMedia
	var kind, name, storedURL, mime, storedThumbnail, alt, desc, status sql.NullString
	var size sql.NullInt64
	var width, height, duration sql.NullFloat64
	var created, updated sql.NullTime
	if err := row.Scan(&id, &media.MediaID, &owner, &kind, &name, &storedURL, &size, &mime, &width, &height, &duration,
		&storedThumbnail, &alt, &desc, &status, &created, &updated); err != nil || media.MediaID <= 0 || media.MediaID > maxSocketID || status.String != "ready" {
		return 0, 0, PostMedia{}, errSessionStore
	}
	// 忽略原始存储路径，统一生成走权限校验的私有媒体内容端点路径。
	media.MediaType, media.FileName, media.PublicURL = kind.String, name.String, privateMediaContentPath(media.MediaID)
	media.FileSize, media.MIMEType = size.Int64, mime.String
	media.Width, media.Height, media.Duration = nullableFloat(width), nullableFloat(height), nullableFloat(duration)
	media.AltText, media.Description, media.Status = nullableString(alt), nullableString(desc), status.String
	media.CreatedAt = timestampOrEmpty(created)
	return id, owner, media, nil
}

// directExactMessageSQL 按会话 ID 与消息 ID 精确查询单条未删除私信及作者资料。
const directExactMessageSQL = `SELECT dm.message_id,dm.conversation_id,dm.sender_id,dm.content,dm.is_deleted,
dm.created_at,dm.updated_at,dm.edited_at,dm.deleted_at,u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,
u.is_verified,u.followers_count,u.following_count,u.posts_count,u.likes_count,fn_get_user_relationship(:viewer_id,u.user_id) AS relation
FROM n_direct_messages dm JOIN v_user_profile_public u ON u.user_id=dm.sender_id
WHERE dm.conversation_id=:conversation_id AND dm.message_id=:message_id AND dm.is_deleted=0`

// readDirectExactMessage 在现有事务内读取单条私信详情、规范化头像并以严格模式装载全部扩展字段。
func readDirectExactMessage(ctx context.Context, tx *sql.Tx, actor, conversation, message int64, storage StorageURLPolicy) (DirectMessage, error) {
	result, err := scanDirectMessage(tx.QueryRowContext(ctx, directExactMessageSQL, sql.Named("viewer_id", actor),
		sql.Named("conversation_id", conversation), sql.Named("message_id", message)), actor)
	if errors.Is(err, sql.ErrNoRows) {
		return DirectMessage{}, errDirectMessageMissing
	}
	if err != nil || result.ID != message || result.ConversationID != conversation || result.IsDeleted {
		return DirectMessage{}, errSessionStore
	}
	if result.Author.AvatarURL, err = normalizeAvatarURL(storage, result.Author.AvatarURL); err != nil {
		return DirectMessage{}, errSessionStore
	}
	items := []DirectMessage{result}
	// 单条精确读取要求扩展表就绪，不允许降级跳过。
	if err := loadDirectMessageExtras(ctx, tx, actor, items, false); err != nil {
		return DirectMessage{}, err
	}
	return items[0], nil
}

// GetDirectMessage 先验证私信扩展表结构就绪，再在独立连接事务内读取指定单条私信。
func (s OracleSessions) GetDirectMessage(ctx context.Context, actor, conversation, message int64, storage StorageURLPolicy) (DirectMessage, error) {
	conn, err := s.directExtrasConnection(ctx)
	if err != nil {
		return DirectMessage{}, err
	}
	defer conn.Close()
	return getDirectMessageOn(ctx, conn, actor, conversation, message, storage)
}

// directTxBeginner 抽象 *sql.DB 与 *sql.Conn 开启事务的公共接口，便于统一复用与测试替身注入。
type directTxBeginner interface {
	BeginTx(context.Context, *sql.TxOptions) (*sql.Tx, error)
}

// getDirectMessageOn 在事务内先锁定会话验证成员访问权限，再读取单条完整私信并提交。
func getDirectMessageOn(ctx context.Context, connection directTxBeginner, actor, conversation, message int64, storage StorageURLPolicy) (DirectMessage, error) {
	tx, err := connection.BeginTx(ctx, nil)
	if err != nil {
		return DirectMessage{}, errSessionStore
	}
	defer tx.Rollback()
	var found int64
	// 先校验会话存在且当前用户为参与者，未命中返回无权访问。
	err = tx.QueryRowContext(ctx, directHistoryAccessSQL, sql.Named("conversation_id", conversation), sql.Named("user_id", actor)).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return DirectMessage{}, errDirectConversationForbidden
	}
	if err != nil || found != conversation {
		return DirectMessage{}, errSessionStore
	}
	result, err := readDirectExactMessage(ctx, tx, actor, conversation, message, storage)
	if err != nil {
		return DirectMessage{}, err
	}
	if err := tx.Commit(); err != nil {
		return DirectMessage{}, errSessionStore
	}
	return result, nil
}
