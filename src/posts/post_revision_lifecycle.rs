//! B2.1 archival, retention and administrator-approved erasure.
// B2.1 普通帖编辑历史生命周期管理模块：涵盖编辑前快照归档（`archive`）、90 天保留期后台定期清理（`sweep`）与管理员外部审批后的不可逆擦除（`erase_approved`）。
// 核心流程：更新普通帖持有行锁后调用 `archive` 对比完整 CLOB 正文与 Markdown，仅在实质变更时递增 `post_revision_seq` 并写入 `n_post_revisions`；`sweep` 每 60 秒按 1000 行上限清理超 90 天旧修订；`erase_approved` 在独立特权连接中原子删除历史与 Markdown 并清空正文。
// 关键不变量：比较完整 CLOB 内容并严格区分“字段省略”与“显式清空”；审批擦除保留帖子行与修订序号计数器，绝不暴露 HTTP 路由且失败时强制全事务回滚。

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

/// 允许的最大修订序号上限，防止序列溢出（`NUMBER(15)` 边界）。
const MAX_REVISION: i64 = 999_999_999_999_999;
/// 探测当前模式下 `N_POST_MARKDOWN` 对象类型的查询，用于核实 Markdown 表状态。
const MARKDOWN_PRESENT: &str =
    "SELECT object_type FROM user_objects WHERE object_name='N_POST_MARKDOWN' AND object_type IN ('TABLE','VIEW','SYNONYM')";
/// 按 90 天保留策略分批清理最旧历史修订的 SQL（单批至多删除 1000 行以控制锁与 Undo 体积）。
const EXPIRED: &str = "DELETE FROM n_post_revisions
    WHERE ROWID IN (
        SELECT rid FROM (
            SELECT ROWID AS rid FROM n_post_revisions
            WHERE archived_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '90' DAY
            ORDER BY archived_at,post_id,revision_no
        ) WHERE ROWNUM <= 1000
    )";

/// 构造单帖子 ID 绑定参数映射。
fn post_id(id: i64) -> BindMap {
    BindMap::from([("post_id".into(), DbValue::I64(id))])
}

/// 检查 `N_POST_MARKDOWN` 表是否存在且与迁移账本一致：
/// - 未建表但迁移账本已登记 `t25-post-markdown`，或对象类型非 `TABLE`（如异常视图/同义词），均视为架构异常并返回 `SchemaNotReady`；
/// - 未迁移旧库返回 `Ok(false)`，正常已建表返回 `Ok(true)`。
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

/// 判断可空文本字段是否发生实质变更：`new == None` 表示请求未传该字段（未变化），`Some(val)` 与旧值不相等时视为变化。
fn changed(old: Option<&str>, new: Option<Option<&str>>) -> bool {
    new.is_some_and(|value| value != old)
}

/// 在已持有普通帖行锁的编辑事务中执行旧版本快照归档：
/// 校验修订表就绪，使用 LOB 定位器读取完整旧 `content` 与可选 `markdown` CLOB；若本次更新未实质改变二者则跳过归档，否则写入新修订行并递增 `post_revision_seq`。
pub(super) fn archive(
    db: &Connection,
    tx: &impl Transaction,
    post: i64,
    input: &PostUpdateInput,
) -> Result<(), DbError> {
    // The caller already holds the ordinary post's row lock.
    readiness::check_post_revisions(db)?;
    // 未修改正文也未涉及 Markdown 字段时无需产生编辑历史。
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
    // 使用 `lob_locator()` 读取完整 CLOB，避免 `DBMS_LOB.SUBSTR` 截断导致超过 4000 字符后的差异被误判为无变更。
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
    // 同一帖子若关联出多行（如 Markdown 表违反唯一约束），立刻中断保护数据一致性。
    if rows.next().transpose()?.is_some() {
        return Err(DbError::SchemaNotReady);
    }
    // Oracle 将空字符串 `""` 等价存为 `NULL`，比较前将传入空正文归一为 `None` 以避免产生无意义空变更历史。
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
    // 在写新正文前直接由数据库内 `INSERT ... SELECT` 复制旧版本快照并单调推进 `post_revision_seq`。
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

/// 后台编辑历史保留期清理协程：每 60 秒检查架构就绪并删除一批（至多 1000 条）超过 90 天的历史快照；出错仅告警并继续运行。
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

/// 在事务内锁定普通帖并执行管理员审批擦除：删除关联 Markdown、清空全部编辑历史并将当前正文置为 `NULL`。
/// 返回 `Ok(false)` 表示目标普通帖不存在。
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
    // 保留帖子主记录与修订序号计数器，直接清空正文而不走常规归档路径，防止被擦除内容重新落入历史表。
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
/// 供本地特权运维工具在获得外部审批后调用，使用独立高权限 Oracle 配置原子擦除普通帖正文与全部编辑历史。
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

/// 将擦除流程包裹在显式事务提交/回滚中：帖子不存在或任一步骤失败均全量回滚，防止历史已删而正文残留。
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
