// AI 会话与消息的 Oracle 核心持久化层实现。
// 覆盖会话创建/读取/删除、用户及助手消息（写作、知识问答、群运营草稿、审核建议）的加锁串行写入，
// 以及历史消息分页拉取与实时源一致性校验（源变更时自动降级或截断上下文）。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// AI 会话存储层的哨兵错误与标识符格式约束：
// conversationUUID 仅接受标准 UUIDv4 字符串；aiProfileID 约束模型配置标识的字符集与最大长度（64）。
var (
	errConversationInvalid   = errors.New("conversation input invalid")
	errConversationNotFound  = errors.New("conversation not found")
	errConversationForbidden = errors.New("conversation access forbidden")
	errConversationSchema    = errors.New("conversation schema unavailable")
	errConversationConflict  = errors.New("conversation changed")
	conversationUUID         = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	aiProfileID              = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
)

// conversationRecord 为对外返回的 AI 会话主记录视图。
type conversationRecord struct {
	ID             string         `json:"conversation_id"`
	Purpose        string         `json:"purpose"`
	GroupID        *int64         `json:"group_id"`
	KnowledgeScope knowledgeScope `json:"knowledge_scope,omitempty"`
	Title          *string        `json:"title"`
	CreatedAt      string         `json:"created_at"`
	UpdatedAt      string         `json:"updated_at"`
}

// conversationInput 表示创建会话或执行权限复核时所需的会话作用域描述。
type conversationInput struct {
	Purpose        string
	GroupID        *int64
	KnowledgeScope knowledgeScope
	Title          string
}

// access 提取该会话记录用于鉴权和知识范围校验的最小作用域信息。
func (r conversationRecord) access() conversationInput {
	return conversationInput{Purpose: r.Purpose, GroupID: r.GroupID, KnowledgeScope: r.KnowledgeScope}
}

// readKnowledgeScope 校验数据库存储的 knowledge_scope 字段合法性：
// 非知识会话在库中必须为默认值 public 且不对外透出，知识会话则原样写回记录。
func (r *conversationRecord) readKnowledgeScope(stored knowledgeScope) error {
	if !stored.valid() || (r.Purpose != "knowledge" && stored != knowledgePublic) {
		return errSessionStore
	}
	if r.Purpose == "knowledge" {
		r.KnowledgeScope = stored
	}
	return nil
}

// assistantMessageInput 封装服务端写入助手消息时所需的乐观锁序号、模型审计元数据及各领域结构化载荷。
type assistantMessageInput struct {
	Content               string
	ExpectedSequence      int64
	ModelID               string
	ModelVersion          string
	ConfigRevision        int64
	SkillGeneration       int64
	Knowledge             bool
	KnowledgeDependencies []knowledgeCandidate
	ContextSnapshot       []conversationHistoryMessage
	GroupDraft            *groupDraftRecord
	ModerationAdvice      *moderationAdviceRecord
}

// conversationMessage 为消息写入成功后返回的轻量元数据。
type conversationMessage struct {
	ID             string `json:"message_id"`
	ConversationID string `json:"conversation_id"`
	SequenceNo     int64  `json:"sequence_no"`
	Role           string `json:"role"`
}

// conversationHistoryMessage 为历史消息查询返回的完整视图，包含按用途还原的引用、草稿来源或审核建议。
type conversationHistoryMessage struct {
	ID                    string               `json:"message_id"`
	ConversationID        string               `json:"conversation_id"`
	SequenceNo            int64                `json:"sequence_no"`
	Role                  string               `json:"role"`
	Content               string               `json:"content"`
	ModelID               *string              `json:"model_id"`
	ModelVersion          *string              `json:"model_version"`
	ConfigRevision        *int64               `json:"config_revision"`
	CreatedAt             string               `json:"created_at"`
	Citations             []knowledgeCitation  `json:"citations,omitempty"`
	KnowledgeDependencies []knowledgeCandidate `json:"-"`
	GroupSources          *[]groupDraftSource  `json:"group_sources,omitempty"`
	GroupTools            []string             `json:"group_tools,omitempty"`
	ModerationAdvice      json.RawMessage      `json:"moderation_advice,omitempty"`
	ModerationFeedback    string               `json:"moderation_feedback,omitempty"`
}

// moderationPolicy 描述审核类会话的访问授权策略（全放行开发开关或白名单账号/邮箱集合）。
type moderationPolicy struct {
	AllowAll bool
	Accounts map[string]bool
}

// createAIConversation 在校验 Schema 与权限后创建一条新的 AI 会话记录。
func (s OracleSessions) createAIConversation(ctx context.Context, user int64, input conversationInput, policy moderationPolicy) (conversationRecord, error) {
	return s.conversationOperation(ctx, user, "", &input, policy, verifyConversationSchema)
}

// readAIConversation 读取并鉴权用户拥有的单条 AI 会话。
func (s OracleSessions) readAIConversation(ctx context.Context, user int64, id string, policy moderationPolicy) (conversationRecord, error) {
	return s.conversationOperation(ctx, user, id, nil, policy, verifyConversationSchema)
}

// deleteAIConversation 删除用户拥有的指定 AI 会话（级联清理下属消息）。
func (s OracleSessions) deleteAIConversation(ctx context.Context, user int64, id string, policy moderationPolicy) error {
	return s.deleteAIConversationOperation(ctx, user, id, policy, verifyConversationSchema)
}

