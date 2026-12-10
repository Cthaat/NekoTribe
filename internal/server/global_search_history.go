package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"regexp"
	"strings"
)

// This is the B1.1 shape from the frozen GLOBAL-SEARCH-SCHEMA-CATALOG.
// The shared Nuxt migration CLI owns DDL; its deployment is independent.
var historyTableStep = schemaStep{
	Kind: "table", Table: "N_USER_SEARCH_HISTORY",
	Columns: json.RawMessage(`[
 {"name":"USER_ID","type":"NUMBER(10)","nullable":false},
 {"name":"NORMALIZED_QUERY","type":"VARCHAR2(100)","nullable":false,"charUsed":"C"},
 {"name":"DISPLAY_QUERY","type":"VARCHAR2(100)","nullable":false,"charUsed":"C"},
 {"name":"UPDATED_AT","type":"TIMESTAMP","nullable":false,"default":"CURRENT_TIMESTAMP"}]`),
	Constraints: []schemaConstraint{{Type: "R", Columns: []string{"USER_ID"}, ReferencedTable: "N_USERS", ReferencedColumns: []string{"USER_ID"}, DeleteRule: "CASCADE"}},
}

func checkHistoryIndex(ctx context.Context, conn *sql.Conn, name, uniqueness, column, direction string) error {
	const query = `SELECT i.table_name,i.uniqueness,i.status,c.column_name,c.descend
 FROM user_indexes i JOIN user_ind_columns c ON c.index_name=i.index_name AND c.table_name=i.table_name
 WHERE i.index_name=:name ORDER BY c.column_position`
	rows, err := schemaRows(ctx, conn, query, sql.Named("name", name))
	if err != nil || len(rows) != 2 {
		return errSessionStore
	}
	for _, r := range rows {
		if schemaText(r["TABLE_NAME"]) != historyTableStep.Table || schemaText(r["UNIQUENESS"]) != uniqueness || schemaText(r["STATUS"]) != "VALID" {
			return errSessionStore
		}
	}
	if schemaText(rows[0]["COLUMN_NAME"]) != "USER_ID" || schemaText(rows[0]["DESCEND"]) != "ASC" || schemaText(rows[1]["DESCEND"]) != direction {
		return errSessionStore
	}
	actual := schemaText(rows[1]["COLUMN_NAME"])
	if actual == column {
		return nil
	}
	if direction != "DESC" || !strings.HasPrefix(actual, "SYS_NC") {
		return errSessionStore
	}
	// COLUMN_EXPRESSION is LONG on 19c. Convert it inside Oracle before fetching.
	const expr = `SELECT expression FROM XMLTABLE('/ROWSET/ROW' PASSING DBMS_XMLGEN.GETXMLTYPE(
 'SELECT column_expression FROM user_ind_expressions WHERE column_position=2 AND index_name=' || DBMS_ASSERT.ENQUOTE_LITERAL(:name))
 COLUMNS expression VARCHAR2(4000) PATH 'COLUMN_EXPRESSION')`
	var expression string
	if conn.QueryRowContext(ctx, expr, sql.Named("name", name)).Scan(&expression) != nil {
		return errSessionStore
	}
	quoted := "\"" + column + "\""
	expression = strings.TrimSpace(expression)
	if expression != quoted && expression != "SYS_OP_DESCEND("+quoted+")" {
		return errSessionStore
	}
	return nil
}

// INSERT omits extension columns. An arbitrary expression, even a valid
// DEFAULT, can evaluate to NULL. Accept nullable columns and defaults whose
// non-null result is known without evaluating application SQL.
var historyLiteralDefault = regexp.MustCompile(`^(?:'(?:[^']|'')+'|[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?)$`)

func historyExtraColumnOK(row schemaRow) bool {
	if schemaText(row["NULLABLE"]) == "Y" {
		return true
	}
	value := strings.TrimSpace(schemaText(row["DATA_DEFAULT"]))
	switch strings.ToUpper(value) {
	case "SYSDATE", "SYSTIMESTAMP", "CURRENT_TIMESTAMP", "CURRENT_DATE", "LOCALTIMESTAMP":
		return true
	}
	return historyLiteralDefault.MatchString(value)
}

