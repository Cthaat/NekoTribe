package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"strings"
	"testing"
)

func TestSearchOracleVisibilityAndBinds(t *testing.T) {
	for _, kind := range []string{"posts", "users", "groups", "tags"} {
		q := searchSourceStatement(kind, true)
		for _, clause := range []string{"n_user_blocks", "b.target_user_id=v.id", "n_user_mutes", "m.expires_at>CURRENT_TIMESTAMP", "u.is_active=1", "u.status='active'", ":pattern", ":source_id", `ESCAPE '\'`} {
			if !strings.Contains(q, clause) {
				t.Errorf("%s missing %s", kind, clause)
			}
		}
		if (kind == "tags" || kind == "posts") && !strings.Contains(q, "fn_can_view_post(v.id,p.post_id)=1") {
			t.Error(kind)
		}
		if kind == "users" && !strings.Contains(q, "FROM v_user_profile_public u") {
			t.Error("users must originate in public discovery")
		}
		if kind == "groups" && !strings.Contains(q, "m.status='active'") {
			t.Error("group membership")
		}
	}
	if got := searchLikeEscape.Replace(`%_\`); got != `\%\_\\` {
		t.Fatal("literal SQL pattern escaping")
	}
}

type historyIndexFixture struct {
	driverState
	column, direction, expr, unique string
}
type historyIndexConn struct {
	*testConn
	f *historyIndexFixture
}

func (f *historyIndexFixture) Connect(context.Context) (driver.Conn, error) {
	return &historyIndexConn{&testConn{&f.driverState}, f}, nil
}
func (f *historyIndexFixture) Driver() driver.Driver { return testDriver{} }
func (c *historyIndexConn) QueryContext(_ context.Context, q string, _ []driver.NamedValue) (driver.Rows, error) {
	if strings.Contains(q, "FROM user_indexes") {
		return &schemaFixtureRows{columns: []string{"TABLE_NAME", "UNIQUENESS", "STATUS", "COLUMN_NAME", "DESCEND"}, values: [][]driver.Value{
			{"N_USER_SEARCH_HISTORY", c.f.unique, "VALID", "USER_ID", "ASC"}, {"N_USER_SEARCH_HISTORY", c.f.unique, "VALID", c.f.column, c.f.direction}}}, nil
	}
	if strings.Contains(q, "FROM user_ind_expressions") {
		return &alertRows{values: []driver.Value{c.f.expr}}, nil
	}
	return nil, errors.New("unexpected dictionary query")
}

func TestSearchHistoryOrderedIndexShape(t *testing.T) {
	for _, tc := range []struct {
		column, direction, expr, unique string
		ok                              bool
	}{
		{"UPDATED_AT", "DESC", "", "NONUNIQUE", true}, {"SYS_NC00007$", "DESC", `"UPDATED_AT"`, "NONUNIQUE", true},
		{"SYS_NC00007$", "DESC", `SYS_OP_DESCEND("UPDATED_AT")`, "NONUNIQUE", true},
		{"SYS_NC00007$", "DESC", `"USER_ID"`, "NONUNIQUE", false}, {"UPDATED_AT", "ASC", "", "NONUNIQUE", false},
		{"UPDATED_AT", "DESC", "", "UNIQUE", false}, {"DISPLAY_QUERY", "DESC", "", "NONUNIQUE", false},
	} {
		f := &historyIndexFixture{column: tc.column, direction: tc.direction, expr: tc.expr, unique: tc.unique}
		db := sql.OpenDB(f)
		conn, err := db.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		err = checkHistoryIndex(context.Background(), conn, "IDX_SEARCH_HISTORY_RECENT", "NONUNIQUE", "UPDATED_AT", "DESC")
		conn.Close()
		db.Close()
		if (err == nil) != tc.ok {
			t.Errorf("%+v: %v", tc, err)
		}
	}
}

func TestSearchHistoryMissingTablePreventsAllOperations(t *testing.T) {
	calls := []string{}
	schema := map[string]any{"owner": map[string]any{"user": "NEKO", "schema": "NEKO"}, "tables": map[string]any{}}
	db := sql.OpenDB(schemaFixtureConnector{schema, &calls, new(int)})
	defer db.Close()
	s := OracleSessions{db}
	ctx := context.Background()
	if s.SaveSearch(ctx, 42, "cat", "Cat") == nil {
		t.Fatal("unready save")
	}
	if _, err := s.DeleteSearchHistory(ctx, 42, "", true); err == nil {
		t.Fatal("unready clear")
	}
	if s.VisitSearchHistory(ctx, 42, "", "", 2, func(string, string, string) { t.Fatal("unexpected row") }) == nil {
		t.Fatal("unready list")
	}
	if len(calls) != 6 {
		t.Fatalf("expected an owner and a table read per request, got %d", len(calls))
	}
	for _, q := range calls {
		if !strings.HasPrefix(q, "SELECT ") {
			t.Fatal("unexpected non-read")
		}
	}
}