// deleteAIConversationOperation 在单事务中先加行锁读取并鉴权，再按主键与归属用户删除，
// 提交前二次复核权限以防止并发权限变更。
func (s OracleSessions) deleteAIConversationOperation(ctx context.Context, user int64, id string, policy moderationPolicy, verify func(context.Context, *sql.Conn) error) (err error) {
	if user <= 0 || user > 9007199254740991 {
		return errConversationInvalid
	}
	if !conversationUUID.MatchString(id) {
		return errConversationNotFound
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			err = errSessionStore
		}
	}()
	if verify(ctx, conn) != nil {
		return errConversationSchema
	}
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return errSessionStore
	}
	commitStarted := false
	defer func() {
		if !commitStarted && tx.Rollback() != nil {
			err = errSessionStore
		}
	}()
	record, e := readConversationRow(ctx, tx, user, id, policy, true)
	if e != nil {
		return e
	}
	result, e := tx.ExecContext(ctx, `DELETE FROM n_ai_conversations WHERE conversation_id=:conversation_id AND owner_user_id=:owner_user_id`, sql.Named("conversation_id", id), sql.Named("owner_user_id", user))
	if e != nil {
		return errSessionStore
	}
	rows, e := result.RowsAffected()
	if e != nil || rows != 1 {
		return errSessionStore
	}
	if e = authorizeConversation(ctx, tx, user, record.access(), policy); e != nil {
		return e
	}
	commitStarted = true
	if tx.Commit() != nil {
		return errSessionStore
	}
	return nil
}

// appendAIUserMessage 向指定会话追加一条用户消息。
func (s OracleSessions) appendAIUserMessage(ctx context.Context, user int64, id, content string, policy moderationPolicy) (conversationMessage, error) {
	return s.appendAIUserMessageOperation(ctx, user, id, content, policy, verifyConversationSchema)
}

// This method is for trusted server-side generation only, never direct client input.
// appendAIAssistantMessage 写入可信服务端生成的助手消息（写作/群草稿/审核建议等）。
func (s OracleSessions) appendAIAssistantMessage(ctx context.Context, user int64, id string, input assistantMessageInput, policy moderationPolicy) (conversationMessage, error) {
	return s.appendAIAssistantMessageOperation(ctx, user, id, input, policy, verifyConversationSchema)
}

// appendAIKnowledgeAssistantMessage 将带引用与依赖列表的知识问答助手消息编码并写入会话。
func (s OracleSessions) appendAIKnowledgeAssistantMessage(ctx context.Context, user int64, id string, input assistantMessageInput, sources []knowledgeCandidate, policy moderationPolicy) (conversationMessage, error) {
	return s.appendAIKnowledgeAssistantOperation(ctx, user, id, input, sources, policy, verifyConversationSchema)
}

// listAIConversationMessages 按顺序分页读取会话历史消息并按用途复核还原助手内容。
func (s OracleSessions) listAIConversationMessages(ctx context.Context, user int64, id string, after, before, limit int64, policy moderationPolicy) ([]conversationHistoryMessage, error) {
	return s.listAIHistoryOperation(ctx, user, id, after, before, limit, policy, verifyConversationSchema, false)
}

// listAIRecentConversationMessages 读取最近 50 条有效上下文消息（供多轮模型推理构建历史窗口）。
func (s OracleSessions) listAIRecentConversationMessages(ctx context.Context, user int64, id string, policy moderationPolicy) ([]conversationHistoryMessage, error) {
	return s.listAIHistoryOperation(ctx, user, id, 0, 0, 50, policy, verifyConversationSchema, true)
}

// conversationPolicy 解析配置中的审核放行开关与逗号分隔的白名单账号/邮箱集合（归一化小写）。
func conversationPolicy(allowAll, accounts string) moderationPolicy {
	p := moderationPolicy{Accounts: make(map[string]bool)}
	switch strings.ToLower(strings.TrimSpace(allowAll)) {
	case "1", "true", "yes", "on":
		p.AllowAll = true
	}
	for _, value := range strings.Split(accounts, ",") {
		value = strings.ToLower(strings.TrimSpace(value))
		if value != "" {
			p.Accounts[value] = true
		}
	}
	return p
}

// validateConversationInput 校验会话用途、群组 ID、知识范围的组合约束，并按 UTF-16 长度上限规范化标题。
func validateConversationInput(input conversationInput) (conversationInput, error) {
	validGroup := input.GroupID != nil && *input.GroupID > 0 && *input.GroupID <= maxKnowledgeGroupID
	if input.Purpose != "knowledge" && input.KnowledgeScope != "" {
		return input, errConversationInvalid
	}
	switch input.Purpose {
	case "knowledge":
		// 知识会话未显式指定范围时默认归为公开知识库。
		if input.KnowledgeScope == "" {
			input.KnowledgeScope = knowledgePublic
		}
		if !input.KnowledgeScope.valid() || (input.KnowledgeScope == knowledgeGroup && !validGroup) || (input.KnowledgeScope != knowledgeGroup && input.GroupID != nil) {
			return input, errConversationInvalid
		}
	case "writing", "moderation":
		if input.GroupID != nil {
			return input, errConversationInvalid
		}
	case "group":
		if !validGroup {
			return input, errConversationInvalid
		}
	default:
		return input, errConversationInvalid
	}
	// 与前端/数据库约束对齐：裁剪 JS 语义空白后限制标题不超过 200 个 UTF-16 码元。
	input.Title = strings.TrimFunc(input.Title, jsTrimSpace)
	if len(utf16.Encode([]rune(input.Title))) > 200 {
		return input, errConversationInvalid
	}
	return input, nil
}

