// 本文件实现知识问答的作用域隔离机制（public / personal / group）及受限范围的检索与水合存储。
// 核心职责：校验群成员资格与事务行锁、隔离个人帖子与指定群组内的帖子/评论/文档检索、
// 协同群文档审批运行态执行索引+词法混合召回，并在历史还原时强制受限范围携带完整依赖列表（v2 信封）。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// knowledgeScope 标识知识问答会话允许检索与引用的数据隔离域。
type knowledgeScope string

const (
	// knowledgePublic 表示社区公共知识范围（公开帖、评论、条款及可见群内容）。
	knowledgePublic     knowledgeScope = "public"
	// knowledgePersonal 表示仅限查看者自身帖子内容的个人知识范围。
	knowledgePersonal   knowledgeScope = "personal"
	// knowledgeGroup 表示限定于单个群组内帖评与已审批群文档的受限范围。
	knowledgeGroup      knowledgeScope = "group"
	// maxKnowledgeGroupID 限制群组 ID 不超过 JS 安全整数上限。
	maxKnowledgeGroupID int64          = 9007199254740991
)

// valid 判断作用域枚举值是否受支持。
func (scope knowledgeScope) valid() bool {
	return scope == knowledgePublic || scope == knowledgePersonal || scope == knowledgeGroup
}

// restricted 判断作用域是否属于受限隔离域（个人或群组）；受限域必须走隔离存储并追踪全量推理依赖。
func (scope knowledgeScope) restricted() bool {
	return scope == knowledgePersonal || scope == knowledgeGroup
}

// knowledgeScopeContract 映射嵌入契约 contracts.AIKnowledgeScope 中的群索引路径与受限 SQL 语句集。
type knowledgeScopeContract struct {
	GroupIndexPath string            `json:"group_index_path"`
	SQL            map[string]string `json:"sql"`
}

// scopedKnowledgeContract 单次解析并缓存作用域契约配置。
var scopedKnowledgeContract = sync.OnceValue(func() knowledgeScopeContract {
	var contract knowledgeScopeContract
	if json.Unmarshal(contracts.AIKnowledgeScope, &contract) != nil {
		return knowledgeScopeContract{}
	}
	return contract
})

// requireKnowledgeGroupMember 校验查看者是否为指定群组的有效成员。
func requireKnowledgeGroupMember(ctx context.Context, db publicProfileQueryer, viewer int64, groupID *int64) error {
	return checkKnowledgeGroupMembership(ctx, db, scopedKnowledgeContract().SQL["membership"], viewer, groupID)
}

// checkKnowledgeGroupMembership 执行成员资格校验 SQL；无命中记录返回 errConversationForbidden，其余异常返回 errSessionStore。
func checkKnowledgeGroupMembership(ctx context.Context, db publicProfileQueryer, query string, viewer int64, groupID *int64) error {
	if query == "" || groupID == nil || *groupID <= 0 || *groupID > maxKnowledgeGroupID {
		return errSessionStore
	}
	var member int64
	err := db.QueryRowContext(ctx, query, sql.Named("viewer_id", viewer), sql.Named("group_id", *groupID)).Scan(&member)
	if errors.Is(err, sql.ErrNoRows) {
		return errConversationForbidden
	}
	if err != nil || member <= 0 {
		return errSessionStore
	}
	return nil
}

// lockKnowledgeGroup 在写事务中按序校验成员资格、锁定群主记录并加锁复核成员行，防止提交窗口内被踢出群组。
func lockKnowledgeGroup(ctx context.Context, tx *sql.Tx, viewer int64, groupID *int64) error {
	if err := requireKnowledgeGroupMember(ctx, tx, viewer, groupID); err != nil {
		return err
	}
	query := scopedKnowledgeContract().SQL["lock_group"]
	if query == "" {
		return errSessionStore
	}
	var locked int64
	err := tx.QueryRowContext(ctx, query, sql.Named("group_id", *groupID)).Scan(&locked)
	if errors.Is(err, sql.ErrNoRows) {
		return errConversationForbidden
	}
	if err != nil || locked != *groupID {
		return errSessionStore
	}
	return checkKnowledgeGroupMembership(ctx, tx, scopedKnowledgeContract().SQL["lock_membership"], viewer, groupID)
}

