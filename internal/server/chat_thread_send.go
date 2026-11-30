package server

import (
	"context"
	"database/sql"
	"errors"
)

const chatThreadSendTargetSQL = `SELECT msg.thread_root_id FROM n_chat_messages msg
WHERE msg.message_id=:message_id AND msg.channel_id=:channel_id AND msg.group_id=:group_id AND msg.is_deleted=0
AND EXISTS (SELECT 1 FROM v_user_profile_public author WHERE author.user_id=msg.author_id)
AND ` + chatReadUnblockedAuthor + `
AND EXISTS (SELECT 1 FROM n_group_members gm WHERE gm.group_id=msg.group_id AND gm.user_id=:viewer_id AND gm.status='active'
 AND ` + chatReadMessageUTC + ` >= SYS_EXTRACT_UTC(FROM_TZ(gm.joined_at,:membership_offset)))
FOR UPDATE OF msg.message_id`

const chatThreadSendInsertSQL = `INSERT INTO n_chat_messages
(message_id,channel_id,group_id,author_id,message_type,content,reply_to_message_id,thread_root_id)
VALUES (:message_id,:channel_id,:group_id,:user_id,'text',:content,:reply,:thread_root_id)`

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
	if parent.Valid {
		return errChatThreadMissing
	}
	if input.reply == nil || *input.reply == root {
		return nil
	}
	parent, err = lock(*input.reply)
	if err != nil {
		return err
	}
	if !parent.Valid || parent.Int64 != root {
		return errChatThreadMissing
	}
	return nil
}