// verifyConversationSchema 基于嵌入的契约清单校验 AI 会话所需数据库对象已就绪。
func verifyConversationSchema(ctx context.Context, conn *sql.Conn) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.AIConversationSchemaCatalog, &catalog) != nil || validateFeatureSchema(ctx, conn, catalog, "ai-conversations") != nil {
		return errConversationSchema
	}
	return nil
}

// authorizeConversation 按会话用途执行细粒度访问鉴权：
// 群知识需有效群成员、群运营需群管理员权限、审核需命中审核策略白名单。
func authorizeConversation(ctx context.Context, tx *sql.Tx, user int64, input conversationInput, policy moderationPolicy) error {
	switch input.Purpose {
	case "knowledge":
		if input.KnowledgeScope == knowledgeGroup {
			return requireKnowledgeGroupMember(ctx, tx, user, input.GroupID)
		}
	case "group":
		var allowed sql.NullInt64
		if tx.QueryRowContext(ctx, `SELECT fn_has_group_permission(:user_id,:group_id,:role) AS allowed FROM dual`, sql.Named("user_id", user), sql.Named("group_id", *input.GroupID), sql.Named("role", "admin")).Scan(&allowed) != nil {
			return errSessionStore
		}
		if !allowed.Valid || allowed.Int64 != 1 {
			return errConversationForbidden
		}
	case "moderation":
		allowed, err := checkModerationAccess(ctx, tx, user, policy)
		if err != nil {
			return err
		}
		if !allowed {
			return errConversationForbidden
		}
	}
	return nil
}

// checkModerationAccess 校验指定用户是否具备审核类 AI 能力访问资格。
func checkModerationAccess(ctx context.Context, db publicProfileQueryer, user int64, policy moderationPolicy) (bool, error) {
	if policy.AllowAll {
		return true, nil
	}
	if len(policy.Accounts) == 0 {
		return false, nil
	}
	var username, email sql.NullString
	err := db.QueryRowContext(ctx, `SELECT username,email FROM n_users WHERE user_id=:user_id AND is_active=1 AND status='active'`, sql.Named("user_id", user)).Scan(&username, &email)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errSessionStore
	}
	return policy.Accounts[strings.ToLower(username.String)] || policy.Accounts[strings.ToLower(email.String)], nil
}

// readConversationRow 在事务内读取用户拥有的会话记录（lock=true 时加 FOR UPDATE 行锁），
// 校验存储字段完整性并执行当前作用域鉴权（加锁的群知识会话同时锁定群记录）。
func readConversationRow(ctx context.Context, tx *sql.Tx, user int64, id string, policy moderationPolicy, lock bool) (conversationRecord, error) {
	var result conversationRecord
	var group sql.NullInt64
	var storedScope knowledgeScope
	var title sql.NullString
	var created, updated sql.NullTime
	query := `SELECT conversation_id,purpose,group_id,knowledge_scope,title,created_at,updated_at FROM n_ai_conversations WHERE conversation_id=:conversation_id AND owner_user_id=:owner_user_id`
	if lock {
		query += " FOR UPDATE"
	}
	err := tx.QueryRowContext(ctx, query, sql.Named("conversation_id", id), sql.Named("owner_user_id", user)).Scan(&result.ID, &result.Purpose, &group, &storedScope, &title, &created, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return result, errConversationNotFound
	}
	if err != nil {
		return result, errSessionStore
	}
	if group.Valid {
		value := group.Int64
		result.GroupID = &value
	}
	result.Title = nullableString(title)
	if value := profileDate(created); value != nil {
		result.CreatedAt = *value
	}
	if value := profileDate(updated); value != nil {
		result.UpdatedAt = *value
	}
	if err := result.readKnowledgeScope(storedScope); err != nil {
		return conversationRecord{}, err
	}
	input, err := validateConversationInput(result.access())
	if err != nil {
		return conversationRecord{}, errSessionStore
	}
	if lock && input.KnowledgeScope == knowledgeGroup {
		err = lockKnowledgeGroup(ctx, tx, user, input.GroupID)
	} else {
		err = authorizeConversation(ctx, tx, user, input, policy)
	}
	if err != nil {
		return conversationRecord{}, err
	}
	return result, nil
}