// scopedKnowledgeStore 由支持受限作用域隔离的存储实现，用于为单次会话创建作用域绑定的知识存储视图。
type scopedKnowledgeStore interface {
	knowledgeStoreForConversation(conversationInput) knowledgeServiceStore
}

// restrictedKnowledgeStore 将数据库连接与会话的受限范围访问配置绑定，确保所有发现与水合查询无法跨范围越界。
type restrictedKnowledgeStore struct {
	db     *sql.DB
	access conversationInput
}

// knowledgeStoreForConversation 为指定会话访问配置构造受限知识存储实例。
func (s OracleSessions) knowledgeStoreForConversation(access conversationInput) knowledgeServiceStore {
	return restrictedKnowledgeStore{db: s.DB, access: access}
}

// discoverKnowledgeSources 按当前运行态与作用域路由发现逻辑：
// 群文档运行态走混合审批发现；普通群范围在配置索引地址时优先查群索引（瞬时故障降级词法）；其余直走作用域词法发现。
func (s restrictedKnowledgeStore) discoverKnowledgeSources(ctx context.Context, viewer int64, query string, limit int) ([]knowledgeSource, error) {
	if run := currentKnowledgeDocumentRun(ctx); run != nil {
		return s.discoverApprovedGroupKnowledge(ctx, viewer, query, limit, run)
	}
	if address := os.Getenv("AI_KNOWLEDGE_INDEX_URL"); s.access.KnowledgeScope == knowledgeGroup && address != "" {
		if err := requireKnowledgeGroupMember(ctx, s.db, viewer, s.access.GroupID); err != nil {
			return nil, err
		}
		rows, err := discoverScopedIndexedKnowledge(ctx, viewer, address, query, limit, s.access.GroupID)
		if !errors.Is(err, errKnowledgeIndexTransient) || ctx.Err() != nil {
			return rows, err
		}
	}
	return s.discoverLexicalKnowledgeSources(ctx, viewer, query, limit)
}

// discoverApprovedGroupKnowledge 执行群知识文档审批模式下的混合检索：
// 先执行本地词法召回；若审批运行态启用了文档向量索引，则在校验成员与运行态后查询外部索引，
// 将有效且分块合法的文档命中置前，再用词法结果去重补齐至 limit。
func (s restrictedKnowledgeStore) discoverApprovedGroupKnowledge(ctx context.Context, viewer int64, query string, limit int, run *knowledgeDocumentRun) ([]knowledgeSource, error) {
	lexical, err := s.discoverLexicalKnowledgeSources(ctx, viewer, query, limit)
	if err != nil || !run.indexed || !run.allows(knowledgeDocKind) {
		return lexical, err
	}
	address := os.Getenv("AI_KNOWLEDGE_INDEX_URL")
	if address == "" {
		return lexical, nil
	}
	// 发送外部索引查询前必须在只读事务内重新证明群成员资格与审批状态仍有效。
	if err := s.verifyGroupIndexLookup(ctx, viewer, run); err != nil {
		return nil, err
	}
	indexed, err := requestIndexedKnowledge(ctx, viewer, address, query, min(10, limit), s.access.GroupID, true)
	if err != nil || len(indexed) == 0 {
		// 即使索引未命中或出错，降级返回词法结果前也需复验权限与审批状态未变更。
		if err := s.verifyGroupIndexLookup(ctx, viewer, run); err != nil {
			return nil, err
		}
		return lexical, nil
	}
	// 对索引返回的全部文档引用立刻执行主库水合与版本比对，拒绝陈旧或篡改命中。
	refs := knowledgeCandidates(indexed)
	current, err := s.hydrateKnowledgeSources(ctx, viewer, refs)
	if err != nil {
		return nil, err
	}
	if checkKnowledgeRows(refs, current) != nil {
		return nil, errKnowledgeSourceChanged
	}
	hydrated := make(map[knowledgeCandidate]knowledgeSource, len(current))
	for _, row := range current {
		hydrated[row.reference()] = row
	}
	// 优先保留分块有效的索引命中，再用未重复的词法结果填充剩余名额。
	result := make([]knowledgeSource, 0, limit)
	seen := make(map[string]bool, limit)
	for _, hit := range indexed {
		row, ok := hydrated[hit.reference()]
		if ok && (hit.Chunk == nil || indexedKnowledgeChunk(row.Content, *hit.Chunk) != nil) {
			result = append(result, hit)
			seen[knowledgeKey(hit.Kind, hit.ID)] = true
		}
	}
	for _, row := range lexical {
		if len(result) == limit {
			break
		}
		if !seen[knowledgeKey(row.Kind, row.ID)] {
			result = append(result, row)
		}
	}
	return result, nil
}

