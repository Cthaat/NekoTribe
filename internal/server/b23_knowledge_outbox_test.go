package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"maps"
	"regexp"
	"strings"
	"testing"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// Generated with documentVersion in scripts/knowledge-index/group-doc-contract.mjs
// at baf1fc86d0a36b3b23978c4efa3765588394abf3. Preserve CRLF and combining marks.
const (
	docCreateDigest = "0f0c048b29a2cec939e35bda702d656088c23d9bf1059926c6ca56cc83ce17fe"
	docTitleDigest  = "cf9ff836010d7192779be7bd9875f517ead6f9888d04443ae2fba239b8162147"
	docBodyDigest   = "b7631d1fd2c3099de5fbd7bd825e52e33e19f6db51ac6b21ff11f5d881d03201"
	docEventTime    = "2026-12-29T10:11:12.123456Z"
)

func TestKnowledgeIndexVersionVectors(t *testing.T) {
	for _, tc := range []struct {
		group, id, revision    int64
		title, content, digest string
	}{
		{12, 37, 1, "Guide", "hello", docCreateDigest},
		{12, 37, 8, "群聊📚", "第一行\r\n第二行", docTitleDigest},
		{12, 37, 8, "Guide", "e\u0301 🐈", docBodyDigest},
		{999999999999999, 999999999999998, 999999999999997, strings.Repeat("🐈", 64), strings.Repeat("x", 65536),
			"5f64242c5eeb6ea2f8a289258cc2b99d8092288023b8ce0f6b58655322ccd891"},
	} {
		if got := knowledgeDocumentVersion(tc.group, tc.id, tc.revision, tc.title, tc.content); got != tc.digest {
			t.Errorf("digest %s, want %s", got, tc.digest)
		}
	}
}

type docEventConnector struct{ conn *docEventConn }

func (c docEventConnector) Connect(context.Context) (driver.Conn, error) { return c.conn, nil }
func (docEventConnector) Driver() driver.Driver                          { return testDriver{} }

type docEventConn struct {
	*testConn
	stored knowledgeDocDetail
	writes []listQueryCall
}

func (c *docEventConn) QueryContext(_ context.Context, q string, _ []driver.NamedValue) (driver.Rows, error) {
	row := func(columns string, values ...driver.Value) driver.Rows {
		return &schemaFixtureRows{columns: strings.Fields(columns), values: [][]driver.Value{values}}
	}
	switch {
	case q == membershipGroupSQL:
		return row("owner privacy approval active deleted", int64(42), "private", int64(1), int64(1), int64(0)), nil
	case q == membershipReadSQL:
		return row("role status", "owner", "active"), nil
	case q == schemaOwnerSQL:
		return row("USER_NAME SCHEMA_NAME", "NEKO", "NEKO"), nil
	case strings.Contains(q, "FROM user_objects"):
		return row("OBJECT_TYPE STATUS", "TABLE", "VALID"), nil
	case strings.Contains(q, "FROM user_tables"):
		return row("NAME", "N_SCHEMA_MIGRATIONS"), nil
	case strings.Contains(q, "FROM XMLTABLE"):
		return row("COLUMN_NAME DATA_TYPE CHAR_LENGTH NULLABLE", "STEP_ID", "VARCHAR2", int64(128), "N"), nil
	case strings.Contains(q, "FROM user_tab_columns"):
		return row("COLUMN_NAME DEFAULT_ON_NULL IDENTITY_COLUMN", "STEP_ID", "NO", "NO"), nil
	case strings.Contains(q, "FROM all_synonyms"), strings.Contains(q, "FROM user_constraints"),
		strings.Contains(q, "FROM user_cons_columns"), strings.Contains(q, "FROM n_schema_migrations"):
		return &schemaFixtureRows{columns: []string{"unused"}}, nil
	case q == "SELECT 1 FROM n_auth_sessions WHERE "+currentAccessSessionSQL:
		return row("active", int64(1)), nil
	case strings.HasPrefix(q, "SELECT seq_group_knowledge_docs.NEXTVAL,"):
		return row("id now_at", int64(37), docEventTime), nil
	case q == "SELECT revision"+knowledgeDocScope+" FOR UPDATE":
		return row("revision", int64(7)), nil
	case strings.HasPrefix(q, "SELECT "+knowledgeDocProjection+",DBMS_LOB.GETLENGTH(content)"):
		return row("doc_id group_id title revision created updated length", int64(37), int64(12), c.stored.Title,
			c.stored.Revision, docEventTime, docEventTime, int64(len([]rune(c.stored.Content)))), nil
	case q == "SELECT content"+knowledgeDocScope:
		return row("content", c.stored.Content), nil
	}
	return nil, errors.New("unexpected document query")
}

