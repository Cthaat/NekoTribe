package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

var errKnowledgeDocForbidden = errors.New("group owner required")
var errKnowledgeDocConflict = errors.New("knowledge document revision conflict")

const knowledgeDocProjection = `doc_id,group_id,title,revision,
TO_CHAR(created_at,'` + chatThreadOracleTimestamp + `'),
TO_CHAR(updated_at,'` + chatThreadOracleTimestamp + `')`
const knowledgeDocScope = " FROM n_group_knowledge_docs WHERE group_id=:group_id AND doc_id=:doc_id"

type knowledgeDocMetadata struct {
	DocID     int64  `json:"doc_id"`
	GroupID   int64  `json:"group_id"`
	Title     string `json:"title"`
	Revision  int64  `json:"revision"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

type knowledgeDocDetail struct {
	knowledgeDocMetadata
	Content string `json:"content"`
}

type knowledgeDocListMeta struct {
	HasNext    bool   `json:"has_next"`
	NextBefore *int64 `json:"next_before_id"`
}

type knowledgeDocQuery struct {
	group, doc, before, revision int64
	limit                        int
	title, content               *string
	method                       string
}

type knowledgeDocResult struct {
	data any
	meta *knowledgeDocListMeta
}

type knowledgeDocsStore interface {
	translationSessionStore
	manageKnowledgeDocs(context.Context, auth.Claims, knowledgeDocQuery) (knowledgeDocResult, error)
}

func (s OracleSessions) manageKnowledgeDocs(ctx context.Context, claims auth.Claims, query knowledgeDocQuery) (knowledgeDocResult, error) {
	var result knowledgeDocResult
	readOnly := query.method == "GET"
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: readOnly})
	if err != nil {
		return result, err
	}
	defer tx.Rollback()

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
	if privacy != "public" && status != "active" {
		return errGroupDetailMissing
	}
	if owner != claims.UserID || role != "owner" || status != "active" {
		return errKnowledgeDocForbidden
	}
	return nil
}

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
	meta := &knowledgeDocListMeta{HasNext: len(docs) > query.limit}
	if meta.HasNext {
		docs = docs[:query.limit]
		next := docs[len(docs)-1].DocID
		meta.NextBefore = &next
	}
	return knowledgeDocResult{data: docs, meta: meta}, nil
}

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
	return readAndEnqueueKnowledgeDoc(ctx, tx, query.group, doc)
}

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
	if current != query.revision || query.method == "PATCH" && current == summaryMaxID {
		return nil, errKnowledgeDocConflict
	}
	binds = append(binds, sql.Named("expected_revision", current))
	where := " WHERE group_id=:group_id AND doc_id=:doc_id AND revision=:expected_revision"
	if query.method == "DELETE" {
		// The revision lock above keeps both reads of the pre-delete row stable.
		doc, err := readKnowledgeDoc(ctx, tx, query.group, query.doc)
		if err != nil || doc.Revision != current {
			return nil, errSessionStore
		}
		if err := writeOneChatRow(ctx, tx, "DELETE FROM n_group_knowledge_docs"+where, binds...); err != nil {
			return nil, err
		}
		if err := enqueueKnowledgeIndex(ctx, tx, query.group, query.doc, doc, "delete"); err != nil {
			return nil, err
		}
		return struct {
			DocID int64 `json:"doc_id"`
		}{query.doc}, nil
	}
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
	return readAndEnqueueKnowledgeDoc(ctx, tx, query.group, query.doc)
}

// Hash the stored row so partial edits include the unchanged title or content.
func readAndEnqueueKnowledgeDoc(ctx context.Context, tx *sql.Tx, group, id int64) (knowledgeDocDetail, error) {
	doc, err := readKnowledgeDoc(ctx, tx, group, id)
	if err != nil {
		return knowledgeDocDetail{}, err
	}
	if err := enqueueKnowledgeIndex(ctx, tx, group, id, doc, "upsert"); err != nil {
		return knowledgeDocDetail{}, err
	}
	return doc, nil
}

const insertKnowledgeIndexEventSQL = `INSERT INTO n_knowledge_index_outbox
(event_id,group_id,doc_id,revision,op,version_digest,status,attempt_count,next_attempt_at,lease_until,last_error_code,created_at,updated_at)
VALUES (:event_id,:group_id,:doc_id,:revision,:op,:version_digest,'pending',0,SYS_EXTRACT_UTC(SYSTIMESTAMP),NULL,NULL,
SYS_EXTRACT_UTC(SYSTIMESTAMP),SYS_EXTRACT_UTC(SYSTIMESTAMP))`

func enqueueKnowledgeIndex(ctx context.Context, tx *sql.Tx, group, id int64, doc knowledgeDocDetail, op string) error {
	version := knowledgeDocumentVersion(group, id, doc.Revision, doc.Title, doc.Content)
	eventID, err := randomUUID()
	if err != nil {
		return errSessionStore
	}
	return writeOneChatRow(ctx, tx, insertKnowledgeIndexEventSQL,
		sql.Named("event_id", eventID), sql.Named("group_id", group), sql.Named("doc_id", id),
		sql.Named("revision", doc.Revision), sql.Named("op", op), sql.Named("version_digest", version))
}

func validKnowledgeDocText(text string, maxBytes int) bool {
	return len(text) <= maxBytes && utf8.ValidString(text) && strings.TrimFunc(text, jsTrimSpace) != ""
}