// The service owns its pre-rank predicate and embedding approval. The app
// proves that this viewer may search this exact group before sending a query.
// verifyGroupIndexLookup 在只读事务内原子核对会话群 ID、查看者成员资格与群文档审批运行态，防越权或过期查询。
func (s restrictedKnowledgeStore) verifyGroupIndexLookup(ctx context.Context, viewer int64, run *knowledgeDocumentRun) error {
	if s.access.KnowledgeScope != knowledgeGroup || s.access.GroupID == nil || *s.access.GroupID != run.group {
		return errConversationForbidden
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return errKnowledgeProvider
	}
	defer tx.Rollback()
	if err := requireKnowledgeGroupMember(ctx, tx, viewer, s.access.GroupID); err != nil {
		return err
	}
	if err := run.verify(ctx, tx); err != nil {
		return err
	}
	if tx.Commit() != nil {
		return errKnowledgeProvider
	}
	return nil
}

// discoverLexicalKnowledgeSources 在受限作用域内执行本地词法检索：
// 群范围检索群帖/群评（群文档运行态下在只读事务中校验表结构与审批，并按 run.allows 过滤允许的类型）；
// 个人范围仅检索用户自身帖子。
func (s restrictedKnowledgeStore) discoverLexicalKnowledgeSources(ctx context.Context, viewer int64, query string, limit int) ([]knowledgeSource, error) {
	reader := scopedKnowledgeReader{conn: s.db, access: s.access}
	if s.access.KnowledgeScope == knowledgeGroup {
		if err := requireKnowledgeGroupMember(ctx, s.db, viewer, s.access.GroupID); err != nil {
			return nil, err
		}
		kinds := []string{"group_post", "group_comment"}
		if run := currentKnowledgeDocumentRun(ctx); run != nil {
			if run.group != *s.access.GroupID {
				return nil, errConversationForbidden
			}
			tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
			if err != nil {
				return nil, errKnowledgeProvider
			}
			defer tx.Rollback()
			if err := requireKnowledgeGroupMember(ctx, tx, viewer, s.access.GroupID); err != nil {
				return nil, err
			}
			if run.allows(knowledgeDocKind) && readyKnowledgeDocsSchema(ctx, tx) != nil {
				return nil, errKnowledgeProvider
			}
			if err := run.verify(ctx, tx); err != nil {
				return nil, err
			}
			reader.conn = tx
			// 仅保留本次群文档运行态审批明确允许检索的来源类别。
			kinds = slices.DeleteFunc(append(kinds, knowledgeDocKind), func(kind string) bool { return !run.allows(kind) })
			return discoverKnowledgeByKinds(ctx, reader, viewer, query, limit, kinds)
		}
		return discoverKnowledgeByKinds(ctx, reader, viewer, query, limit, kinds)
	}
	return discoverKnowledgeByKinds(ctx, reader, viewer, query, limit, []string{"post"})
}