// conversationOperation 统一封装创建（input != nil）与读取（input == nil）会话的事务流程；
// 创建插入后会回读整行以获取数据库生成的默认时间戳并复核鉴权。
func (s OracleSessions) conversationOperation(ctx context.Context, user int64, id string, input *conversationInput, policy moderationPolicy, verify func(context.Context, *sql.Conn) error) (result conversationRecord, err error) {
	if user <= 0 || user > 9007199254740991 {
		return result, errConversationInvalid
	}
	if input == nil && !conversationUUID.MatchString(id) {
		return result, errConversationNotFound
	}
	if input != nil {
		value, e := validateConversationInput(*input)
		if e != nil {
			return result, e
		}
		input = &value
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return result, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			result = conversationRecord{}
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
	commitStarted := false
	defer func() {
		if !commitStarted && tx.Rollback() != nil {
			result = conversationRecord{}
			err = errSessionStore
		}
	}()
	if input != nil {
		if input.KnowledgeScope == knowledgeGroup {
			e = lockKnowledgeGroup(ctx, tx, user, input.GroupID)
		} else {
			e = authorizeConversation(ctx, tx, user, *input, policy)
		}
		if e != nil {
			return result, e
		}
		id, e = randomUUID()
		if e != nil {
			return result, errSessionStore
		}
		storedScope := input.KnowledgeScope
		if storedScope == "" {
			storedScope = knowledgePublic
		}
		insert, e := tx.ExecContext(ctx, `INSERT INTO n_ai_conversations (conversation_id,owner_user_id,purpose,group_id,knowledge_scope,title) VALUES (:conversation_id,:owner_user_id,:purpose,:group_id,:knowledge_scope,:title)`, sql.Named("conversation_id", id), sql.Named("owner_user_id", user), sql.Named("purpose", input.Purpose), sql.Named("group_id", input.GroupID), sql.Named("knowledge_scope", string(storedScope)), sql.Named("title", nullableRegistration(input.Title)))
		if e != nil {
			return result, errSessionStore
		}
		affected, e := insert.RowsAffected()
		if e != nil || affected != 1 {
			return result, errSessionStore
		}
	}
	result, e = readConversationRow(ctx, tx, user, id, policy, false)
	if e != nil {
		return conversationRecord{}, e
	}
	commitStarted = true
	if tx.Commit() != nil {
		return conversationRecord{}, errSessionStore
	}
	return result, nil
}

// The caller authenticates the actor and supplies a trusted moderation policy.
// The row lock serializes sequence allocation; no model call occurs in this transaction.
func (s OracleSessions) appendAIUserMessageOperation(ctx context.Context, user int64, id, content string, policy moderationPolicy, verify func(context.Context, *sql.Conn) error) (result conversationMessage, err error) {
	return s.appendAIMessageOperation(ctx, user, id, content, nil, policy, verify)
}
// appendAIAssistantMessageOperation 校验助手消息元信息，并对群运营草稿或审核建议载荷执行
// 序列化、反向解码自检以及技能代次匹配校验，随后委托通用事务写入。
func (s OracleSessions) appendAIAssistantMessageOperation(ctx context.Context, user int64, id string, input assistantMessageInput, policy moderationPolicy, verify func(context.Context, *sql.Conn) error) (conversationMessage, error) {
	// 常规助手消息必须紧跟至少一条用户消息（ExpectedSequence >= 1）；群草稿与审核建议允许作为首条消息（ExpectedSequence == 0）。
	if input.ExpectedSequence < 0 || (input.ExpectedSequence == 0 && input.GroupDraft == nil && input.ModerationAdvice == nil) || input.ExpectedSequence >= 9999999999 || !aiProfileID.MatchString(input.ModelID) ||
		(input.ModelVersion != "" && !ai.ValidModelVersion(input.ModelVersion)) || input.ConfigRevision < 1 || input.ConfigRevision > 999999999999999 {
		return conversationMessage{}, errConversationInvalid
	}
	if input.GroupDraft != nil {
		content, err := json.Marshal(input.GroupDraft)
		if err != nil || decodeGroupDraft(string(content)) == nil || input.GroupDraft.SkillGeneration != input.SkillGeneration {
			return conversationMessage{}, errConversationInvalid
		}
		input.Content = string(content)
	}
	if input.ModerationAdvice != nil {
		content, err := json.Marshal(input.ModerationAdvice)
		if err != nil || decodeModerationAdvice(string(content)) == nil ||
			input.ModerationAdvice.SkillGeneration != input.SkillGeneration {
			return conversationMessage{}, errConversationInvalid
		}
		input.Content = string(content)
	}
	return s.appendAIMessageOperation(ctx, user, id, input.Content, &input, policy, verify)
}

// appendAIKnowledgeAssistantOperation 校验知识助手消息的技能代次、上下文快照与依赖覆盖关系，
// 将正文、引用和依赖打包为标准知识消息格式后再落库。
func (s OracleSessions) appendAIKnowledgeAssistantOperation(ctx context.Context, user int64, id string, input assistantMessageInput, sources []knowledgeCandidate, policy moderationPolicy, verify func(context.Context, *sql.Conn) error) (conversationMessage, error) {
	if input.SkillGeneration < 1 || input.SkillGeneration > 999999999999999 {
		return conversationMessage{}, errConversationInvalid
	}
	if input.ContextSnapshot != nil {
		// 复核推理时选取的上下文快照是否自洽、末条序号对齐预期且其依赖均已纳入本次守卫集合。
		selected, err := selectKnowledgeContext(input.ContextSnapshot, 4000000, 20)
		if err != nil || len(selected.Snapshot) != len(input.ContextSnapshot) || selected.Snapshot[len(selected.Snapshot)-1].SequenceNo != input.ExpectedSequence {
			return conversationMessage{}, errConversationInvalid
		}
		guarded := sources
		if len(input.KnowledgeDependencies) > 0 {
			guarded = input.KnowledgeDependencies
		}
		if !knowledgeContainsReferences(guarded, selected.Sources) {
			return conversationMessage{}, errConversationInvalid
		}
		input.ContextSnapshot = selected.Snapshot
	}
	content, err := encodeKnowledgeMessageWithDependencies(input.Content, sources, input.KnowledgeDependencies)
	if err != nil {
		return conversationMessage{}, errConversationInvalid
	}
	input.Content = content
	input.Knowledge = true
	return s.appendAIAssistantMessageOperation(ctx, user, id, input, policy, verify)
}

// checkKnowledgeContextSnapshot 在写事务内重读历史消息并还原助手条目，
// 确认推理期间会话上下文、引用以及历史知识依赖均未发生变更，否则返回 errConversationConflict。
func checkKnowledgeContextSnapshot(ctx context.Context, tx *sql.Tx, user int64, id string, access conversationInput, snapshot []conversationHistoryMessage) error {
	rows, err := tx.QueryContext(ctx, `SELECT m.sequence_no,m.role,m.content FROM n_ai_messages m JOIN n_ai_conversations c ON c.conversation_id=m.conversation_id WHERE m.conversation_id=:conversation_id AND c.owner_user_id=:owner_user_id AND m.sequence_no>:after_sequence ORDER BY m.sequence_no ASC FETCH FIRST :row_limit ROWS ONLY`, sql.Named("conversation_id", id), sql.Named("owner_user_id", user), sql.Named("after_sequence", snapshot[0].SequenceNo-1), sql.Named("row_limit", len(snapshot)))
	if err != nil {
		return errSessionStore
	}
	actual := make([]conversationHistoryMessage, 0, len(snapshot))
	for rows.Next() {
		var m conversationHistoryMessage
		if rows.Scan(&m.SequenceNo, &m.Role, &m.Content) != nil {
			rows.Close()
			return errSessionStore
		}
		actual = append(actual, m)
	}
	if rows.Err() != nil {
		rows.Close()
		return errSessionStore
	}
	if rows.Close() != nil {
		return errSessionStore
	}
	if len(actual) != len(snapshot) {
		return errConversationConflict
	}
	for i, expected := range snapshot {
		m := actual[i]
		if m.SequenceNo != expected.SequenceNo || m.Role != expected.Role {
			return errConversationConflict
		}
		if m.Role == "assistant" {
			restored, e := restoreConversationKnowledgeMessage(ctx, tx, user, access, m.Content, false)
			if errors.Is(e, errKnowledgeHistory) || errors.Is(e, errKnowledgeSourceChanged) {
				return errConversationConflict
			}
			if e != nil {
				return e
			}
			if restored.Answer == nil {
				return errSessionStore
			}
			m.Content = *restored.Answer
			m.Citations = restored.Citations
			if !slices.Equal(restored.Dependencies, expected.KnowledgeDependencies) {
				return errConversationConflict
			}
		}
		if m.Content != expected.Content || len(m.Citations) != len(expected.Citations) {
			return errConversationConflict
		}
		for j := range m.Citations {
			if m.Citations[j] != expected.Citations[j] {
				return errConversationConflict
			}
		}
	}
	return nil
}
// appendAIMessageOperation 是用户消息（assistant == nil）与助手消息共享的核心写事务：
// 锁定会话行串行分配 sequence_no，在插入前后对技能代次、群草稿证据、审核条款、知识源及上下文快照做双向一致性守卫。
func (s OracleSessions) appendAIMessageOperation(ctx context.Context, user int64, id, content string, assistant *assistantMessageInput, policy moderationPolicy, verify func(context.Context, *sql.Conn) error) (result conversationMessage, err error) {
	if user <= 0 || user > 9007199254740991 {
		return result, errConversationInvalid
	}
	if !conversationUUID.MatchString(id) {
		return result, errConversationNotFound
	}
	if len(content) == 0 || len(content) > 65536 || !utf8.ValidString(content) {
		return result, errConversationInvalid
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return result, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			result = conversationMessage{}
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
	commitStarted := false
	defer func() {
		if !commitStarted && tx.Rollback() != nil {
			result = conversationMessage{}
			err = errSessionStore
		}
	}()
	// 加 FOR UPDATE 行锁读取会话，串行化同一会话的并发写消息操作。
	record, e := readConversationRow(ctx, tx, user, id, policy, true)
	if e != nil {
		return result, e
	}
	// 严格核对助手消息载荷类型与会话用途及知识范围的对应关系，防止跨用途错写。
	if assistant != nil && ((record.Purpose == "knowledge") != assistant.Knowledge) {
		return result, errConversationConflict
	}
	if assistant != nil && assistant.Knowledge && record.KnowledgeScope.restricted() != (len(assistant.KnowledgeDependencies) > 0) {
		return result, errConversationInvalid
	}
	// 若当前处于群知识文档运行态，确保写入目标仍是同一个群的知识会话并持有群行锁。
	if run := currentKnowledgeDocumentRun(ctx); run != nil {
		if assistant == nil || !assistant.Knowledge || record.KnowledgeScope != knowledgeGroup || record.GroupID == nil || run.group != *record.GroupID {
			return result, errConversationForbidden
		}
		if e := lockKnowledgeGroup(ctx, tx, user, record.GroupID); e != nil {
			return result, e
		}
	}
	var groupDraft *groupDraftRecord
	var review *moderationAdviceRecord
	if assistant != nil {
		groupDraft = assistant.GroupDraft
		review = assistant.ModerationAdvice
		if (record.Purpose == "group") != (groupDraft != nil) {
			return result, errConversationConflict
		}
		if (record.Purpose == "moderation") != (review != nil) {
			return result, errConversationConflict
		}
	}
	if groupDraft != nil {
		if record.GroupID == nil {
			return result, errConversationConflict
		}
		// 锁定群记录并复核群运营草稿所依据的证据与情绪摘要未发生变更。
		var locked int64
		if e = tx.QueryRowContext(ctx, "SELECT group_id FROM n_groups WHERE group_id=:group_id FOR UPDATE", sql.Named("group_id", *record.GroupID)).Scan(&locked); e != nil {
			return result, errSessionStore
		}
		if _, e = recheckGroupDraft(ctx, tx, user, *record.GroupID, groupDraft); e != nil {
			return result, e
		}
	}
	// 涉及技能策略管控的助手输出需锁定技能注册表，校验代次未漂移且对应技能仍被当前作用域允许。
	if assistant != nil && (assistant.Knowledge || record.Purpose == "writing" || groupDraft != nil || review != nil) {
		if assistant.SkillGeneration < 1 || assistant.SkillGeneration > 999999999999999 {
			return result, errConversationInvalid
		}
		config, e := lockSkillRegistry(ctx, tx, user)
		if e != nil {
			return result, e
		}
		if config.Generation != assistant.SkillGeneration {
			return result, errConversationConflict
		}
		scope := skillScope{ActorID: user, Purpose: record.Purpose, GroupID: record.GroupID, KnowledgeScope: record.KnowledgeScope}
		id := "writing-draft"
		if assistant.Knowledge {
			id = "knowledge-answer"
		}
		if groupDraft != nil {
			id = "group-brief"
		}
		if review != nil {
			id = "moderation-advice"
		}
		if _, e = config.Registry.selectSkill(ctx, scope, &id, func(ctx context.Context, scope skillScope) error {
			return authorizeConversation(ctx, tx, scope.ActorID, scope.access(), policy)
		}); e != nil {
			return result, e
		}
	}
	// 审核建议落库前锁定并校验目标对象与条款权威版本仍与推理时一致。
	if review != nil {
		if _, e = currentModerationAdvice(ctx, tx, user, review, true); e != nil {
			return result, e
		}
	}
	// 知识消息源一致性复核闭包：在写库前后各执行一次，防止引用源在写事务期间失效。
	recheck := func() error {
		_, e := restoreConversationKnowledgeMessage(ctx, tx, user, record.access(), content, true)
		if e != nil {
			if record.KnowledgeScope.restricted() {
				return e
			}
			return errSessionStore
		}
		return nil
	}
	if assistant != nil && assistant.Knowledge {
		if e = recheck(); e != nil {
			return result, e
		}
	}
	var sequence int64
	if tx.QueryRowContext(ctx, `SELECT NVL(MAX(sequence_no),0)+1 AS next_sequence FROM n_ai_messages WHERE conversation_id=:conversation_id`, sql.Named("conversation_id", id)).Scan(&sequence) != nil || sequence <= 0 || sequence > 9999999999 {
		return result, errSessionStore
	}
	role := "user"
	var modelID, modelVersion, revision interface{}
	if assistant != nil {
		// 乐观锁检查：若推理期间会话插入了新消息导致序列号错位，则拒绝写入并要求重试。
		if sequence != assistant.ExpectedSequence+1 {
			return result, errConversationConflict
		}
		role, modelID, revision = "assistant", assistant.ModelID, assistant.ConfigRevision
		if assistant.ModelVersion != "" {
			modelVersion = assistant.ModelVersion
		}
	}
	if assistant != nil && assistant.ContextSnapshot != nil {
		if e = checkKnowledgeContextSnapshot(ctx, tx, user, id, record.access(), assistant.ContextSnapshot); e != nil {
			return result, e
		}
	}
	messageID, e := randomUUID()
	if e != nil {
		return result, errSessionStore
	}
	inserted, e := tx.ExecContext(ctx, `INSERT INTO n_ai_messages (message_id,conversation_id,sequence_no,role,content,model_id,model_version,config_revision) VALUES (:message_id,:conversation_id,:sequence_no,:role,:content,:model_id,:model_version,:config_revision)`,
		sql.Named("message_id", messageID), sql.Named("conversation_id", id), sql.Named("sequence_no", sequence), sql.Named("role", role), sql.Named("content", content), sql.Named("model_id", modelID), sql.Named("model_version", modelVersion), sql.Named("config_revision", revision))
	if e != nil {
		return result, errSessionStore
	}
	if count, e := inserted.RowsAffected(); e != nil || count != 1 {
		return result, errSessionStore
	}
	updated, e := tx.ExecContext(ctx, `UPDATE n_ai_conversations SET updated_at=CURRENT_TIMESTAMP WHERE conversation_id=:conversation_id AND owner_user_id=:owner_user_id`, sql.Named("conversation_id", id), sql.Named("owner_user_id", user))
	if e != nil {
		return result, errSessionStore
	}
	if count, e := updated.RowsAffected(); e != nil || count != 1 {
		return result, errSessionStore
	}
	// 提交前再次复核权限、知识源、上下文快照、群草稿、审核建议及请求取消态，闭环防御提交前竞态。
	if e = authorizeConversation(ctx, tx, user, record.access(), policy); e != nil {
		return result, e
	}
	if assistant != nil && assistant.Knowledge {
		if e = recheck(); e != nil {
			return result, e
		}
	}
	if assistant != nil && assistant.ContextSnapshot != nil {
		if e = checkKnowledgeContextSnapshot(ctx, tx, user, id, record.access(), assistant.ContextSnapshot); e != nil {
			return result, e
		}
	}
	if groupDraft != nil {
		if _, e = recheckGroupDraft(ctx, tx, user, *record.GroupID, groupDraft); e != nil {
			return result, e
		}
	}
	if review != nil {
		if _, e = currentModerationAdvice(ctx, tx, user, review, false); e != nil {
			return result, e
		}
	}
	if assistant != nil {
		if e = ctx.Err(); e != nil {
			return result, e
		}
	}
	if run := currentKnowledgeDocumentRun(ctx); run != nil {
		if e := run.verify(ctx, tx); e != nil {
			return result, e
		}
	}
	commitStarted = true
	if tx.Commit() != nil {
		return result, errSessionStore
	}
	return conversationMessage{ID: messageID, ConversationID: id, SequenceNo: sequence, Role: role}, nil
}

// Never return fetched message content until ownership and current role have been rechecked.
// listAIHistoryOperation 按正向（after）、反向翻页（before）或最新上下文（newest）拉取历史消息，
// 根据会话用途复核底层资料/草稿/审核条款有效性，并在提交前及群文档交付点再次校验权限与一致性。
func (s OracleSessions) listAIHistoryOperation(ctx context.Context, user int64, id string, after, before, limit int64, policy moderationPolicy, verify func(context.Context, *sql.Conn) error, newest bool) (result []conversationHistoryMessage, err error) {
	if user <= 0 || user > 9007199254740991 || after < 0 || after > 9999999999 ||
		before < 0 || before > 10000000000 || (before > 0 && (after > 0 || newest)) || limit < 1 || limit > 50 {
		return nil, errConversationInvalid
	}
	if !conversationUUID.MatchString(id) {
		return nil, errConversationNotFound
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return nil, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			result = nil
			err = errSessionStore
		}
	}()
	if verify(ctx, conn) != nil {
		return nil, errConversationSchema
	}
	// 启用群知识文档历史模式时开启只读事务，以便在同一一致读快照下完成列表水化。
	session, _ := ctx.Value(knowledgeDocumentSessionKey{}).(knowledgeDocumentSession)
	compatible := knowledgeDocumentHistoryEnabled(ctx)
	var options *sql.TxOptions
	if compatible {
		options = &sql.TxOptions{ReadOnly: true}
	}
	tx, e := conn.BeginTx(ctx, options)
	if e != nil {
		return nil, errSessionStore
	}
	commitStarted := false
	defer func() {
		if !commitStarted && tx.Rollback() != nil {
			result = nil
			err = errSessionStore
		}
	}()
	record, e := readConversationRow(ctx, tx, user, id, policy, false)
	if e != nil {
		return nil, e
	}
	documentHistory := compatible && record.KnowledgeScope == knowledgeGroup
	if documentHistory {
		if e = requireKnowledgeDocSession(ctx, tx, session.claims); e != nil {
			return nil, e
		}
	}
	// 根据分页方向构造排序与游标谓词；before_sequence 先倒序截断再外层升序重排，保持时间正序输出。
	order := "ASC"
	predicate, cursor := ">:after_sequence", sql.Named("after_sequence", after)
	if before > 0 {
		predicate, cursor = "<:before_sequence", sql.Named("before_sequence", before)
	}
	if newest || before > 0 {
		order = "DESC"
	}
	query := `SELECT m.message_id,m.conversation_id,m.sequence_no,m.role,m.content,m.model_id,m.model_version,m.config_revision,m.created_at FROM n_ai_messages m JOIN n_ai_conversations c ON c.conversation_id=m.conversation_id WHERE m.conversation_id=:conversation_id AND c.owner_user_id=:owner_user_id AND m.sequence_no` + predicate + ` ORDER BY m.sequence_no ` + order + ` FETCH FIRST :row_limit ROWS ONLY`
	if before > 0 {
		query = "SELECT * FROM (" + query + ") ORDER BY sequence_no ASC"
	}
	rows, e := tx.QueryContext(ctx, query,
		sql.Named("conversation_id", id), sql.Named("owner_user_id", user), cursor, sql.Named("row_limit", limit))
	if e != nil {
		return nil, errSessionStore
	}
	items := make([]conversationHistoryMessage, 0)
	for rows.Next() {
		var item conversationHistoryMessage
		var modelID, modelVersion sql.NullString
		var revision sql.NullInt64
		var created sql.NullTime
		if e = rows.Scan(&item.ID, &item.ConversationID, &item.SequenceNo, &item.Role, &item.Content, &modelID, &modelVersion, &revision, &created); e != nil {
			rows.Close()
			return nil, errSessionStore
		}
		item.ModelID = nullableString(modelID)
		item.ModelVersion = nullableString(modelVersion)
		if revision.Valid {
			value := revision.Int64
			item.ConfigRevision = &value
		}
		if value := profileDate(created); value != nil {
			item.CreatedAt = *value
		}
		items = append(items, item)
	}
	if rows.Err() != nil {
		rows.Close()
		return nil, errSessionStore
	}
	if rows.Close() != nil {
		return nil, errSessionStore
	}
	// 按会话用途还原并校验助手消息：源已变更或失权时做截断（上下文模式）或降级占位文案（展示模式）。
	if record.Purpose == "knowledge" {
		for i := range items {
			if items[i].Role == "tool" {
				return nil, errSessionStore
			}
			if items[i].Role != "assistant" {
				continue
			}
			message, e := restoreConversationKnowledgeMessage(ctx, tx, user, record.access(), items[i].Content, false)
			if errors.Is(e, errKnowledgeHistory) || errors.Is(e, errKnowledgeSourceChanged) {
				// Recent context is read newest first, so keep the contiguous newer suffix.
				if newest {
					items = items[:i]
					break
				}
				items[i].Content = "公开资料已变更，历史回答不可用。"
				if record.KnowledgeScope.restricted() {
					items[i].Content = "资料已变更，历史回答不可用。"
				}
				continue
			}
			if errors.Is(e, errConversationForbidden) || errors.Is(e, errKnowledgeProvider) ||
				errors.Is(e, errTranslationSession) || errors.Is(e, errTranslationUnavailable) {
				return nil, e
			}
			if e != nil || message.Answer == nil {
				return nil, errSessionStore
			}
			items[i].Content = *message.Answer
			items[i].Citations = message.Citations
			items[i].KnowledgeDependencies = message.Dependencies
		}
	}
	if record.Purpose == "group" && record.GroupID != nil {
		for i := range items {
			if items[i].Role != "assistant" {
				continue
			}
			// 默认预置降级提示与空来源数组，仅当草稿摘要与群内当前证据校验通过后才还原正文与引用。
			draft := decodeGroupDraft(items[i].Content)
			sources := []groupDraftSource{}
			items[i].Content = "资料已变更，历史草稿不可用。"
			items[i].GroupSources = &sources
			if draft == nil {
				continue
			}
			current, err := recheckGroupDraft(ctx, tx, user, *record.GroupID, draft)
			if errors.Is(err, errConversationForbidden) || errors.Is(err, errConversationConflict) {
				continue
			}
			if err != nil {
				return nil, err
			}
			items[i].Content = draft.Draft
			items[i].GroupTools = draft.ToolsUsed
			for _, example := range current.Examples {
				sources = append(sources, groupDraftSource{Kind: example.Kind, SourceID: example.SourceID, PostID: example.PostID})
			}
		}
	}
	if record.Purpose == "moderation" {
		feedbackChecked, hasFeedback := false, false
		for i := range items {
			if items[i].Role != "assistant" {
				continue
			}
			record := decodeModerationAdvice(items[i].Content)
			items[i].Content = "公开资料已变更，历史审核建议不可用。"
			items[i].ModerationAdvice = json.RawMessage("null")
			if record == nil {
				continue
			}
			advice, err := currentModerationAdvice(ctx, tx, user, record, false)
			if errors.Is(err, errConversationConflict) || errors.Is(err, errTermsAuthorityUnavailable) {
				continue
			}
			if err != nil {
				return nil, err
			}
			encoded, err := json.Marshal(advice)
			if err != nil {
				return nil, errSessionStore
			}
			items[i].Content = advice.Reason
			items[i].ModerationAdvice = encoded
			// 延迟且仅探测一次审核反馈表是否存在，兼容未迁移反馈表的环境。
			if !feedbackChecked {
				hasFeedback, err = feedbackTablePresent(ctx, tx)
				if err != nil {
					return nil, err
				}
				feedbackChecked = true
			}
			if hasFeedback {
				items[i].ModerationFeedback, err = readModerationRating(ctx, tx, items[i].ID)
				if err != nil {
					return nil, err
				}
			}
		}
	}
	// newest 模式按 sequence_no 倒序查询，返回前反转为升序以匹配多轮对话时间线。
	if newest {
		for left, right := 0, len(items)-1; left < right; left, right = left+1, right-1 {
			items[left], items[right] = items[right], items[left]
		}
	}
	// 提交前再次确认会话所有权与实时权限未被并发撤销。
	if _, e = readConversationRow(ctx, tx, user, id, policy, false); e != nil {
		return nil, e
	}
	commitStarted = true
	if tx.Commit() != nil {
		return nil, errSessionStore
	}
	if documentHistory {
		if e = confirmGroupKnowledgeHistory(ctx, conn, user, id, policy, session, record.GroupID, items); e != nil {
			return nil, e
		}
	}
	return items, nil
}

// Verify the delivery point in one fresh snapshot after the original page has been hydrated.
// confirmGroupKnowledgeHistory 在主查询事务提交后开启新的只读快照，二次核验群归属、文档会话
// 及含群文档引用的依赖源版本未变化，防止交付前出现文档删改或失权窗口。
func confirmGroupKnowledgeHistory(ctx context.Context, conn *sql.Conn, user int64, id string, policy moderationPolicy, session knowledgeDocumentSession, group *int64, items []conversationHistoryMessage) error {
	tx, err := conn.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return errKnowledgeProvider
	}
	defer tx.Rollback()
	current, err := readConversationRow(ctx, tx, user, id, policy, false)
	if err != nil {
		return err
	}
	if current.KnowledgeScope != knowledgeGroup || current.GroupID == nil || group == nil || *current.GroupID != *group {
		return errConversationForbidden
	}
	if err := requireKnowledgeDocSession(ctx, tx, session.claims); err != nil {
		return err
	}
	for _, item := range items {
		refs := item.KnowledgeDependencies
		if !slices.ContainsFunc(refs, func(ref knowledgeCandidate) bool { return ref.Kind == knowledgeDocKind }) {
			continue
		}
		rows, err := hydrateConversationKnowledge(ctx, tx, user, current.access(), refs, false)
		if err != nil {
			return err
		}
		if len(rows) != len(refs) || checkKnowledgeRows(refs, rows) != nil {
			return errKnowledgeSourceChanged
		}
	}
	if tx.Commit() != nil {
		return errKnowledgeProvider
	}
	return nil
}
