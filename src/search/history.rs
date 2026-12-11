use crate::db::oracle::DbError;
use oracle::Connection;
use serde_json::{json, Value};

const TABLE: &str = "N_USER_SEARCH_HISTORY";
const FK: &str = "SELECT c.status,c.validated,c.delete_rule,p.table_name,pc.column_name,k.column_name,p.owner
 FROM user_constraints c JOIN user_cons_columns k ON k.constraint_name=c.constraint_name
 JOIN all_constraints p ON p.owner=c.r_owner AND p.constraint_name=c.r_constraint_name
 JOIN all_cons_columns pc ON pc.owner=p.owner AND pc.constraint_name=p.constraint_name AND pc.position=k.position
 WHERE c.table_name='N_USER_SEARCH_HISTORY' AND c.constraint_type='R'
 AND c.constraint_name='FK_USER_SEARCH_HISTORY_USER' AND p.owner=USER";
const INDEXES: &str = "SELECT i.index_name,i.uniqueness,k.column_position,k.column_name,k.descend
 FROM user_indexes i JOIN user_ind_columns k ON k.index_name=i.index_name
 WHERE i.table_name='N_USER_SEARCH_HISTORY' AND i.status='VALID'
 AND i.index_name IN ('UK_SEARCH_HISTORY_TERM','IDX_SEARCH_HISTORY_RECENT')
 ORDER BY i.index_name,k.column_position";

pub fn ready(c: &Connection) -> Result<(), DbError> {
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
    if (columns, fk, keys) != (4, 1, 4) {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

pub fn record(c: &Connection, owner: i64, term: &str, display: &str) -> Result<(), DbError> {
    ready(c)?;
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

pub fn page(
    c: &Connection,
    owner: i64,
    after: Option<Value>,
    limit: usize,
) -> Result<(Vec<Value>, Option<Value>), DbError> {
    ready(c)?;
    let at = after.as_ref().and_then(|v| v[0].as_str());
    let term = after.as_ref().and_then(|v| v[1].as_str());
    let max = (limit + 1) as i64;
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
        if entries.len() == limit {
            return Ok((entries, last));
        }
        let at: String = row.get(2)?;
        entries.push(json!({"query":row.get::<_,String>(0)?,"updated_at":at}));
        last = Some(json!([at, row.get::<_, String>(1)?]));
    }
    Ok((entries, None))
}