// hydrateKnowledgeSources 在受限作用域内水合候选来源；涉及群文档或群文档运行态时使用只读事务确保一致性快照。
func (s restrictedKnowledgeStore) hydrateKnowledgeSources(ctx context.Context, viewer int64, candidates []knowledgeCandidate) ([]knowledgeSource, error) {
	if s.access.KnowledgeScope == knowledgeGroup && (currentKnowledgeDocumentRun(ctx) != nil ||
		slices.ContainsFunc(candidates, func(c knowledgeCandidate) bool { return c.Kind == knowledgeDocKind })) {
		tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, errKnowledgeProvider
		}
		defer tx.Rollback()
		return hydrateConversationKnowledge(ctx, tx, viewer, s.access, candidates, false)
	}
	return hydrateConversationKnowledge(ctx, s.db, viewer, s.access, candidates, false)
}

// scopedKnowledgeReader 实现限定于单个受限会话范围的 knowledgeReader 与 knowledgeDiscoveryReader。
type scopedKnowledgeReader struct {
	conn   knowledgeQueryer
	access conversationInput
}

// sourceQuery 根据当前作用域与来源类型映射契约 SQL 键；不匹配的来源类型返回空串以阻断越界读取。
func (r scopedKnowledgeReader) sourceQuery(kind string, search bool) string {
	key := kind
	switch r.access.KnowledgeScope {
	case knowledgeGroup:
		if !isGroupKnowledgeKind(kind) {
			return ""
		}
	case knowledgePersonal:
		if kind != "post" {
			return ""
		}
		key = "personal_post"
	default:
		return ""
	}
	if search {
		key = "search_" + key
	}
	return scopedKnowledgeContract().SQL[key]
}

// get 在受限作用域内按主键水合单条候选源，并二次校验群 ID 归属防跨群串数据。
func (r scopedKnowledgeReader) get(ctx context.Context, viewer int64, candidate knowledgeCandidate) (knowledgeSource, bool, error) {
	if candidate.Kind == knowledgeDocKind {
		// 群文档仅允许在同群会话且历史文档功能开启时按 (doc_id, revision) 精确查询。
		if r.access.KnowledgeScope != knowledgeGroup || r.access.GroupID == nil || candidate.GroupID != *r.access.GroupID || !knowledgeDocumentHistoryEnabled(ctx) {
			return knowledgeSource{}, false, nil
		}
		rows, err := readKnowledgeDocuments(ctx, r.conn, viewer, candidate.GroupID, " AND d.doc_id=:doc_id AND d.revision=:revision",
			sql.Named("doc_id", candidate.ID), sql.Named("revision", candidate.Revision))
		if len(rows) != 1 || err != nil {
			return knowledgeSource{}, false, err
		}
		return rows[0], true, nil
	}
	query := r.sourceQuery(candidate.Kind, false)
	if query == "" {
		return knowledgeSource{}, false, nil
	}
	row, found, err := queryKnowledgeSource(ctx, r.conn, query, candidate.Kind, r.bindings(query, viewer, sql.Named("source_id", candidate.ID))...)
	if found && r.access.GroupID != nil && row.GroupID != *r.access.GroupID {
		return knowledgeSource{}, false, nil
	}
	return row, found, err
}

// search 在受限作用域内按关键词检索指定类型来源，并对返回行强制核验群组归属。
func (r scopedKnowledgeReader) search(ctx context.Context, viewer int64, kind, term string, limit int) ([]knowledgeSource, error) {
	if kind == knowledgeDocKind {
		if r.access.KnowledgeScope != knowledgeGroup || r.access.GroupID == nil || currentKnowledgeDocumentRun(ctx) == nil {
			return nil, errKnowledgeProvider
		}
		return readKnowledgeDocuments(ctx, r.conn, viewer, *r.access.GroupID,
			" AND (INSTR(d.title,:term)>0 OR DBMS_LOB.INSTR(d.content,:term)>0) ORDER BY d.doc_id DESC FETCH FIRST :row_limit ROWS ONLY",
			sql.Named("term", term), sql.Named("row_limit", limit))
	}
	query := r.sourceQuery(kind, true)
	if query == "" {
		return nil, errSessionStore
	}
	rows, err := queryKnowledgeSearch(ctx, r.conn, query, kind, limit, r.bindings(query, viewer, sql.Named("term", term), sql.Named("row_limit", limit))...)
	if err == nil && r.access.GroupID != nil {
		for _, row := range rows {
			if row.GroupID != *r.access.GroupID {
				return nil, errKnowledgeSourceChanged
			}
		}
	}
	return rows, err
}

