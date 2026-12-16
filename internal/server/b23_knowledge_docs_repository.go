// b23_knowledge_docs_repository.go 实现 B2.3 群组知识文档的 Oracle 持久化仓储层：
// 在单一数据库事务内串联群主权限校验（写操作加行锁）、B2.3 Schema 就绪检查、活跃会话重校验，
// 以及文档的游标分页列表、CLOB 长度预检读取、序列新建与基于 revision 的乐观锁更新/删除。
package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// errKnowledgeDocForbidden 表示调用方不是当前活跃群主；errKnowledgeDocConflict 表示乐观锁版本号不匹配或溢出。
var errKnowledgeDocForbidden = errors.New("group owner required")
var errKnowledgeDocConflict = errors.New("knowledge document revision conflict")

// knowledgeDocProjection 与 knowledgeDocScope 复用知识文档元数据的标准列投影与单文档过滤子句。
const knowledgeDocProjection = `doc_id,group_id,title,revision,
TO_CHAR(created_at,'` + chatThreadOracleTimestamp + `'),
TO_CHAR(updated_at,'` + chatThreadOracleTimestamp + `')`
const knowledgeDocScope = " FROM n_group_knowledge_docs WHERE group_id=:group_id AND doc_id=:doc_id"

// knowledgeDocMetadata 表示知识文档不含正文 CLOB 的轻量元数据，用于列表接口及详情基类。
type knowledgeDocMetadata struct {
	DocID     int64  `json:"doc_id"`
	GroupID   int64  `json:"group_id"`
	Title     string `json:"title"`
	Revision  int64  `json:"revision"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

// knowledgeDocDetail 在元数据基础上补充正文内容，用于单文档读取及创建/修改后的回读返回。
type knowledgeDocDetail struct {
	knowledgeDocMetadata
	Content string `json:"content"`
}

// knowledgeDocListMeta 描述按 doc_id 倒序分页的游标续读元信息。
type knowledgeDocListMeta struct {
	HasNext    bool   `json:"has_next"`
	NextBefore *int64 `json:"next_before_id"`
}

// knowledgeDocQuery 封装经 HTTP 层校验后的知识文档操作请求参数。
type knowledgeDocQuery struct {
	group, doc, before, revision int64
	limit                        int
	title, content               *string
	method                       string
}

// knowledgeDocResult 承载仓储层统一返回的数据主体及可选分页元信息。
type knowledgeDocResult struct {
	data any
	meta *knowledgeDocListMeta
}

// knowledgeDocsStore 定义群组知识文档所需的仓储能力接口（同时复用翻译会话校验能力）。
type knowledgeDocsStore interface {
	translationSessionStore
	manageKnowledgeDocs(context.Context, auth.Claims, knowledgeDocQuery) (knowledgeDocResult, error)
}

// manageKnowledgeDocs 在单个 Oracle 事务内完成鉴权、Schema 合规检查、会话复验与 CRUD 分派。
// 读操作开启只读事务；写操作开启读写事务并在群主鉴权阶段对群组与成员行加 FOR UPDATE 锁，防止并发转让群主越权写入。
func (s OracleSessions) manageKnowledgeDocs(ctx context.Context, claims auth.Claims, query knowledgeDocQuery) (knowledgeDocResult, error) {
	var result knowledgeDocResult
	readOnly := query.method == "GET"
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: readOnly})
	if err != nil {
		return result, err
	}
	defer tx.Rollback()

	// 依次校验：当前群主权限 -> B2.3 迁移账本与物理表结构就绪 -> 事务快照内会话仍有效。
	if err := requireKnowledgeDocOwner(ctx, tx, claims, query.group, !readOnly); err != nil {
		return result, err
	}
	if err := readyKnowledgeDocsSchema(ctx, tx); err != nil {
		return result, err
	}
	if err := requireKnowledgeDocSession(ctx, tx, claims); err != nil {
		return result, err
	}
	switch query.method {
	case "GET":
		if query.doc == 0 {
			result, err = listKnowledgeDocs(ctx, tx, query)
		} else {
			result.data, err = readKnowledgeDoc(ctx, tx, query.group, query.doc)
		}
	case "POST":
		result.data, err = createKnowledgeDoc(ctx, tx, query)
	case "PATCH", "DELETE":
		result.data, err = changeKnowledgeDoc(ctx, tx, query)
	default:
		err = errSessionStore
	}
	if err != nil {
		return knowledgeDocResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return knowledgeDocResult{}, err
	}
	return result, nil
}

// requireKnowledgeDocOwner 校验群组处于活跃未删除状态且调用方为当前活跃群主。
// 隐私不变量：私密群对非活跃成员返回 errGroupDetailMissing（404）以隐藏群组存在性；
// lock=true 时保留 FOR UPDATE 行锁，串行化群主变更与知识文档写操作。
func requireKnowledgeDocOwner(ctx context.Context, tx *sql.Tx, claims auth.Claims, group int64, lock bool) error {
	gb, actor := sql.Named("group_id", group), sql.Named("user_id", claims.UserID)
	groupSQL, memberSQL := membershipGroupSQL, membershipReadSQL
	if !lock {
		groupSQL, memberSQL = strings.TrimSuffix(groupSQL, " FOR UPDATE"), strings.TrimSuffix(memberSQL, " FOR UPDATE")
	}
	var owner, needsApproval, active, deleted int64
	var privacy string
	err := tx.QueryRowContext(ctx, groupSQL, gb).Scan(&owner, &privacy, &needsApproval, &active, &deleted)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (active != 1 || deleted != 0) {
		return errGroupDetailMissing
	}
	if err != nil {
		return err
	}
	var role, status string
	err = tx.QueryRowContext(ctx, memberSQL, gb, actor).Scan(&role, &status)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	// 非公开群对非活跃成员隐藏存在性，避免通过 403/404 差异探测私密群 ID。
	if privacy != "public" && status != "active" {
		return errGroupDetailMissing
	}
	if owner != claims.UserID || role != "owner" || status != "active" {
		return errKnowledgeDocForbidden
	}
	return nil
}

// requireKnowledgeDocSession 在当前事务中重检 n_auth_sessions，确保 Access Token 尚未被注销或轮换失效。
func requireKnowledgeDocSession(ctx context.Context, tx *sql.Tx, claims auth.Claims) error {
	var current int
	err := tx.QueryRowContext(ctx, "SELECT 1 FROM n_auth_sessions WHERE "+currentAccessSessionSQL, sql.Named("user_id", claims.UserID),
		sql.Named("session_id", claims.SessionID), sql.Named("access_jti", claims.JTI)).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		return errTranslationSession
	}
	if err != nil || current != 1 {
		return errSessionStore
	}
	return nil
}

// scanKnowledgeDocMetadata 扫描单行元数据（并支持附加额外目标列如 CLOB 长度），
// 同时对归属群 ID、ID/版本号范围、标题文本及时间戳格式做防脏数据校验。
func scanKnowledgeDocMetadata(row interface{ Scan(...any) error }, group int64, extra ...any) (knowledgeDocMetadata, error) {
	var doc knowledgeDocMetadata
	if err := row.Scan(append([]any{&doc.DocID, &doc.GroupID, &doc.Title, &doc.Revision, &doc.CreatedAt, &doc.UpdatedAt}, extra...)...); err != nil {
		return doc, err
	}
	if doc.GroupID != group || doc.DocID < 1 || doc.DocID > summaryMaxID || doc.Revision < 1 || doc.Revision > summaryMaxID ||
		!validKnowledgeDocText(doc.Title, 256) || !validChatReadCursorTime(doc.CreatedAt) || !validChatReadCursorTime(doc.UpdatedAt) {
		return doc, errSessionStore
	}
	return doc, nil
}

// listKnowledgeDocs 按 doc_id 倒序游标分页查询群组知识文档元数据。
// 通过多取 1 条（limit+1）免 COUNT 精确判断是否存在下一页，并设置 next_before_id 游标。
func listKnowledgeDocs(ctx context.Context, tx *sql.Tx, query knowledgeDocQuery) (knowledgeDocResult, error) {
	stmt := "SELECT " + knowledgeDocProjection + " FROM n_group_knowledge_docs WHERE group_id=:group_id"
	binds := []any{sql.Named("group_id", query.group), sql.Named("sample_count", query.limit+1)}
	if query.before != 0 {
		stmt += " AND doc_id<:before_id"
		binds = append(binds, sql.Named("before_id", query.before))
	}
	rows, err := tx.QueryContext(ctx, stmt+" ORDER BY doc_id DESC FETCH FIRST :sample_count ROWS ONLY", binds...)
	if err != nil {
		return knowledgeDocResult{}, err
	}
	defer rows.Close()
	docs := make([]knowledgeDocMetadata, 0, query.limit+1)
	for rows.Next() {
		doc, err := scanKnowledgeDocMetadata(rows, query.group)
		if err != nil {
			return knowledgeDocResult{}, err
		}
		docs = append(docs, doc)
	}
	if err := rows.Err(); err != nil {
		return knowledgeDocResult{}, err
	}
	// 实际返回条数超过 limit 时截断多余 1 条，并以本页最后一条的 doc_id 作为下页游标。
	meta := &knowledgeDocListMeta{HasNext: len(docs) > query.limit}
	if meta.HasNext {
		docs = docs[:query.limit]
		next := docs[len(docs)-1].DocID
		meta.NextBefore = &next
	}
	return knowledgeDocResult{data: docs, meta: meta}, nil
}

// readKnowledgeDoc 两段式读取单篇知识文档：
// 先查元数据与 DBMS_LOB.GETLENGTH(content) 核验正文长度在 1..65536 范围内，再拉取 CLOB 正文防止异常超大值耗尽内存。
func readKnowledgeDoc(ctx context.Context, tx *sql.Tx, group, id int64) (knowledgeDocDetail, error) {
	var detail knowledgeDocDetail
	var length int
	binds := []any{sql.Named("group_id", group), sql.Named("doc_id", id)}
	metadata, err := scanKnowledgeDocMetadata(tx.QueryRowContext(ctx, "SELECT "+knowledgeDocProjection+
		",DBMS_LOB.GETLENGTH(content)"+knowledgeDocScope, binds...), group, &length)
	if errors.Is(err, sql.ErrNoRows) {
		return detail, errGroupDetailMissing
	}
	if err != nil || metadata.DocID != id || length < 1 || length > 65536 {
		return detail, errSessionStore
	}
	detail.knowledgeDocMetadata = metadata
	err = tx.QueryRowContext(ctx, "SELECT content"+knowledgeDocScope, binds...).Scan(&detail.Content)
	if err != nil || !validKnowledgeDocText(detail.Content, 65536) {
		return knowledgeDocDetail{}, errSessionStore
	}
	return detail, nil
}

// createKnowledgeDoc 从 Oracle 序列分配新 doc_id 并统一取数据库 UTC 时间戳写入初始版本（revision=1），
// 写入成功后立即在同一事务中回读完整文档以校验落库一致性。
func createKnowledgeDoc(ctx context.Context, tx *sql.Tx, query knowledgeDocQuery) (knowledgeDocDetail, error) {
	var doc int64
	var nowUTC string
	const sample = `SELECT seq_group_knowledge_docs.NEXTVAL,TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP),'` + chatThreadOracleTimestamp + `') FROM dual`
	if err := tx.QueryRowContext(ctx, sample).Scan(&doc, &nowUTC); err != nil || doc < 1 || doc > summaryMaxID || !validChatReadCursorTime(nowUTC) {
		return knowledgeDocDetail{}, errSessionStore
	}
	stmt := `INSERT INTO n_group_knowledge_docs (doc_id,group_id,title,content,revision,created_at,updated_at)
