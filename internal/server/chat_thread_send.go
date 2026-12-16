// 文件职责：提供发送频道话题回复时的目标消息加锁校验与插入 SQL。
// 核心流程：在调用方已持群锁与成员锁的前提下，先锁定并校验话题根消息可见且为顶层消息（禁止嵌套话题），
// 若同时引用了话题内某条子回复则继续锁定该子回复并校验其归属于同一话题根。
// 上下游交互：被 chat_message_send.go 的 SendChatMessage 调用，维持“群 -> 成员 -> 话题根 -> 被引子回复 -> 媒体资产”的固定加锁序。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// chatThreadSendTargetSQL 锁定候选话题根或同话题内被引用子回复，同时强制校验：
// 同频道同群组、未删除、作者公开、无双向拉黑，且发送者处于 active 状态并于消息创建之前已入群。
const chatThreadSendTargetSQL = `SELECT msg.thread_root_id FROM n_chat_messages msg
WHERE msg.message_id=:message_id AND msg.channel_id=:channel_id AND msg.group_id=:group_id AND msg.is_deleted=0
AND EXISTS (SELECT 1 FROM v_user_profile_public author WHERE author.user_id=msg.author_id)
AND ` + chatReadUnblockedAuthor + `
AND EXISTS (SELECT 1 FROM n_group_members gm WHERE gm.group_id=msg.group_id AND gm.user_id=:viewer_id AND gm.status='active'
 AND ` + chatReadMessageUTC + ` >= SYS_EXTRACT_UTC(FROM_TZ(gm.joined_at,:membership_offset)))
FOR UPDATE OF msg.message_id`

// chatThreadSendInsertSQL 向 n_chat_messages 插入带 thread_root_id 的话题文本回复。
const chatThreadSendInsertSQL = `INSERT INTO n_chat_messages
(message_id,channel_id,group_id,author_id,message_type,content,reply_to_message_id,thread_root_id)
VALUES (:message_id,:channel_id,:group_id,:user_id,'text',:content,:reply,:thread_root_id)`

// lockChatThreadTargets 按固定顺序锁定话题根与可选被引用子消息，强制维持单层话题树不变量：
// 1) 话题根自身 thread_root_id 必须为 NULL（禁止对子回复再开二级话题）；
// 2) 若显式指定 reply_to_message_id 且不同于根消息，则该被引用消息必须归属于当前同一话题根。
// The caller holds the group and member locks used by channel access changes
// and message deletion. The root is locked before its quoted child and assets.
func lockChatThreadTargets(ctx context.Context, tx *sql.Tx, input chatSendInput, viewer, channel, group int64) error {
	root := *input.threadRoot
	binds := []any{sql.Named("channel_id", channel), sql.Named("group_id", group),
		sql.Named("viewer_id", viewer), sql.Named("message_offset", input.thread.messageOffset),
		sql.Named("membership_offset", input.thread.membershipOffset)}
	lock := func(target int64) (sql.NullInt64, error) {
		var parent sql.NullInt64
		err := tx.QueryRowContext(ctx, chatThreadSendTargetSQL, append(binds, sql.Named("message_id", target))...).Scan(&parent)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			return parent, errChatThreadMissing
		case err != nil:
			return parent, errChatThreadUnavailable
		default:
			return parent, nil
		}
	}
	parent, err := lock(root)
	if err != nil {
		return err
	}
	// 目标根消息本身已有父级 thread_root_id，说明其是子回复而非根消息，拒绝嵌套话题。
	if parent.Valid {
		return errChatThreadMissing
	}
	// 未传 reply 或直接引用话题根本身时，无需再次锁行。
	if input.reply == nil || *input.reply == root {
		return nil
	}
	parent, err = lock(*input.reply)
	if err != nil {
		return err
	}
	// 话题内引用的非根消息必须隶属于同一个 thread_root_id，禁止跨话题或引用普通频道消息。
	if !parent.Valid || parent.Int64 != root {
		return errChatThreadMissing
	}
	return nil
}
