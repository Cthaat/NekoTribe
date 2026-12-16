// 文件职责：实现频道话题详情（根消息、可见回复总数与游标分页回复列表）的 Oracle 只读快照仓储查询。
// 核心流程：开启只读事务 -> 校验频道成员资格并读取入群时间与话题 schema 就绪态 ->
// 在统一 visible CTE 语义下分别读取根消息、回复总数及 limit+1 条倒序回复 -> 批量加载媒体附件与表情回应。
// 关键不变量：所有时间比较均通过显式绑定的 message_offset 与 membership_offset 换算至 UTC，
// 确保根消息、回复列表、计数与被引用消息全部满足“入群后 + 公开作者 + 无双向拉黑 + 根消息可见”一致性快照。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// chatThreadOracleTimestamp 为 Oracle TO_CHAR/TO_TIMESTAMP 使用的 6 位微秒 UTC 模板，与 Go chatThreadCursorLayout 一一对应。
const chatThreadOracleTimestamp = `YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"`

// chatThreadAudienceSQL 校验观察者对目标频道的读权限，同时取出群组 ID、管理权限及成员入群时间文本。
const chatThreadAudienceSQL = `SELECT c.group_id,
CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END,
TO_CHAR(gm.joined_at,'` + chatThreadOracleTimestamp + `') ` + chatChannelReadScopeSQL

// chatReadMessageUTC 将无时区消息创建时间按显式偏移量换算为 UTC 时间戳。
const chatReadMessageUTC = `SYS_EXTRACT_UTC(FROM_TZ(msg.created_at,:message_offset))`

// chatReadUnblockedAuthor 过滤观察者与消息作者之间存在任意方向拉黑记录的消息。
const chatReadUnblockedAuthor = `NOT EXISTS (
   SELECT 1 FROM n_user_blocks b
   WHERE (b.user_id=:viewer_id AND b.target_user_id=msg.author_id)
      OR (b.target_user_id=:viewer_id AND b.user_id=msg.author_id)
 )`

// chatReadVisibleRoot 确保每条话题回复所依附的顶层根消息本身也处于 eligible 集合内，杜绝孤儿或受屏蔽根下的子回复露出。
const chatReadVisibleRoot = `e.thread_root_id IS NULL OR EXISTS (
   SELECT 1 FROM eligible root WHERE root.message_id=e.thread_root_id AND root.thread_root_id IS NULL
     AND root.channel_id=e.channel_id AND root.group_id=e.group_id
 )`

// chatThreadVisibleSQL 构建频道内当前观察者可见消息的公共 CTE（eligible -> visible）：
// 仅保留未删除、公开作者、创建时间不早于观察者入群时间、无双向拉黑且根消息同样可见的消息。
// Both created_at and joined_at are Oracle TIMESTAMP without zone. The
// independently verified offset for each storage column is bound explicitly.
const chatThreadVisibleSQL = `WITH eligible AS (
 SELECT msg.*, ` + chatReadMessageUTC + ` AS thread_utc
 FROM n_chat_messages msg
 JOIN v_user_profile_public author ON author.user_id=msg.author_id
 WHERE msg.channel_id=:channel_id AND msg.group_id=:group_id AND msg.is_deleted=0
 AND ` + chatReadMessageUTC + ` >=
     SYS_EXTRACT_UTC(FROM_TZ(TO_TIMESTAMP(:joined_at,'` + chatThreadOracleTimestamp + `'),:membership_offset))
 AND ` + chatReadUnblockedAuthor + `
), visible AS (
 SELECT e.* FROM eligible e
 WHERE ` + chatReadVisibleRoot + `
)
`

// chatThreadProjectionSQL 从 visible 集合投影完整消息字段，并仅从 visible 左连接被引用消息（自动屏蔽不可见引用），
// 同时在末尾附加格式化后的 UTC 微秒时间作为游标与规范 created_at 来源。
const chatThreadProjectionSQL = `SELECT m.message_id,m.channel_id,m.group_id,m.author_id,m.message_type,m.content,
m.is_pinned,m.is_deleted,m.created_at,m.updated_at,m.edited_at,m.deleted_at,
u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,
u.followers_count,u.following_count,u.posts_count,u.likes_count,
fn_get_user_relationship(:viewer_id,u.user_id),
quoted.message_id,quoted.content,COALESCE(qu.display_name,qu.username),
TO_CHAR(m.thread_utc,'` + chatThreadOracleTimestamp + `')
FROM visible m
JOIN v_user_profile_public u ON u.user_id=m.author_id
LEFT JOIN visible quoted ON quoted.message_id=m.reply_to_message_id
LEFT JOIN n_users qu ON qu.user_id=quoted.author_id
`

// chatThreadRootSQL 精确定位指定根消息（要求 thread_root_id IS NULL，拒绝把子回复当根展开）。
const chatThreadRootSQL = chatThreadVisibleSQL + chatThreadProjectionSQL +
	`WHERE m.message_id=:root_id AND m.thread_root_id IS NULL`

