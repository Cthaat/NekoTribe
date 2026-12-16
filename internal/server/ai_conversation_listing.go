// AI 会话列表的游标分页与实时权限过滤实现。
// 按 conversation_id 升序分批拉取并在事务内二次鉴权，避免权限回收后泄露历史会话；
// 上游由 ai_conversation_http.go 调用，下游查询 Oracle n_ai_conversations 表。
package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

// conversationPage 表示一页 AI 会话列表响应；NextCursor 为空表示已到达末尾。
type conversationPage struct {
	Items      []conversationRecord `json:"items"`
	NextCursor *string              `json:"next_cursor"`
}

// conversationListTx 抽象会话列表分页所需的事务查询与单条鉴权能力，便于解耦测试与 Oracle 实现。
type conversationListTx interface {
	fetch(context.Context, int64, string, int, bool, string, *int64, string, knowledgeScope) ([]conversationRecord, error)
	authorize(context.Context, int64, conversationInput, moderationPolicy) error
}

// validListPurpose 校验列表查询允许的会话用途值；空字符串表示不按用途过滤。
func validListPurpose(purpose string) bool {
	switch purpose {
	case "", "knowledge", "writing", "group", "moderation":
		return true
	default:
		return false
	}
}

// listConversationPage 在单一事务内执行带实时权限过滤的游标分页：
// 1) 校验分页及组合过滤条件；2) 预探测审核权限供 SQL 预筛选；
// 3) 最多向后扫描 10 批，逐条校验排序与权限，凑满 limit 或确认无后续记录时返回。
func listConversationPage(ctx context.Context, tx conversationListTx, user int64, after string, limit int, purpose string, groupID *int64, targetTitle string, knowledgeFilter knowledgeScope, policy moderationPolicy) (conversationPage, error) {
	empty := conversationPage{Items: []conversationRecord{}}
	if user <= 0 || user > 9007199254740991 || (after != "" && !conversationUUID.MatchString(after)) || limit < 1 || limit > 50 || !validListPurpose(purpose) {
		return empty, errConversationInvalid
	}
	if groupID != nil && (purpose != "group" || *groupID < 1 || *groupID > 9007199254740991) {
		return empty, errConversationInvalid
	}
	if targetTitle != "" && purpose != "moderation" {
		return empty, errConversationInvalid
	}
	if knowledgeFilter != "" {
		if !knowledgeFilter.valid() || (purpose != "" && purpose != "knowledge") {
			return empty, errConversationInvalid
		}
		purpose = "knowledge"
	}
	// 预先判定用户是否具备审核会话权限，使 SQL 层可直接过滤掉无权查看的 moderation 记录。
	moderationAllowed := true
	if err := tx.authorize(ctx, user, conversationInput{Purpose: "moderation"}, policy); err != nil {
		if !errors.Is(err, errConversationForbidden) {
			return empty, errSessionStore
		}
		moderationAllowed = false
	}
	// 数据库中 UUID 统一小写存储，比较前先归一化游标防止大小写排序错乱。
	scanAfter := strings.ToLower(after)
	page := conversationPage{Items: []conversationRecord{}}
	// 最多向前推进 10 批，防止连续命中大量已失权会话时拖慢单次请求。
	for batch := 0; batch < 10; batch++ {
		// 多取 1 条（limit+1）以探测是否存在下一页。
		rows, err := tx.fetch(ctx, user, scanAfter, limit+1, moderationAllowed, purpose, groupID, targetTitle, knowledgeFilter)
		if err != nil {
			return empty, errSessionStore
		}
		for _, record := range rows {
			// 严格校验底层返回满足游标单调递增和所有查询条件，防御异常数据或 SQL 退化。
			if !conversationUUID.MatchString(record.ID) || record.ID <= scanAfter || (purpose != "" && record.Purpose != purpose) ||
				(knowledgeFilter != "" && record.KnowledgeScope != knowledgeFilter) ||
				(groupID != nil && (record.GroupID == nil || *record.GroupID != *groupID)) ||
				(targetTitle != "" && (record.Title == nil || *record.Title != targetTitle || record.GroupID != nil)) {
				return empty, errSessionStore
			}
			scanAfter = record.ID
			scope, err := validateConversationInput(record.access())
			if err != nil {
				return empty, errSessionStore
			}
			// 对每条记录执行实时权限复核，无权访问的会话静默跳过。
			if err = tx.authorize(ctx, user, scope, policy); err != nil {
				if errors.Is(err, errConversationForbidden) {
					continue
				}
				return empty, errSessionStore
			}
			// 收集满 limit 条后又发现一条有效记录，即确认存在下一页，游标指向当前页最后一项。
			if len(page.Items) == limit {
				cursor := page.Items[len(page.Items)-1].ID
				page.NextCursor = &cursor
				return page, nil
			}
			page.Items = append(page.Items, record)
		}
		// 返回行数少于 limit+1 说明底层已扫描到末尾，无需返回下一页游标。
		if len(rows) < limit+1 {
			return page, nil
		}
		// 当前批虽然未凑满整页但已有有效项且后续仍有数据，提前返回避免多次翻批放大延迟。
		if len(page.Items) > 0 {
			cursor := page.Items[len(page.Items)-1].ID
			page.NextCursor = &cursor
			return page, nil
		}
	}
	// 连续 10 批均无可用项且未触底，视为异常存储状态并中止。
	return empty, errSessionStore
}

