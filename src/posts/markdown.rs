// 帖子（普通帖与群组帖）Markdown 长文正文的校验、CLOB 持久化与兼容读取模块。
// 核心流程：入参经 `validate` / `parse_raw` / `parse_value` 校验非空白且不超过 16 KiB 契约上限 -> 写路径经 `require_schema` 检查表就绪后通过 `attach` / `update` 执行 CLOB 写入、upsert 或删除 -> 读路径由 `read` / `read_post_history` 查询正文，并在属主模式尚未建表的旧库遇到 ORA-00942 时平滑返回 `None`。
// 关键不变量：普通帖与群组帖分别通过互斥外键 `post_id` / `group_post_id` 关联；编辑更新若命中 0 行则自动回退插入，传入 `None` 则删除长文记录。

use crate::{
    auth::{login::js_trim, readiness},
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::errors::ApiError,
};
use axum::http::StatusCode;
use serde::Deserialize;
use std::sync::OnceLock;

/// `post-markdown.json` 契约结构，定义长文字节上限及全部命名 SQL。
#[derive(Deserialize)]
struct Contract {
    max_markdown_bytes: usize,
    sql: Sql,
}

/// Markdown 长文相关的插入、查询、更新、删除及表存在性探测 SQL。
#[derive(Deserialize)]
struct Sql {
    insert: String,
    read: String,
    update: String,
    remove: String,
    present: String,
}

/// 懒加载并缓存 `post-markdown.json` 契约配置。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/post-markdown.json"
        ))
        .expect("valid post Markdown contract")
    })
}

/// 构造 Markdown 正文为空白或超出字节上限时的 400 错误。
fn invalid() -> ApiError {
    ApiError::bad_request("markdown 必须为非空正文且不超过 16 KiB")
}

/// 构造 Markdown 特性表尚未就绪时的 50301 服务暂不可用错误。
pub(crate) fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        50301,
        "服务暂不可用，请稍后重试。",
    )
}

/// 构造非普通帖（如回复、转发、引用）尝试写入 Markdown 时的 400 错误。
pub(super) fn not_allowed() -> ApiError {
    ApiError::bad_request("只有普通帖支持 Markdown 长文")
}

/// 校验 Markdown 正文字节长度不超过契约上限（16 KiB）且按 JS 规则裁剪空白后非空。
pub(crate) fn validate(body: &str) -> Result<(), ApiError> {
    if body.len() > contract().max_markdown_bytes || js_trim(body).is_empty() {
        return Err(invalid());
    }
    Ok(())
}

/// 从原始 JSON 字符串字面量反序列化并校验 Markdown 正文。
pub(super) fn parse_raw(raw: &str) -> Result<String, ApiError> {
    let body: String = serde_json::from_str(raw).map_err(|_| invalid())?;
    validate(&body)?;
    Ok(body)
}

/// 从已解析的 `serde_json::Value` 提取并校验 Markdown 正文字符串。
pub(crate) fn parse_value(value: &serde_json::Value) -> Result<String, ApiError> {
    let body = value.as_str().ok_or_else(invalid)?;
    validate(body)?;
    Ok(body.to_owned())
}

/// 在当前事务内检查 `post-markdown` 特性依赖的数据库表与约束是否就绪。
pub(crate) fn require_schema(tx: &impl Transaction) -> Result<(), DbError> {
    let snapshot = readiness::collect_feature_with("post-markdown", |sql, binds| {
        tx.query(sql, binds)?
            .iter()
            .map(|row| serde_json::to_value(row).map_err(|_| DbError::SchemaNotReady))
            .collect()
    })?;
    readiness::validate_feature_snapshot(&snapshot, "post-markdown")
        .map_err(|_| DbError::SchemaNotReady)
}

/// Markdown 长文的归属目标：普通帖子或群组帖子。
#[derive(Clone, Copy)]
pub(crate) enum Source {
    Post(i64),
    GroupPost(i64),
}

