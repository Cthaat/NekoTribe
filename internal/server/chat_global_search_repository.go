package server

import (
	"context"
	"database/sql"
	"strings"
)

const chatSearchChannelCTE = `channel_audience AS (
 SELECT c.channel_id,c.group_id,gm.joined_at ` + chatChannelReadTablesSQL + `
 WHERE ` + chatChannelReadGateSQL + `
), eligible AS (
 SELECT msg.message_id,msg.channel_id,msg.group_id,msg.author_id,msg.thread_root_id,msg.content,
        ` + chatReadMessageUTC + ` AS created_utc
 FROM n_chat_messages msg JOIN channel_audience a
   ON a.channel_id=msg.channel_id AND a.group_id=msg.group_id
 JOIN v_user_profile_public author ON author.user_id=msg.author_id
 WHERE msg.is_deleted=0
   AND ` + chatReadMessageUTC + ` >= SYS_EXTRACT_UTC(FROM_TZ(a.joined_at,:membership_offset))
   AND ` + chatReadUnblockedAuthor + `
), channel_hits AS (
 SELECT 'channel' AS kind,2 AS source_rank,e.message_id,e.channel_id AS resource_id,
        e.author_id AS sender_id,e.content,e.created_utc
 FROM eligible e WHERE ` + chatReadVisibleRoot + `
)`

// Same participant and two-way block policy as the existing direct_typing_peer
// query, applied to the authorized set within this Oracle snapshot.
const chatReadDirectAudienceCTE = `direct_audience AS (
 SELECT c.conversation_id,c.user_low_id,c.user_high_id
 FROM n_direct_conversations c
 JOIN n_users lo ON lo.user_id=c.user_low_id AND lo.is_active=1 AND lo.status='active'
 JOIN n_users hi ON hi.user_id=c.user_high_id AND hi.is_active=1 AND hi.status='active'
 WHERE c.is_deleted=0 AND :viewer_id IN (c.user_low_id,c.user_high_id)
   AND NOT EXISTS (
     SELECT 1 FROM n_user_blocks b
     WHERE (b.user_id=c.user_low_id AND b.target_user_id=c.user_high_id)
        OR (b.user_id=c.user_high_id AND b.target_user_id=c.user_low_id)
   )
)`

const chatSearchDirectCTE = chatReadDirectAudienceCTE + `, direct_hits AS (
 SELECT 'direct' AS kind,1 AS source_rank,dm.message_id,dm.conversation_id AS resource_id,
        dm.sender_id,dm.content,SYS_EXTRACT_UTC(FROM_TZ(dm.created_at,:direct_offset)) AS created_utc
 FROM n_direct_messages dm JOIN direct_audience a ON a.conversation_id=dm.conversation_id
 WHERE dm.is_deleted=0 AND dm.sender_id IN (a.user_low_id,a.user_high_id)
)`

const chatSearchFilterSQL = `
SELECT hit.kind,hit.message_id,hit.resource_id,hit.sender_id,hit.content,
 TO_CHAR(hit.created_utc,'` + chatThreadOracleTimestamp + `')
FROM hits hit WHERE (:search_sender=0 OR hit.sender_id=:search_sender)
 AND (:search_start IS NULL OR hit.created_utc >= TO_TIMESTAMP(:search_start,'` + chatThreadOracleTimestamp + `'))
 AND (:search_end IS NULL OR hit.created_utc < TO_TIMESTAMP(:search_end,'` + chatThreadOracleTimestamp + `'))
 AND (:before_rank=0 OR hit.created_utc < TO_TIMESTAMP(:before_at,'` + chatThreadOracleTimestamp + `')
  OR (hit.created_utc=TO_TIMESTAMP(:before_at,'` + chatThreadOracleTimestamp + `') AND (
    hit.source_rank < :before_rank OR (hit.source_rank=:before_rank AND hit.message_id < :before_id)
  )))
`

func chatGlobalSearchSQL(scope string) string {
	ctes, candidates := chatSearchChannelCTE, "SELECT * FROM channel_hits"
	switch scope {
	case "all":
		ctes += "," + chatSearchDirectCTE
		candidates += " UNION ALL SELECT * FROM direct_hits"
	case "direct":
		ctes, candidates = chatSearchDirectCTE, "SELECT * FROM direct_hits"
	}
	keyword := strings.ReplaceAll(chatMessageSearchContract.SQL["keyword"], "{message}", "hit")
	return "WITH " + ctes + ", hits AS (" + candidates + ")" + chatSearchFilterSQL +
		keyword + " ORDER BY hit.created_utc DESC,hit.source_rank DESC,hit.message_id DESC FETCH FIRST :sample_count ROWS ONLY"
}

func scanChatGlobalSearchHit(row *sql.Rows) (chatGlobalSearchHit, error) {
	var hit chatGlobalSearchHit
	var id int64
	var content sql.NullString
	if err := row.Scan(&hit.Kind, &hit.MessageID, &id, &hit.SenderID, &content, &hit.CreatedAt); err != nil {
		return hit, err
	}
	if !usableChatReadID(id) || !usableChatReadID(hit.MessageID) || !usableChatReadID(hit.SenderID) ||
		!validChatReadCursorTime(hit.CreatedAt) {
		return hit, errChatGlobalSearchUnavailable
	}
	switch hit.Kind {
	case "channel":
		hit.ChannelID = &id
	case "direct":
		hit.ConversationID = &id
		content.String = directVisibleContent(content.String)
	default:
		return hit, errChatGlobalSearchUnavailable
	}
	hit.Content = nullableString(content)
	return hit, nil
}

func (s OracleSessions) SearchChatMessages(ctx context.Context, viewer int64, query chatGlobalSearchQuery, cfg chatGlobalSearchConfig, channel chatThreadConfig) ([]chatGlobalSearchHit, error) {
	withChannel := query.scope == "all" || query.scope == "channel"
	withDirect := query.scope == "all" || query.scope == "direct"
	if !withChannel && !withDirect || withDirect &&
		(!cfg.directNoViewerRemovalVerified || !validChatThreadOffset(cfg.directOffset)) {
		return nil, errChatGlobalSearchUnavailable
	}
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, errChatGlobalSearchUnavailable
	}
	defer tx.Rollback()

	binds := []any{sql.Named("viewer_id", viewer), sql.Named("search_keyword", query.filter.keyword),
		sql.Named("search_sender", query.filter.sender), sql.Named("search_start", nullablePostString(query.filter.start)),
		sql.Named("search_end", nullablePostString(query.filter.end)), sql.Named("before_at", nullablePostString(query.before.At)),
		sql.Named("before_rank", chatSourceRank(query.before.Kind)), sql.Named("before_id", query.before.ID),
		sql.Named("sample_count", query.limit+1)}
	if withChannel {
		if err := readyChatThread(ctx, tx, channel); err != nil {
			return nil, errChatGlobalSearchUnavailable
		}
		binds = append(binds, sql.Named("user_id", viewer),
			sql.Named("message_offset", channel.messageOffset), sql.Named("membership_offset", channel.membershipOffset))
	}
	if withDirect {
		binds = append(binds, sql.Named("direct_offset", cfg.directOffset))
	}
	return collectChatRows(ctx, tx, chatGlobalSearchSQL(query.scope), binds, scanChatGlobalSearchHit)
}