func (s OracleSessions) searchHistoryConnection(ctx context.Context) (*sql.Conn, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errSessionStore
	}
	if !schemaOwnerMatches(ctx, conn) || checkSchemaTableColumns(ctx, conn, historyTableStep, historyExtraColumnOK) != nil ||
		checkHistoryIndex(ctx, conn, "UK_SEARCH_HISTORY_TERM", "UNIQUE", "NORMALIZED_QUERY", "ASC") != nil ||
		checkHistoryIndex(ctx, conn, "IDX_SEARCH_HISTORY_RECENT", "NONUNIQUE", "UPDATED_AT", "DESC") != nil {
		conn.Close()
		return nil, errSessionStore
	}
	return conn, nil
}

const historyMergeSQL = `MERGE INTO n_user_search_history h USING
 (SELECT :owner user_id,:term normalized_query,:display display_query FROM dual) src
 ON (h.user_id=src.user_id AND h.normalized_query=src.normalized_query)
 WHEN MATCHED THEN UPDATE SET display_query=src.display_query,updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)
 WHEN NOT MATCHED THEN INSERT (user_id,normalized_query,display_query,updated_at)
 VALUES(src.user_id,src.normalized_query,src.display_query,SYS_EXTRACT_UTC(SYSTIMESTAMP))`

func (s OracleSessions) SaveSearch(ctx context.Context, owner int64, term, display string) error {
	if owner <= 0 || term == "" || display == "" {
		return errSessionStore
	}
	conn, err := s.searchHistoryConnection(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()
	args := []any{sql.Named("owner", owner), sql.Named("term", term), sql.Named("display", display)}
	// A concurrent MERGE from another backend can win the unique insertion
	// after Oracle chose the insert branch. Retry the statement in READ COMMITTED.
	_, err = tx.ExecContext(ctx, historyMergeSQL, args...)
	if oracleErrorCode(err, "ORA-00001") {
		_, err = tx.ExecContext(ctx, historyMergeSQL, args...)
	}
	if err != nil || tx.Commit() != nil {
		return errSessionStore
	}
	return nil
}

func (s OracleSessions) VisitSearchHistory(ctx context.Context, owner int64, stamp, key string, limit int, visit func(key, display, stamp string)) error {
	if owner <= 0 || limit < 1 || limit > 51 {
		return errSessionStore
	}
	conn, err := s.searchHistoryConnection(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	const fmtUTC = `'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"'`
	query := "SELECT normalized_query,display_query,TO_CHAR(updated_at," + fmtUTC + ") FROM n_user_search_history WHERE user_id=:owner"
	args := []any{sql.Named("owner", owner)}
	if stamp != "" {
		query += " AND (updated_at<TO_TIMESTAMP(:stamp," + fmtUTC + ") OR (updated_at=TO_TIMESTAMP(:stamp," + fmtUTC + ") AND NLSSORT(normalized_query,'NLS_SORT=BINARY')>NLSSORT(:term,'NLS_SORT=BINARY')))"
		args = append(args, sql.Named("stamp", stamp), sql.Named("term", key))
	}
	query += " ORDER BY updated_at DESC,NLSSORT(normalized_query,'NLS_SORT=BINARY') ASC FETCH FIRST :row_limit ROWS ONLY"
	rows, err := conn.QueryContext(ctx, query, append(args, sql.Named("row_limit", limit))...)
	if err != nil {
		return errSessionStore
	}
	defer rows.Close()
	for rows.Next() {
		var key, display, at string
		if rows.Scan(&key, &display, &at) != nil {
			return errSessionStore
		}
		visit(key, display, at)
	}
	if rows.Err() != nil {
		return errSessionStore
	}
	return nil
}

func (s OracleSessions) DeleteSearchHistory(ctx context.Context, owner int64, term string, clear bool) (int64, error) {
	if owner <= 0 || clear != (term == "") {
		return 0, errSessionStore
	}
	conn, err := s.searchHistoryConnection(ctx)
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return 0, errSessionStore
	}
	defer tx.Rollback()
	query := "DELETE FROM n_user_search_history WHERE user_id=:owner"
	args := []any{sql.Named("owner", owner)}
	if !clear {
		query += " AND normalized_query=:term"
		args = append(args, sql.Named("term", term))
	}
	res, err := tx.ExecContext(ctx, query, args...)
	if err != nil {
		return 0, errSessionStore
	}
	n, err := res.RowsAffected()
	if err != nil || tx.Commit() != nil {
		return 0, errSessionStore
	}
	return n, nil
}