VALUES (:doc_id,:group_id,:title,:content,1,TO_TIMESTAMP(:now_at,'` + chatThreadOracleTimestamp + `'),TO_TIMESTAMP(:now_at,'` + chatThreadOracleTimestamp + `'))`
	if err := writeOneChatRow(ctx, tx, stmt, sql.Named("doc_id", doc), sql.Named("group_id", query.group),
		sql.Named("title", *query.title), sql.Named("content", *query.content), sql.Named("now_at", nowUTC)); err != nil {
		return knowledgeDocDetail{}, err
	}
	return readKnowledgeDoc(ctx, tx, query.group, doc)
}

// changeKnowledgeDoc 执行单篇知识文档的乐观锁 PATCH 或 DELETE：
// 先用 FOR UPDATE 锁定目标行并比对 revision（PATCH 额外防 revision 达到 summaryMaxID 溢出），
// 再以带 expected_revision 条件的单行 DML 落库，PATCH 成功后回读最新文档。
func changeKnowledgeDoc(ctx context.Context, tx *sql.Tx, query knowledgeDocQuery) (any, error) {
	binds := []any{sql.Named("group_id", query.group), sql.Named("doc_id", query.doc)}
	var current int64
	err := tx.QueryRowContext(ctx, "SELECT revision"+knowledgeDocScope+" FOR UPDATE", binds...).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errGroupDetailMissing
	}
	if err != nil || current < 1 || current > summaryMaxID {
		return nil, errSessionStore
	}
	// 版本号不匹配或 PATCH 时已达最大版本号边界均按 409 冲突拒绝。
	if current != query.revision || query.method == "PATCH" && current == summaryMaxID {
		return nil, errKnowledgeDocConflict
	}
	binds = append(binds, sql.Named("expected_revision", current))
	where := " WHERE group_id=:group_id AND doc_id=:doc_id AND revision=:expected_revision"
	if query.method == "DELETE" {
		if err := writeOneChatRow(ctx, tx, "DELETE FROM n_group_knowledge_docs"+where, binds...); err != nil {
			return nil, err
		}
		return struct {
			DocID int64 `json:"doc_id"`
		}{query.doc}, nil
	}
	// 仅拼接本次实际提交的可变字段，同时递增 revision 并刷新 UTC 更新时间。
	fields := []string{"revision=revision+1", "updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)"}
	if query.title != nil {
		fields = append(fields, "title=:title")
		binds = append(binds, sql.Named("title", *query.title))
	}
	if query.content != nil {
		fields = append(fields, "content=:content")
		binds = append(binds, sql.Named("content", *query.content))
	}
	if err := writeOneChatRow(ctx, tx, "UPDATE n_group_knowledge_docs SET "+strings.Join(fields, ",")+where, binds...); err != nil {
		return nil, err
	}
	return readKnowledgeDoc(ctx, tx, query.group, query.doc)
}

// validKnowledgeDocText 校验文档标题或正文不超过字节上限、为合法 UTF-8 且去除 JS 空白字符后非空。
func validKnowledgeDocText(text string, maxBytes int) bool {
	return len(text) <= maxBytes && utf8.ValidString(text) && strings.TrimFunc(text, jsTrimSpace) != ""
}
