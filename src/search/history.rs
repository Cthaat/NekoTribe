// 用户个人搜索历史持久化模块（基于 Oracle 表 `N_USER_SEARCH_HISTORY`）。
// 提供运行时 Schema 就绪校验、并发安全的去重 Upsert、单条/全量删除及确定性键集分页。
// 上游由 `http.rs` 在已登录用户搜索首页及 `/api/v2/users/me/search-history` 端点调用。

use crate::db::oracle::DbError;
use oracle::Connection;
use serde_json::{json, Value};

/// 用户搜索历史物理表名。
const TABLE: &str = "N_USER_SEARCH_HISTORY";
/// 校验指向当前 Schema 下 `N_USERS(USER_ID)` 的级联外键约束元数据 SQL。
const FK: &str = "SELECT c.status,c.validated,c.delete_rule,p.table_name,pc.column_name,k.column_name,p.owner
 FROM user_constraints c JOIN user_cons_columns k ON k.constraint_name=c.constraint_name
 JOIN all_constraints p ON p.owner=c.r_owner AND p.constraint_name=c.r_constraint_name
 JOIN all_cons_columns pc ON pc.owner=p.owner AND pc.constraint_name=p.constraint_name AND pc.position=k.position
 WHERE c.table_name='N_USER_SEARCH_HISTORY' AND c.constraint_type='R'
 AND c.constraint_name='FK_USER_SEARCH_HISTORY_USER' AND p.owner=USER";
/// 校验唯一去重索引与按最近时间倒序分页索引的元数据 SQL。
const INDEXES: &str = "SELECT i.index_name,i.uniqueness,k.column_position,k.column_name,k.descend
 FROM user_indexes i JOIN user_ind_columns k ON k.index_name=i.index_name
 WHERE i.table_name='N_USER_SEARCH_HISTORY' AND i.status='VALID'
 AND i.index_name IN ('UK_SEARCH_HISTORY_TERM','IDX_SEARCH_HISTORY_RECENT')
 ORDER BY i.index_name,k.column_position";