/// 在发帖事务内为指定普通帖或群组帖插入一条 Markdown CLOB 记录，严格校验影响行数恰为 1。
pub(crate) fn attach(tx: &impl Transaction, source: Source, markdown: &str) -> Result<(), DbError> {
    let (regular, group) = match source {
        Source::Post(id) => (DbValue::I64(id), DbValue::Null),
        Source::GroupPost(id) => (DbValue::Null, DbValue::I64(id)),
    };
    let binds = BindMap::from([("post_id".into(), regular), ("group_post_id".into(), group)]);
    if tx.execute_clob(&contract().sql.insert, binds, "markdown_body", markdown)? != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

/// 更新或清除普通帖的 Markdown 长文：传入 `Some` 时执行 update-or-insert，传入 `None` 时幂等删除已有记录。
pub(super) fn update(
    tx: &impl Transaction,
    post_id: i64,
    markdown: Option<&str>,
) -> Result<(), DbError> {
    let sql = &contract().sql;
    let binds = BindMap::from([("post_id".into(), DbValue::I64(post_id))]);
    if let Some(markdown) = markdown {
        // 优先尝试更新既有长文；若原帖此前无 Markdown（影响 0 行），自动回退插入新记录。
        match tx.execute_clob(&sql.update, binds, "markdown_body", markdown)? {
            0 => attach(tx, Source::Post(post_id), markdown),
            1 => Ok(()),
            _ => Err(DbError::SchemaNotReady),
        }
    } else {
        // 显式清空长文：影响 0 行（原本即无长文）或 1 行均视为成功。
        match tx.execute(&sql.remove, binds)? {
            0 | 1 => Ok(()),
            _ => Err(DbError::SchemaNotReady),
        }
    }
}

/// 判定当前会话用户是否为当前默认模式属主，用于安全识别未执行迁移的旧库环境。
const OWNER_SCHEMA: &str = "SELECT 1 FROM dual WHERE USER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA')";

/// 读取指定普通帖或群组帖的 Markdown 正文。
/// 当遇到 ORA-00942（表或视图不存在）时，仅在属主模式且确认表尚未创建时兼容返回 `Ok(None)`，否则上报 `SchemaNotReady`。
pub(crate) fn read(tx: &impl Transaction, source: Source) -> Result<Option<String>, DbError> {
    let (id, group) = match source {
        Source::Post(id) => (id, 0),
        Source::GroupPost(id) => (id, 1),
    };
    let sql = &contract().sql;
    let rows = tx.query(
        &sql.read,
        BindMap::from([
            ("post_id".into(), DbValue::I64(id)),
            ("is_group".into(), DbValue::I64(group)),
        ]),
    );
    let rows = match rows {
        Ok(rows) => rows,
        Err(DbError::Oracle(error))
            if error.db_error().is_some_and(|error| error.code() == 942) =>
        {
            // 仅当连接运行在属主模式且表确实不存在时按旧库降级；跨模式缺权限或同义词失效仍视作架构未就绪。
            if !tx.query(OWNER_SCHEMA, BindMap::new())?.is_empty()
                && tx.query(&sql.present, BindMap::new())?.is_empty()
            {
                return Ok(None);
            }
            return Err(DbError::SchemaNotReady);
        }
        Err(error) => return Err(error),
    };
    rows.first()
        .map(|row| {
            row.get("MARKDOWN_BODY")
                .and_then(DbValue::as_str)
                .map(str::to_owned)
                .ok_or(DbError::SchemaNotReady)
        })
        .transpose()
}

/// 批量读取帖子 Markdown 正文的结果枚举，区分正常读取结果与架构未就绪状态。
pub enum History {
    Ready(Vec<Option<String>>),
    Unavailable,
}

/// 按给定帖子 ID 顺序批量读取普通帖的 Markdown 正文，供列表或详情水合复用。
pub(crate) fn read_post_history(
    connection: &oracle::Connection,
    ids: Vec<u64>,
) -> Result<History, DbError> {
    let tx = OracleTx::new(connection);
    match ids
        .into_iter()
        .map(|id| read(&tx, Source::Post(id as i64)))
        .collect()
    {
        Ok(markdown) => Ok(History::Ready(markdown)),
        Err(DbError::SchemaNotReady) => Ok(History::Unavailable),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests;