// bindings 根据 SQL 模板中出现的命名参数动态拼装 viewer_id、max_id、group_id 及额外绑定参数。
func (r scopedKnowledgeReader) bindings(query string, viewer int64, extra ...any) []any {
	args := []any{sql.Named("viewer_id", viewer)}
	if strings.Contains(query, ":max_id") {
		args = append(args, sql.Named("max_id", knowledgeMaxID))
	}
	if r.access.GroupID != nil {
		args = append(args, sql.Named("group_id", *r.access.GroupID))
	}
	return append(args, extra...)
}

// hydrateConversationKnowledge 根据会话作用域统一执行候选源水合与权限门禁检查：
// 群范围先检成员、运行态事务一致性及文档表结构；受限范围水合缺失时复查成员资格以区分权限撤销；
// 公共范围按 locked 参数选择加锁或普通读取器。
func hydrateConversationKnowledge(ctx context.Context, db interface {
	knowledgeQueryer
	publicProfileQueryer
}, viewer int64, access conversationInput, refs []knowledgeCandidate, locked bool) ([]knowledgeSource, error) {
	if access.KnowledgeScope == knowledgeGroup {
		if err := requireKnowledgeGroupMember(ctx, db, viewer, access.GroupID); err != nil {
			return nil, err
		}
		if run := currentKnowledgeDocumentRun(ctx); run != nil {
			tx, ok := db.(*sql.Tx)
			if !ok || access.GroupID == nil || *access.GroupID != run.group {
				return nil, errKnowledgeProvider
			}
			if err := run.verify(ctx, tx); err != nil {
				return nil, err
			}
			if slices.ContainsFunc(refs, func(c knowledgeCandidate) bool { return !run.allows(c.Kind) }) {
				return nil, errKnowledgeSourceChanged
			}
		}
		if slices.ContainsFunc(refs, func(c knowledgeCandidate) bool { return c.Kind == knowledgeDocKind }) {
			if !knowledgeDocumentHistoryEnabled(ctx) {
				return nil, errKnowledgeSourceChanged
			}
			q, ok := db.(schemaQueryer)
			if !ok || readyKnowledgeDocsSchema(ctx, q) != nil {
				return nil, errKnowledgeProvider
			}
		}
	}
	if access.KnowledgeScope.restricted() {
		rows, err := hydrateKnowledge(ctx, scopedKnowledgeReader{conn: db, access: access}, viewer, refs)
		// 若部分候选未查到，重新检查群成员资格，确保被移出群组优先返回 forbidden 而非泛化的来源变更。
		if err == nil && access.KnowledgeScope == knowledgeGroup && len(rows) != len(refs) {
			err = requireKnowledgeGroupMember(ctx, db, viewer, access.GroupID)
		}
		return rows, err
	}
	if locked {
		return hydrateKnowledge(ctx, lockedKnowledgeReader{db}, viewer, refs)
	}
	return hydrateKnowledge(ctx, oracleKnowledgeReader{db}, viewer, refs)
}

// restoreConversationKnowledgeMessage 在事务内还原知识问答历史消息，并强制不变量：
// 受限范围消息必须使用带 Dependencies 的 v2 信封，公共范围消息则不得携带 Dependencies。
func restoreConversationKnowledgeMessage(ctx context.Context, tx *sql.Tx, viewer int64, access conversationInput, content string, locked bool) (knowledgeRestored, error) {
	message, err := restoreKnowledgeMessage(ctx, content, func(ctx context.Context, refs []knowledgeCandidate) ([]knowledgeSource, error) {
		return hydrateConversationKnowledge(ctx, tx, viewer, access, refs, locked)
	})
	if err == nil && access.KnowledgeScope.restricted() != (len(message.Dependencies) > 0) {
		return knowledgeRestored{}, errKnowledgeHistory
	}
	return message, err
}
