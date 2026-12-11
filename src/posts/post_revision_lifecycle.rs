//! B2.1 archival, retention and administrator-approved erasure.
use super::{post_revisions, update_request::PostUpdateInput};
use crate::{
    auth::readiness,
    db::{
        oracle::{bind_refs, bind_values, BindMap, DbError},
        pool::OraclePool,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
};
use ::oracle::Connection;

const MAX_REVISION: i64 = 999_999_999_999_999;
const MARKDOWN_PRESENT: &str =
    "SELECT object_type FROM user_objects WHERE object_name='N_POST_MARKDOWN' AND object_type IN ('TABLE','VIEW','SYNONYM')";
const EXPIRED: &str = "DELETE FROM n_post_revisions
    WHERE ROWID IN (
        SELECT rid FROM (
            SELECT ROWID AS rid FROM n_post_revisions
            WHERE archived_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '90' DAY
            ORDER BY archived_at,post_id,revision_no
        ) WHERE ROWNUM <= 1000
    )";

fn post_id(id: i64) -> BindMap {
    BindMap::from([("post_id".into(), DbValue::I64(id))])
}

fn markdown_available(tx: &impl Transaction) -> Result<bool, DbError> {
    let objects = tx.query(MARKDOWN_PRESENT, BindMap::new())?;
    match objects.as_slice() {
        [] => {
            let ledger = tx.query(
                "SELECT 1 FROM user_objects WHERE object_name='N_SCHEMA_MIGRATIONS'",
                BindMap::new(),
            )?;
            if !ledger.is_empty()
                && !tx
                    .query(
                        "SELECT 1 FROM n_schema_migrations WHERE step_id='t25-post-markdown'",
                        BindMap::new(),
                    )?
                    .is_empty()
            {
                return Err(DbError::SchemaNotReady);
            }
            Ok(false)
        }
        [table] if table.get("OBJECT_TYPE").and_then(DbValue::as_str) == Some("TABLE") => Ok(true),
        _ => Err(DbError::SchemaNotReady),
    }
}

fn changed(old: Option<&str>, new: Option<Option<&str>>) -> bool {
    new.is_some_and(|value| value != old)
}

pub(super) fn archive(
    db: &Connection,
    tx: &impl Transaction,
    post: i64,
    input: &PostUpdateInput,
) -> Result<(), DbError> {
    // The caller already holds the ordinary post's row lock.
    readiness::check_post_revisions(db)?;
    if input.content.is_none() && input.markdown.is_none() {
        return Ok(());
    }
    let markdown = markdown_available(tx)?;
    if !markdown && input.markdown.is_some() {
        return Err(DbError::SchemaNotReady);
    }
    let (join, body) = if markdown {
        (
            " LEFT JOIN n_post_markdown md ON md.post_id=p.post_id",
            "md.markdown_body",
        )
    } else {
        ("", "NULL")
    };
    let sql = format!(
        "SELECT p.post_revision_seq,p.content,{body}
        FROM n_posts p{join} WHERE p.post_id=:post_id AND p.post_type='post'"
    );
    let binds = bind_values(post_id(post));
    let refs = bind_refs(&binds);
    let mut read = db.statement(&sql).lob_locator().build()?;
    let mut rows = read.query_named(&refs)?;
    let row = rows.next().transpose()?.ok_or(DbError::SchemaNotReady)?;
    let prior = row.get::<_, i64>(0)?;
    let prior_content = post_revisions::lob(&row, 1)?;
    let prior_markdown = if markdown {
        post_revisions::lob(&row, 2)?
    } else {
        None
    };
    if rows.next().transpose()?.is_some() {
        return Err(DbError::SchemaNotReady);
    }
    let next_content = input
        .content
        .as_deref()
        .map(|text| (!text.is_empty()).then_some(text));
    let next_markdown = input.markdown.as_ref().map(|text| text.as_deref());
    if !changed(prior_content.as_deref(), next_content)
        && !changed(prior_markdown.as_deref(), next_markdown)
    {
        return Ok(());
    }
    if !(0..MAX_REVISION).contains(&prior) {
        return Err(DbError::SchemaNotReady);
    }
    let mut insert = post_id(post);
    insert.insert("revision".into(), DbValue::I64(prior + 1));
    let snapshot = format!(
        "INSERT INTO n_post_revisions(post_id,revision_no,content,markdown,archived_at)
        SELECT p.post_id,:revision,p.content,{body},SYS_EXTRACT_UTC(SYSTIMESTAMP)
        FROM n_posts p{join} WHERE p.post_id=:post_id AND p.post_type='post'"
    );
    if tx.execute(&snapshot, insert.clone())? != 1
        || tx.execute(
            "UPDATE n_posts SET post_revision_seq=:revision WHERE post_id=:post_id",
            insert,
        )? != 1
    {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

pub(crate) async fn sweep(pool: OraclePool) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        let result = pool
            .run_blocking(|db| {
                readiness::check_post_revisions(db)?;
                let tx = OracleTx::new(db);
                tx.execute(EXPIRED, BindMap::new())?;
                tx.commit()
            })
            .await;
        if result.is_err() {
            tracing::warn!("post revision retention sweep unavailable");
        }
    }
}

fn erase(tx: &impl Transaction, id: i64) -> Result<bool, DbError> {
    let binds = post_id(id);
    if tx
        .query(
            "SELECT post_id FROM n_posts WHERE post_id=:post_id AND post_type='post' FOR UPDATE",
            binds.clone(),
        )?
        .is_empty()
    {
        return Ok(false);
    }
    if markdown_available(tx)? {
        tx.execute(
            "DELETE FROM n_post_markdown WHERE post_id=:post_id",
            binds.clone(),
        )?;
    }
    tx.execute(
        "DELETE FROM n_post_revisions WHERE post_id=:post_id",
        binds.clone(),
    )?;
    // Preserve the post and counter. Do not call the ordinary archival workflow.
    if tx.execute(
        "UPDATE n_posts SET content=NULL,updated_at=CURRENT_TIMESTAMP WHERE post_id=:post_id",
        binds,
    )? != 1
    {
        return Err(DbError::SchemaNotReady);
    }
    Ok(true)
}

/// Run the local administrator action after external approval. The caller
/// supplies the privileged deployment's Oracle configuration. No HTTP route calls it.
pub async fn erase_approved(
    config: crate::config::env::OracleConfig,
    id: &str,
) -> Result<bool, DbError> {
    if !post_revisions::enabled() {
        return Err(DbError::SchemaNotReady);
    }
    let id = super::bookmark_collections::parse_canonical_id(id, "post_id 参数错误")
        .map_err(|_| DbError::ExpectedNumber("post_id".into()))? as i64;
    OraclePool::new(config)
        .run_blocking(move |db| {
            readiness::check_post_revisions(db)?;
            erase_atomic(&OracleTx::new(db), id)
        })
        .await
}

fn erase_atomic(tx: &impl Transaction, id: i64) -> Result<bool, DbError> {
    let result = erase(tx, id).and_then(|found| {
        if found {
            tx.commit()?;
        } else {
            tx.rollback()?;
        }
        Ok(found)
    });
    if result.is_err() {
        let _ = tx.rollback();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compares_full_values_and_distinguishes_omission_from_clear() {
        let leading = "a".repeat(4500);
        let old = format!("{leading}b");
        let new = format!("{leading}c");
        assert!(changed(Some(&old), Some(Some(&new))));
        assert!(!changed(Some(&old), Some(Some(&old))));
        assert!(!changed(Some(&old), None));
        assert!(changed(Some(&old), Some(None)));
        assert!(!changed(None, Some(None)));
    }
    struct FailedErase {
        did_rollback: std::cell::Cell<bool>,
    }

    impl Transaction for FailedErase {
        fn query(&self, sql: &str, _: BindMap) -> Result<Vec<crate::db::row::DbRow>, DbError> {
            if sql.contains("FROM user_objects") {
                return Ok(Vec::new());
            }
            Ok(vec![crate::db::row::DbRow::new()])
        }
        fn execute(&self, sql: &str, _: BindMap) -> Result<u64, DbError> {
            if sql.starts_with("UPDATE n_posts") {
                return Err(DbError::SchemaNotReady);
            }
            Ok(1)
        }
        fn commit(&self) -> Result<(), DbError> {
            panic!("incomplete erasure must not commit")
        }
        fn rollback(&self) -> Result<(), DbError> {
            self.did_rollback.set(true);
            Ok(())
        }
    }

    #[test]
    fn current_body_failure_rolls_back_history_erasure() {
        let tx = FailedErase {
            did_rollback: std::cell::Cell::new(false),
        };
        assert!(erase_atomic(&tx, 42).is_err());
        assert!(tx.did_rollback.get());
    }
}