func (c *docEventConn) ExecContext(_ context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	c.writes = append(c.writes, listQueryCall{q, append([]driver.NamedValue(nil), args...)})
	if len(c.writes) == 1 && c.state.fail == "doc" || len(c.writes) == 2 && c.state.fail == "outbox" {
		return nil, errors.New("private database error")
	}
	if len(c.writes) == 2 && c.state.fail == "zero" {
		return driver.RowsAffected(0), nil
	}
	return driver.RowsAffected(1), nil
}

func (c *docEventConn) manage(t *testing.T, query knowledgeDocQuery) (knowledgeDocResult, error) {
	t.Helper()
	db := sql.OpenDB(docEventConnector{c})
	defer db.Close()
	// The schema gate sees a minimal ledger fixture. No real database is used.
	choice := &b23SchemaChoice{}
	choice.catalog.Ledger = schemaStep{Table: "N_SCHEMA_MIGRATIONS", Columns: []byte(`[{"name":"STEP_ID","type":"VARCHAR2(128)"}]`)}
	ctx := (RefreshConfig{b23Schema: choice}).WithSchemaCatalog(t.Context())
	return (OracleSessions{DB: db}).manageKnowledgeDocs(ctx, auth.Claims{UserID: 42, SessionID: "session", JTI: "jti"}, query)
}

func docEventBinds(call listQueryCall) map[string]driver.Value {
	values := make(map[string]driver.Value, len(call.args))
	for _, arg := range call.args {
		values[arg.Name] = arg.Value
	}
	return values
}