/// 校验 `N_USER_SEARCH_HISTORY` 表的列类型/非空约束、外键及关键索引是否完全符合预期 Schema。
/// 任一项缺失、状态无效或类型不匹配时立即返回 `DbError::SchemaNotReady`，防止静默降级或损坏数据。
pub fn ready(c: &Connection) -> Result<(), DbError> {
    // 1. 核对表列定义：精确匹配 4 个非空列的类型、精度、字符语义与默认值。
    let mut columns = 0;
    for row in c.query("SELECT column_name,data_type,data_precision,data_scale,char_length,char_used,nullable,data_default
        FROM user_tab_columns WHERE table_name=:1",&[&TABLE])? {
        let r=row?;
        let name:String=r.get(0)?;
        let ty:String=r.get(1)?;
        let ok=match name.as_str() {
            "USER_ID"=>ty=="NUMBER" && r.get::<_,Option<i32>>(2)?==Some(10) && r.get::<_,Option<i32>>(3)?==Some(0),
            "NORMALIZED_QUERY"|"DISPLAY_QUERY"=> ty=="VARCHAR2" && r.get::<_,i32>(4)?==100 && r.get::<_,String>(5)?=="C",
            "UPDATED_AT"=> (ty=="TIMESTAMP(6)" || ty=="TIMESTAMP") && r.get::<_,Option<String>>(7)?.is_some_and(|d|d.trim().eq_ignore_ascii_case("CURRENT_TIMESTAMP")),
            _=>false,
        };
        if !ok || r.get::<_,String>(6)?!="N" {return Err(DbError::SchemaNotReady);}
        columns+=1;
    }
    // 2. 核对指向 `N_USERS.USER_ID` 的外键处于启用、已验证且支持级联删除状态。
    let mut fk = 0;
    for row in c.query(FK, &[])? {
        let row = row?;
        for (i, expected) in [
            "ENABLED",
            "VALIDATED",
            "CASCADE",
            "N_USERS",
            "USER_ID",
            "USER_ID",
        ]
        .iter()
        .enumerate()
        {
            if row.get::<_, String>(i)? != *expected {
                return Err(DbError::SchemaNotReady);
            }
        }
        fk += 1;
    }
    // 3. 核对唯一键索引与最近访问倒序索引的列序与排序方向。
    let mut keys = 0;
    for row in c.query(INDEXES, &[])? {
        let row = row?;
        let name: String = row.get(0)?;
        let unique: String = row.get(1)?;
        let pos: i32 = row.get(2)?;
        let column: String = row.get(3)?;
        let order: String = row.get(4)?;
        let ok = match (name.as_str(), unique.as_str(), pos, order.as_str()) {
            ("UK_SEARCH_HISTORY_TERM", "UNIQUE", 1, "ASC")
            | ("IDX_SEARCH_HISTORY_RECENT", "NONUNIQUE", 1, "ASC") => column == "USER_ID",
            ("UK_SEARCH_HISTORY_TERM", "UNIQUE", 2, "ASC") => column == "NORMALIZED_QUERY",
            // Oracle 为 DESC 索引列会自动生成 `SYS_NC*` 虚拟函数列，需回查表达式表确认实际指向 UPDATED_AT。
            ("IDX_SEARCH_HISTORY_RECENT", "NONUNIQUE", 2, "DESC")
                if column.starts_with("SYS_NC") =>
            {
                let expr: String = c.query_row_as(
                    "SELECT column_expression FROM user_ind_expressions
                    WHERE table_name=:1 AND index_name=:2 AND column_position=2",
                    &[&TABLE, &name],
                )?;
                matches!(
                    expr.trim(),
                    "\"UPDATED_AT\"" | "UPDATED_AT" | "SYS_OP_DESCEND(\"UPDATED_AT\")"
                )
            }
            ("IDX_SEARCH_HISTORY_RECENT", "NONUNIQUE", 2, "DESC") => column == "UPDATED_AT",
            _ => false,
        };
        if !ok {
            return Err(DbError::SchemaNotReady);
        }
        keys += 1;
    }
    // 严格要求 4 列、1 条外键、2 个索引共 4 个索引列全部齐备。
    if (columns, fk, keys) != (4, 1, 4) {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

/// 幂等写入或刷新指定用户的搜索历史条目，并立即提交事务。
/// 按 `(user_id, normalized_query)` 去重：重复搜索仅覆盖最新展示词 `display` 与 UTC 时间戳。
pub fn record(c: &Connection, owner: i64, term: &str, display: &str) -> Result<(), DbError> {
    ready(c)?;
    // 先 UPDATE 再 INSERT，并通过捕获 `DUP_VAL_ON_INDEX` 化解同一用户同词并发首次写入的竞态。
    // Concurrent first inserts wait on the unique index. The loser updates the committed row.
    c.execute_named("BEGIN
        UPDATE n_user_search_history SET display_query=:display,updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)
          WHERE user_id=:owner AND normalized_query=:term;
        IF SQL%ROWCOUNT=0 THEN
          BEGIN
            INSERT INTO n_user_search_history(user_id,normalized_query,display_query,updated_at)
            VALUES (:owner,:term,:display,SYS_EXTRACT_UTC(SYSTIMESTAMP));
          EXCEPTION WHEN DUP_VAL_ON_INDEX THEN
            UPDATE n_user_search_history SET display_query=:display,updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)
              WHERE user_id=:owner AND normalized_query=:term;
          END;
        END IF;
    END;",&[("owner",&owner),("term",&term),("display",&display)])?;
    c.commit()?;
    Ok(())
}

/// 删除用户的搜索历史并返回实际删除行数：`term = Some(t)` 删除单条规范化词条，`None` 清空该用户全部历史。
pub fn remove(c: &Connection, owner: i64, term: Option<String>) -> Result<u64, DbError> {
    ready(c)?;
    let statement = match term {
        Some(t) => c.execute(
            "DELETE FROM n_user_search_history WHERE user_id=:1 AND normalized_query=:2",
            &[&owner, &t],
        )?,
        None => c.execute(
            "DELETE FROM n_user_search_history WHERE user_id=:1",
            &[&owner],
        )?,
    };
    let deleted = statement.row_count()?;
    c.commit()?;
    Ok(deleted)
}

/// 按 `(updated_at DESC, BINARY(normalized_query) ASC)` 执行用户搜索历史的确定性键集分页。
/// 返回当前页列表以及下一页锚点 `[updated_at_iso, normalized_query]`（无更多记录时为 `None`）。
pub fn page(
    c: &Connection,
    owner: i64,
    after: Option<Value>,
    limit: usize,
) -> Result<(Vec<Value>, Option<Value>), DbError> {
    ready(c)?;
    let at = after.as_ref().and_then(|v| v[0].as_str());
    let term = after.as_ref().and_then(|v| v[1].as_str());
    // 多取 1 行用于准确判断是否存在下一页，避免额外执行 COUNT 查询。
    let max = (limit + 1) as i64;
    // 显式使用 `NLS_SORT=BINARY` 保证同一微秒时间戳下的词条次序不随数据库会话区域设置漂移。
    let rows=c.query_named(r#"SELECT display_query,normalized_query,TO_CHAR(updated_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"')
        FROM n_user_search_history WHERE user_id=:owner AND (:at IS NULL OR
        updated_at < TO_TIMESTAMP(:at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') OR
        (updated_at = TO_TIMESTAMP(:at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AND
         NLSSORT(normalized_query,'NLS_SORT=BINARY') > NLSSORT(:term,'NLS_SORT=BINARY')))
        ORDER BY updated_at DESC,NLSSORT(normalized_query,'NLS_SORT=BINARY') FETCH FIRST :max ROWS ONLY"#,
        &[("owner",&owner),("at",&at),("term",&term),("max",&max)])?;
    let mut entries = Vec::new();
    let mut last = None;
    for row in rows {
        let row = row?;
        // 读到第 `limit + 1` 行说明存在下一页，直接截断并返回最后一条已输出项的锚点。
        if entries.len() == limit {
            return Ok((entries, last));
        }
        let at: String = row.get(2)?;
        entries.push(json!({"query":row.get::<_,String>(0)?,"updated_at":at}));
        last = Some(json!([at, row.get::<_, String>(1)?]));
    }
    Ok((entries, None))
}
