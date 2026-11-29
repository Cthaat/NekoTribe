package server

import (
	"context"
	"database/sql"
	"errors"
)

const chatThreadOracleTimestamp = `YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"`
const chatThreadAudienceSQL = `SELECT c.group_id,
CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END,
TO_CHAR(gm.joined_at,'` + chatThreadOracleTimestamp + `') ` + chatChannelReadScopeSQL

const chatReadMessageUTC = `SYS_EXTRACT_UTC(FROM_TZ(msg.created_at,:message_offset))`
const chatReadUnblockedAuthor = `NOT EXISTS (
   SELECT 1 FROM n_user_blocks b
   WHERE (b.user_id=:viewer_id AND b.target_user_id=msg.author_id)
      OR (b.target_user_id=:viewer_id AND b.user_id=msg.author_id)
 )`
const chatReadVisibleRoot = `e.thread_root_id IS NULL OR EXISTS (
   SELECT 1 FROM eligible root WHERE root.message_id=e.thread_root_id AND root.thread_root_id IS NULL
     AND root.channel_id=e.channel_id AND root.group_id=e.group_id
 )`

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

const chatThreadRootSQL = chatThreadVisibleSQL + chatThreadProjectionSQL +
	`WHERE m.message_id=:root_id AND m.thread_root_id IS NULL`
const chatThreadRepliesSQL = chatThreadVisibleSQL + chatThreadProjectionSQL + `WHERE m.thread_root_id=:root_id
AND (:before_id=0 OR m.thread_utc < TO_TIMESTAMP(:before_at,'` + chatThreadOracleTimestamp + `')
 OR (m.thread_utc=TO_TIMESTAMP(:before_at,'` + chatThreadOracleTimestamp + `') AND m.message_id<:before_id))
ORDER BY m.thread_utc DESC,m.message_id DESC FETCH FIRST :sample_count ROWS ONLY`
const chatThreadCountSQL = chatThreadVisibleSQL +
	`SELECT COUNT(*) FROM visible WHERE thread_root_id=:root_id`

func (s OracleSessions) ReadChatThread(ctx context.Context, viewer, channel, root int64, page chatThreadPage, cfg chatThreadConfig, storage StorageURLPolicy) (chatThreadData, error) {
	var data chatThreadData
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return data, errChatThreadUnavailable
	}
	defer tx.Rollback()

	var group, manage int64
	var joined string
	channelBind, rootBind := sql.Named("channel_id", channel), sql.Named("root_id", root)
	err = tx.QueryRowContext(ctx, chatThreadAudienceSQL, sql.Named("user_id", viewer), channelBind).Scan(&group, &manage, &joined)
	if errors.Is(err, sql.ErrNoRows) {
		return data, errChatThreadMissing
	}
	if err != nil || !validChatReadCursorTime(joined) || readyChatThread(ctx, tx, cfg) != nil {
		return data, errChatThreadUnavailable
	}
	binds := []any{channelBind, rootBind, sql.Named("group_id", group), sql.Named("viewer_id", viewer),
		sql.Named("joined_at", joined), sql.Named("message_offset", cfg.messageOffset), sql.Named("membership_offset", cfg.membershipOffset)}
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