// oracleConversationList 是基于 Oracle 事务的 conversationListTx 实现。
type oracleConversationList struct{ tx *sql.Tx }

// authorize 委托通用会话鉴权逻辑复核单条记录的当前访问权限。
func (o oracleConversationList) authorize(ctx context.Context, user int64, input conversationInput, policy moderationPolicy) error {
	return authorizeConversation(ctx, o.tx, user, input, policy)
}

// fetch 按用户、游标、筛选条件与内联权限条件拉取一批候选会话，并校验每行归属与知识范围合法性。
func (o oracleConversationList) fetch(ctx context.Context, user int64, after string, limit int, moderationAllowed bool, purpose string, groupID *int64, targetTitle string, knowledgeFilter knowledgeScope) ([]conversationRecord, error) {
	var cursor any
	if after != "" {
		cursor = after
	}
	allowed := 0
	if moderationAllowed {
		allowed = 1
	}
	var scope any
	if purpose != "" {
		scope = purpose
	}
	var title any
	if targetTitle != "" {
		title = targetTitle
	}
	rows, err := o.tx.QueryContext(ctx, `SELECT c.conversation_id,c.owner_user_id,c.purpose,c.group_id,c.knowledge_scope,c.title,c.created_at,c.updated_at
FROM n_ai_conversations c WHERE c.owner_user_id=:owner_user_id
AND (:after_id IS NULL OR c.conversation_id>:after_id)
AND (:purpose IS NULL OR c.purpose=:purpose)
AND (:group_id IS NULL OR c.group_id=:group_id)
AND (:target_title IS NULL OR (c.title=:target_title AND c.group_id IS NULL))
AND (:knowledge_scope IS NULL OR c.knowledge_scope=:knowledge_scope)
AND (c.purpose='writing' OR (c.purpose='knowledge' AND (c.knowledge_scope<>'group' OR EXISTS (
  SELECT 1 FROM n_group_members gm JOIN n_groups g ON g.group_id=gm.group_id AND g.is_active=1 AND g.is_deleted=0
  WHERE gm.group_id=c.group_id AND gm.user_id=:owner_user_id AND gm.status='active'
))) OR (c.purpose='group' AND fn_has_group_permission(:owner_user_id,c.group_id,'admin')=1) OR (c.purpose='moderation' AND :moderation_allowed=1))
ORDER BY c.conversation_id ASC FETCH FIRST :row_limit ROWS ONLY`, sql.Named("owner_user_id", user), sql.Named("after_id", cursor), sql.Named("purpose", scope), sql.Named("group_id", groupID), sql.Named("target_title", title), sql.Named("knowledge_scope", nullableRegistration(string(knowledgeFilter))), sql.Named("moderation_allowed", allowed), sql.Named("row_limit", limit))
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	result := []conversationRecord{}
	for rows.Next() {
		var r conversationRecord
		var owner int64
		var group sql.NullInt64
		var storedScope knowledgeScope
		var title sql.NullString
		var created, updated sql.NullTime
		if rows.Scan(&r.ID, &owner, &r.Purpose, &group, &storedScope, &title, &created, &updated) != nil || owner != user || r.readKnowledgeScope(storedScope) != nil {
			return nil, errSessionStore
		}
		if group.Valid {
			value := group.Int64
			r.GroupID = &value
		}
		r.Title = nullableString(title)
		if value := profileDate(created); value != nil {
			r.CreatedAt = *value
		}
		if value := profileDate(updated); value != nil {
			r.UpdatedAt = *value
		}
		result = append(result, r)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return nil, errSessionStore
	}
	return result, nil
}

// listAIConversations 使用默认 Schema 校验查询指定用户可见的 AI 会话分页列表。
func (s OracleSessions) listAIConversations(ctx context.Context, user int64, after string, limit int, purpose string, groupID *int64, targetTitle string, knowledgeFilter knowledgeScope, policy moderationPolicy) (conversationPage, error) {
	return s.listAIConversationsOperation(ctx, user, after, limit, purpose, groupID, targetTitle, knowledgeFilter, policy, verifyConversationSchema)
}

// listAIConversationsOperation 管理独立数据库连接、Schema 校验与事务生命周期，执行会话列表查询；
// 任何连接关闭或事务提交/回滚异常都会清空返回值并统一报告 errSessionStore。
func (s OracleSessions) listAIConversationsOperation(ctx context.Context, user int64, after string, limit int, purpose string, groupID *int64, targetTitle string, knowledgeFilter knowledgeScope, policy moderationPolicy, verify func(context.Context, *sql.Conn) error) (result conversationPage, err error) {
	if user <= 0 || user > 9007199254740991 || (after != "" && !conversationUUID.MatchString(after)) || limit < 1 || limit > 50 {
		return result, errConversationInvalid
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return result, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			result = conversationPage{}
			err = errSessionStore
		}
	}()
	if verify(ctx, conn) != nil {
		return result, errConversationSchema
	}
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return result, errSessionStore
	}
	committed := false
	defer func() {
		if !committed && tx.Rollback() != nil {
			result = conversationPage{}
			err = errSessionStore
		}
	}()
	result, e = listConversationPage(ctx, oracleConversationList{tx}, user, after, limit, purpose, groupID, targetTitle, knowledgeFilter, policy)
	if e != nil {
		return conversationPage{}, e
	}
	committed = true
	if tx.Commit() != nil {
		return conversationPage{}, errSessionStore
	}
	return result, nil
}
