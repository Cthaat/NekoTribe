package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

type searchHistoryFixture struct {
	schemaFixtureConnector
	driverState
	attempts int
}
type searchHistoryFixtureConn struct {
	*testConn
	f *searchHistoryFixture
}

func (f *searchHistoryFixture) Connect(context.Context) (driver.Conn, error) {
	return &searchHistoryFixtureConn{&testConn{&f.driverState}, f}, nil
}

func (c *searchHistoryFixtureConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	if strings.Contains(q, "FROM user_indexes") {
		spec := historyIndexFixture{column: "UPDATED_AT", direction: "DESC", unique: "NONUNIQUE"}
		if directFixtureBind(args, "name") == "UK_SEARCH_HISTORY_TERM" {
			spec.column, spec.direction, spec.unique = "NORMALIZED_QUERY", "ASC", "UNIQUE"
		}
		idx := historyIndexConn{c.testConn, &spec}
		return idx.QueryContext(ctx, q, args)
	}
	return (&schemaFixtureConn{c.f.schemaFixtureConnector}).QueryContext(ctx, q, args)
}

func (c *searchHistoryFixtureConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	if q == historyMergeSQL {
		c.f.attempts++
		if c.f.attempts == 1 {
			return nil, emailUniqueError{}
		}
	}
	if !strings.Contains(q, ":owner") || directFixtureBind(args, "owner") != int64(42) {
		return nil, errors.New("missing owner")
	}
	return c.testConn.ExecContext(ctx, q, args)
}

func TestSearchHistoryTransactionBoundaries(t *testing.T) {
	const shape = `{"owner":{"user":"NEKO","schema":"NEKO"},"tables":{"N_USER_SEARCH_HISTORY":{
 "columns":[{"COLUMN_NAME":"USER_ID","DATA_TYPE":"NUMBER","DATA_PRECISION":10,"DATA_SCALE":0,"NULLABLE":"N"},
 {"COLUMN_NAME":"NORMALIZED_QUERY","DATA_TYPE":"VARCHAR2","CHAR_LENGTH":100,"CHAR_USED":"C","NULLABLE":"N"},
 {"COLUMN_NAME":"DISPLAY_QUERY","DATA_TYPE":"VARCHAR2","CHAR_LENGTH":100,"CHAR_USED":"C","NULLABLE":"N"},
 {"COLUMN_NAME":"UPDATED_AT","DATA_TYPE":"TIMESTAMP(6)","DATA_DEFAULT":"CURRENT_TIMESTAMP","NULLABLE":"N"}],
 "constraints":[{"CONSTRAINT_NAME":"FK_TEST_OWNER","CONSTRAINT_TYPE":"R","STATUS":"ENABLED","VALIDATED":"VALIDATED","DELETE_RULE":"CASCADE",
 "REFERENCED_TABLE":"N_USERS","REFERENCED_OWNER":"NEKO","columns":["USER_ID"],"referencedColumns":["USER_ID"]}]}}}`
	var snapshot map[string]any
	if err := json.Unmarshal([]byte(shape), &snapshot); err != nil {
		t.Fatal(err)
	}
	f := &searchHistoryFixture{schemaFixtureConnector: schemaFixtureConnector{snapshot, new([]string), new(int)}}
	db := sql.OpenDB(f)
	defer db.Close()
	repo := OracleSessions{db}
	ctx := context.Background()
	if err := repo.SaveSearch(ctx, 42, "cat", "Cat"); err != nil || f.commits != 1 || f.attempts != 2 || directFixtureBind(f.args, "display") != "Cat" {
		t.Fatalf("save: %v, commits %d attempts %d", err, f.commits, f.attempts)
	}
	n, err := repo.DeleteSearchHistory(ctx, 42, "cat", false)
	if err != nil || n != 1 || f.commits != 2 || directFixtureBind(f.args, "term") != "cat" {
		t.Fatal("term delete", n, err)
	}
	table := snapshot["tables"].(map[string]any)["N_USER_SEARCH_HISTORY"].(map[string]any)
	extra := map[string]any{"COLUMN_NAME": "EXTENSION", "NULLABLE": "N"}
	table["columns"] = append(table["columns"].([]any), extra)
	for _, def := range []any{nil, "(NULL)", "''", "CAST(NULL AS NUMBER)", "NULLIF(1,1)"} {
		extra["DATA_DEFAULT"] = def
		if repo.SaveSearch(ctx, 42, "dog", "Dog") == nil {
			t.Fatal("insert-incompatible extension accepted on save")
		}
		if _, err := repo.DeleteSearchHistory(ctx, 42, "", true); err == nil {
			t.Fatal("insert-incompatible extension accepted on clear")
		}
		if repo.VisitSearchHistory(ctx, 42, "", "", 1, func(string, string, string) {}) == nil {
			t.Fatal("insert-incompatible extension accepted on list")
		}
	}
	if f.commits != 2 || f.attempts != 2 {
		t.Fatal("unready schema allowed mutation")
	}
	for _, column := range []schemaRow{{"NULLABLE": "Y"}, {"NULLABLE": "N", "DATA_DEFAULT": "'x'"}, {"NULLABLE": "N", "DATA_DEFAULT": "-1.5e+2"}, {"NULLABLE": "N", "DATA_DEFAULT": "CURRENT_TIMESTAMP"}} {
		if !historyExtraColumnOK(column) {
			t.Fatal("compatible extension rejected", column)
		}
	}
	extra["NULLABLE"] = "Y"
	f.fail = "execute"
	if _, err = repo.DeleteSearchHistory(ctx, 42, "", true); err == nil || f.commits != 2 || f.rollbacks != 1 {
		t.Fatal("failed clear must roll back")
	}
}