func TestKnowledgeIndexOutboxTransaction(t *testing.T) {
	const where = " WHERE group_id=:group_id AND doc_id=:doc_id AND revision=:expected_revision"
	const patch = "UPDATE n_group_knowledge_docs SET revision=revision+1,updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP),"
	const insert = "INSERT INTO n_group_knowledge_docs (doc_id,group_id,title,content,revision,created_at,updated_at)\n" +
		"VALUES (:doc_id,:group_id,:title,:content,1,TO_TIMESTAMP(:now_at,'" + chatThreadOracleTimestamp + "'),TO_TIMESTAMP(:now_at,'" + chatThreadOracleTimestamp + "'))"
	const event = "INSERT INTO n_knowledge_index_outbox " +
		"(event_id,group_id,doc_id,revision,op,version_digest,status,attempt_count,next_attempt_at,lease_until,last_error_code,created_at,updated_at) " +
		"VALUES (:event_id,:group_id,:doc_id,:revision,:op,:version_digest,'pending',0,SYS_EXTRACT_UTC(SYSTIMESTAMP),NULL,NULL, SYS_EXTRACT_UTC(SYSTIMESTAMP),SYS_EXTRACT_UTC(SYSTIMESTAMP))"
	title, body := "Guide", "hello"
	newTitle, newBody := "群聊📚", "e\u0301 🐈"
	for _, tc := range []struct {
		name                    string
		query                   knowledgeDocQuery
		sql, op                 string
		revision                int64
		storedTitle, storedBody string
		digest                  driver.Value
	}{
		{"create", knowledgeDocQuery{method: "POST", group: 12, title: &title, content: &body}, insert, "upsert", 1, title, body, docCreateDigest},
		{"title", knowledgeDocQuery{method: "PATCH", group: 12, doc: 37, revision: 7, title: &newTitle}, patch + "title=:title" + where, "upsert", 8, newTitle, "第一行\r\n第二行", docTitleDigest},
		{"content", knowledgeDocQuery{method: "PATCH", group: 12, doc: 37, revision: 7, content: &newBody}, patch + "content=:content" + where, "upsert", 8, title, newBody, docBodyDigest},
		{"delete", knowledgeDocQuery{method: "DELETE", group: 12, doc: 37, revision: 7}, "DELETE FROM n_group_knowledge_docs" + where, "delete", 7, title, body, "31e56389073e013f239a5400f4c2b03abdef9ee6e132faedd66e7c82b6b4adbb"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &docEventConn{testConn: &testConn{&driverState{}}}
			c.stored.Revision, c.stored.Title, c.stored.Content = tc.revision, tc.storedTitle, tc.storedBody
			result, err := c.manage(t, tc.query)
			if err != nil || result.data == nil || len(c.writes) != 2 || c.state.commits != 1 || c.state.rollbacks != 0 {
				t.Fatalf("writes=%d commits=%d rollbacks=%d err=%v", len(c.writes), c.state.commits, c.state.rollbacks, err)
			}
			want := map[string]driver.Value{"group_id": int64(12), "doc_id": int64(37)}
			if tc.query.method == "POST" {
				want["now_at"] = docEventTime
			} else {
				want["expected_revision"] = int64(7)
			}
			if tc.query.title != nil {
				want["title"] = *tc.query.title
			}
			if tc.query.content != nil {
				want["content"] = *tc.query.content
			}
			if c.writes[0].sql != tc.sql || !maps.Equal(docEventBinds(c.writes[0]), want) {
				t.Fatal("incorrect document SQL or binds")
			}
			args := docEventBinds(c.writes[1])
			id, _ := args["event_id"].(string)
			validID, _ := regexp.MatchString(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`, id)
			expected := map[string]driver.Value{"event_id": id, "group_id": int64(12), "doc_id": int64(37), "op": tc.op, "revision": tc.revision, "version_digest": tc.digest}
			if !validID || strings.Join(strings.Fields(c.writes[1].sql), " ") != event || len(c.writes[1].args) != len(expected) || !maps.Equal(args, expected) {
				t.Fatal("incorrect outbox SQL or binds")
			}
		})
	}
}

func TestKnowledgeIndexOutboxRollback(t *testing.T) {
	title, body := "Guide", "hello"
	for _, method := range []string{"POST", "PATCH", "DELETE"} {
		for _, fault := range []string{"doc", "outbox", "zero", "conflict"} {
			if method == "POST" && fault == "conflict" {
				continue
			}
			t.Run(method+"/"+fault, func(t *testing.T) {
				c := &docEventConn{testConn: &testConn{&driverState{fail: fault}}}
				query := knowledgeDocQuery{method: method, group: 12, doc: 37, revision: 7}
				if method != "DELETE" {
					query.title, query.content = &title, &body
				}
				c.stored.Title, c.stored.Content, c.stored.Revision = title, body, 8
				if method == "POST" {
					c.stored.Revision = 1
				} else if method == "DELETE" {
					c.stored.Revision = 7
				}
				wantErr, writes := errSessionStore, 2
				switch fault {
				case "doc":
					writes = 1
				case "conflict":
					query.revision = 6
					wantErr, writes = errKnowledgeDocConflict, 0
				}
				result, err := c.manage(t, query)
				if !errors.Is(err, wantErr) || result.data != nil || len(c.writes) != writes || c.state.rollbacks != 1 || c.state.commits != 0 {
					t.Fatalf("writes=%d commits=%d rollbacks=%d err=%v", len(c.writes), c.state.commits, c.state.rollbacks, err)
				}
			})
		}
	}
}