// chatThreadRepliesSQL 按 (thread_utc DESC, message_id DESC) 游标翻页拉取最多 limit+1 条话题回复。
const chatThreadRepliesSQL = chatThreadVisibleSQL + chatThreadProjectionSQL + `WHERE m.thread_root_id=:root_id
AND (:before_id=0 OR m.thread_utc < TO_TIMESTAMP(:before_at,'` + chatThreadOracleTimestamp + `')
 OR (m.thread_utc=TO_TIMESTAMP(:before_at,'` + chatThreadOracleTimestamp + `') AND m.message_id<:before_id))
ORDER BY m.thread_utc DESC,m.message_id DESC FETCH FIRST :sample_count ROWS ONLY`

// chatThreadCountSQL 统计同一快照下对当前观察者可见的话题回复总数。
const chatThreadCountSQL = chatThreadVisibleSQL +
	`SELECT COUNT(*) FROM visible WHERE thread_root_id=:root_id`

// ReadChatThread 在 Oracle 只读一致性快照事务中加载话题根消息、可见回复总数与当前页回复列表，
// 并一次性批量回填所有消息（根+回复）的媒体附件与表情回应。
func (s OracleSessions) ReadChatThread(ctx context.Context, viewer, channel, root int64, page chatThreadPage, cfg chatThreadConfig, storage StorageURLPolicy) (chatThreadData, error) {
	var data chatThreadData
	// 使用只读事务保证根消息、回复总数、回复分页与附件/回应读取看到完全一致的数据库快照。
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return data, errChatThreadUnavailable
	}
	defer tx.Rollback()

	var group, manage int64
	var joined string
	channelBind, rootBind := sql.Named("channel_id", channel), sql.Named("root_id", root)
	err = tx.QueryRowContext(ctx, chatThreadAudienceSQL, sql.Named("user_id", viewer), channelBind).Scan(&group, &manage, &joined)
	// 无频道访问权限时与根消息不可见同样返回 errChatThreadMissing（404），不向非成员泄露频道存在性。
	if errors.Is(err, sql.ErrNoRows) {
		return data, errChatThreadMissing
	}
	if err != nil || !validChatReadCursorTime(joined) || readyChatThread(ctx, tx, cfg) != nil {
		return data, errChatThreadUnavailable
	}
	binds := []any{channelBind, rootBind, sql.Named("group_id", group), sql.Named("viewer_id", viewer),
		sql.Named("joined_at", joined), sql.Named("message_offset", cfg.messageOffset), sql.Named("membership_offset", cfg.membershipOffset)}
	// 统一扫描闭包：复用通用消息投影扫描器，规范化作者头像，并用已校验的 UTC 微秒时间覆写 CreatedAt 作为精确游标源。
	scan := func(row notificationScanner) (chatMessage, error) {
		var utc string
		message, err := scanChatMessage(row, viewer, manage == 1, &utc)
		if errors.Is(err, sql.ErrNoRows) {
			return chatMessage{}, err
		}
		if err == nil {
			message.Author.AvatarURL, err = normalizeAvatarURL(storage, message.Author.AvatarURL)
		}
		if err != nil || !validChatReadCursorTime(utc) {
			return chatMessage{}, errChatThreadUnavailable
		}
		message.CreatedAt = utc
		return message, nil
	}
	rootMessage, err := scan(tx.QueryRowContext(ctx, chatThreadRootSQL, binds...))
	if errors.Is(err, sql.ErrNoRows) {
		return data, errChatThreadMissing
	}
	if err != nil {
		return data, errChatThreadUnavailable
	}
	var count int64
	if err := tx.QueryRowContext(ctx, chatThreadCountSQL, binds...).Scan(&count); err != nil || count < 0 || count > maxSocketID {
		return data, errChatThreadUnavailable
	}
	replyBinds := append(binds, sql.Named("before_at", nullablePostString(page.before.At)),
		sql.Named("before_id", page.before.ID), sql.Named("sample_count", page.limit+1))
	replies, err := collectChatRows(ctx, tx, chatThreadRepliesSQL, replyBinds, func(row *sql.Rows) (chatMessage, error) {
		return scan(row)
	})
	if err != nil {
		return data, errChatThreadUnavailable
	}
	// 将根消息与当前页回复合并为单批次加载媒体与表情回应，减少数据库往返。
	messages := append([]chatMessage{rootMessage}, replies...)
	if err := loadChatMessageDetails(ctx, tx, viewer, messages, storage); err != nil {
		return data, errChatThreadUnavailable
	}
	data.Root = chatThreadMessage{chatMessage: messages[0], ThreadReplyCount: count}
	data.Replies = make([]chatThreadMessage, 0, len(replies))
	for _, reply := range messages[1:] {
		data.Replies = append(data.Replies, chatThreadMessage{chatMessage: reply, ThreadRootID: &root})
	}
	return data, nil
}
