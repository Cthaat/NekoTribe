// 本文件负责全局搜索历史表（N_USER_SEARCH_HISTORY）的运行时 Schema 校验与 Oracle 持久化操作。
// 提供搜索记录的 MERGE 写入、基于稳定排序游标的分页遍历以及单条/全量历史删除能力。
// 关键不变量：表结构与索引由外部迁移工具维护，本模块每次操作前先核验契约与索引完整性再执行 DML/查询。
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
// 定义 N_USER_SEARCH_HISTORY 的最小必需列与级联外键结构，供运行时 Schema 校验比对。
var historyTableStep = schemaStep{
	Kind: "table", Table: "N_USER_SEARCH_HISTORY",
	Columns: json.RawMessage(`[
 {"name":"USER_ID","type":"NUMBER(10)","nullable":false},
 {"name":"NORMALIZED_QUERY","type":"VARCHAR2(100)","nullable":false,"charUsed":"C"},
 {"name":"DISPLAY_QUERY","type":"VARCHAR2(100)","nullable":false,"charUsed":"C"},
 {"name":"UPDATED_AT","type":"TIMESTAMP","nullable":false,"default":"CURRENT_TIMESTAMP"}]`),
	Constraints: []schemaConstraint{{Type: "R", Columns: []string{"USER_ID"}, ReferencedTable: "N_USERS", ReferencedColumns: []string{"USER_ID"}, DeleteRule: "CASCADE"}},
}

// checkHistoryIndex 校验搜索历史两列复合索引的归属表、唯一性、VALID 状态及列排序方向；
// 当 Oracle 19c 对降序索引生成 SYS_NC* 虚拟列名时，会解析 user_ind_expressions 中的 LONG 表达式核对真实列名。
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

// historyExtraColumnOK 校验表上额外扩展列是否允许在本模块省略插入：
// 仅放行可空列、内置时间函数默认值以及正则匹配到的非空字面量默认值。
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

// searchHistoryConnection 获取专用连接并校验当前 schema、历史表列定义及唯一/近期排序两个核心索引。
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

// historyMergeSQL 以 (user_id, normalized_query) 为键执行幂等 upsert，并统一以 UTC 时间戳刷新 updated_at。
const historyMergeSQL = `MERGE INTO n_user_search_history h USING
 (SELECT :owner user_id,:term normalized_query,:display display_query FROM dual) src
 ON (h.user_id=src.user_id AND h.normalized_query=src.normalized_query)
 WHEN MATCHED THEN UPDATE SET display_query=src.display_query,updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)
 WHEN NOT MATCHED THEN INSERT (user_id,normalized_query,display_query,updated_at)
 VALUES(src.user_id,src.normalized_query,src.display_query,SYS_EXTRACT_UTC(SYSTIMESTAMP))`

// SaveSearch 写入或刷新用户的单条搜索历史记录；遇并发 MERGE 引发的 ORA-00001 时在事务内重试一次。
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

// VisitSearchHistory 按最近更新时间倒序、规范词二进制字典序升序流式遍历用户搜索历史，
// 支持通过 (stamp, key) 复合游标精准续读，避免同微秒记录或 NLS 排序规则差异导致的分页错乱。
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

// DeleteSearchHistory 删除指定用户的单条或全部搜索历史；强制要求 clear 与空 term 保持一致，返回删除行数。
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
