// 文件职责：实现全局聊天消息搜索的 Oracle 只读事务仓储查询。
// 核心流程：根据 scope 拼接频道/私聊受众与可见消息 CTE -> 统一换算 UTC 时间戳并应用发送者、时间窗、
// 三元组游标与契约关键词过滤 -> 扫描结果并校验 ID/时间合法性及私聊内容可见性脱敏。
// 关键不变量：任何未通过结构目录校验（频道）或无单方删消息基线校验（私聊）的请求均采用 fail-closed 返回不可用。
package server

import (
	"context"
	"database/sql"
	"strings"
)

// chatSearchChannelCTE 构造群组频道消息的可见性流水线：
// 1) channel_audience 筛出当前成员有权的频道及其入群时间；
// 2) eligible 过滤删除消息、入群前历史、非公开作者及双向拉黑作者；
// 3) channel_hits 要求话题回复的根消息同样位于 eligible 中，防止孤儿回复泄漏。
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

// chatReadDirectAudienceCTE 筛选当前用户参与、双方账号均活跃且无双向拉黑关系的未删除私聊会话。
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

// chatSearchDirectCTE 在授权私聊会话内提取未删除且发送者属于会话双方的消息，并将创建时间换算为 UTC。
const chatSearchDirectCTE = chatReadDirectAudienceCTE + `, direct_hits AS (
 SELECT 'direct' AS kind,1 AS source_rank,dm.message_id,dm.conversation_id AS resource_id,
        dm.sender_id,dm.content,SYS_EXTRACT_UTC(FROM_TZ(dm.created_at,:direct_offset)) AS created_utc
 FROM n_direct_messages dm JOIN direct_audience a ON a.conversation_id=dm.conversation_id
 WHERE dm.is_deleted=0 AND dm.sender_id IN (a.user_low_id,a.user_high_id)
)`

// chatSearchFilterSQL 对汇总候选集统一施加发送者过滤、半开时间区间 [start, end) 以及三元组降序游标条件。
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

// chatGlobalSearchSQL 按检索范围（all/channel/direct）动态组合 CTE、UNION ALL、契约关键词谓词及 TOP-N 排序。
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

// scanChatGlobalSearchHit 扫描单行全局搜索结果，校验所有安全 ID 与游标时间格式，并对私聊内容执行可见性转换。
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
		// 对私聊消息内容应用与私聊历史一致的可见内容归一化/脱敏规则。
		content.String = directVisibleContent(content.String)
	default:
		return hit, errChatGlobalSearchUnavailable
	}
	hit.Content = nullableString(content)
	return hit, nil
}

// SearchChatMessages 在 Oracle 只读快照事务中执行全局搜索，返回最多 limit+1 条结果以供上层判定 has_next。
func (s OracleSessions) SearchChatMessages(ctx context.Context, viewer int64, query chatGlobalSearchQuery, cfg chatGlobalSearchConfig, channel chatThreadConfig) ([]chatGlobalSearchHit, error) {
	withChannel := query.scope == "all" || query.scope == "channel"
	withDirect := query.scope == "all" || query.scope == "direct"
	// 私聊搜索前必须验证无单方删除基线与私聊时间戳偏移配置，防止跨时区误判或越权泄漏。
	if !withChannel && !withDirect || withDirect &&
		(!cfg.directNoViewerRemovalVerified || !validChatThreadOffset(cfg.directOffset)) {
		return nil, errChatGlobalSearchUnavailable
	}
	// 开启只读事务以在同一 Oracle 一致性快照下联合检索频道与私聊表。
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
		// 频道分支依赖话题 schema 目录与时间偏移就绪，否则直接 fail-closed。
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
