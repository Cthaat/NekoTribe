// 帖子草稿（普通帖与群组帖）Oracle 事务存储层。
// 核心流程：所有入口先校验 `post-drafts` 数据库结构就绪；用户写操作通过 `mutate` 加行锁并校验未发布状态后执行增删改、定时、取消定时或立即发布，统一由 `complete` 提交或回滚；后台定时扫描由 `candidates` 拉取到期 ID 批次，再由 `publish_due` / `claim_due` 悲观锁认领并在保存点保护下发布或标记失败原因。
// 关键不变量：已发布草稿不可修改或重新定时（409），但重复调用立即发布幂等返回原草稿回执；`PAYLOAD_JSON` 与列 `GROUP_ID` 归属必须一致；定时发布遇业务拒绝时回滚到保存点并写入 `last_error`，防止后台无限重试。

use super::{
    create_transaction::{self, PostCreation},
    draft_input::{parse_payload, Post},
    markdown,
};
use crate::{
    auth::{readiness, storage_urls::StorageUrlPolicy},
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    group_post_write::{self, Creation, Outcome as GroupOutcome},
    httpx::errors::ApiError,
    moderation::publish_policy,
};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;

pub use super::draft_input::{DraftPayload, ListQuery};

/// `post-drafts.json` 契约配置，定义定时扫描频率、批量上限、列表分页限制、载荷体积上限及命名 SQL 集合。
#[derive(Deserialize)]
pub(super) struct Contract {
    pub(super) sweep_interval_seconds: u64,
    sweep_batch_size: usize,
    pub(super) default_list_limit: usize,
    pub(super) max_list_limit: usize,
    pub(super) max_payload_bytes: usize,
    sql: Sql,
}

/// 草稿功能各步骤对应的命名 SQL 模板集合（由契约 JSON 加载）。
#[derive(Deserialize)]
struct Sql {
    list: String,
    read: String,
    lock_owner: String,
    insert: String,
    edit: String,
    remove: String,
    schedule: String,
    unschedule: String,
    candidates: String,
    lock_due: String,
    published: String,
    failed: String,
}

/// 懒加载并全局缓存 `post-drafts.json` 契约配置。
pub(super) fn contract() -> &'static Contract {
    static SPEC: OnceLock<Contract> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/post-drafts.json"
        ))
        .expect("valid post drafts contract")
    })
}

/// 草稿仓储对外支持的操作类型。
pub enum Operation {
    List(ListQuery),
    Create(DraftPayload),
    Edit(u64, DraftPayload),
    Remove(u64),
    Schedule(u64, String),
    Unschedule(u64),
    Publish(u64),
}

/// 草稿仓储执行结果：成功保存（可附带待派发的发帖通知）或业务规则拒绝错误。
pub enum Outcome {
    Saved(Value, Option<Notice>),
    Rejected(ApiError),
}

/// 草稿成功发布为正式帖子后产出的通知上下文，供 HTTP 层或定时 worker 在事务提交后派发通知。
pub struct Notice {
    pub(super) owner: u64,
    pub(super) post_id: u64,
    pub(super) post: Post,
}

/// 获取新草稿主键的 Oracle 序列查询。
const NEXT_ID: &str = "SELECT seq_post_draft_id.NEXTVAL AS id FROM dual";
/// 定时发布前创建的事务保存点，用于在发布被业务规则拒绝时仅回滚发帖写入并保留失败状态更新。
const SAVEPOINT: &str = "SAVEPOINT draft_publication";
/// 定时发布遇业务拒绝时回滚到保存点的 SQL。
const ROLLBACK_PUBLICATION: &str = "ROLLBACK TO SAVEPOINT draft_publication";
/// JavaScript `Number.MAX_SAFE_INTEGER` 上限，用于校验从 Oracle 读取的各类 ID。
const MAX_ID: i64 = 9_007_199_254_740_991;

/// 构造草稿依赖结构未就绪时的 50301 服务暂不可用错误。
pub(super) fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        50301,
        "服务暂不可用，请稍后重试。",
    )
}

/// 构造草稿不存在或不属于当前操作者的 404 错误。
fn missing() -> ApiError {
    ApiError::not_found("草稿不存在")
}

/// 构造尝试修改已发布草稿时的 409 冲突错误。
fn immutable() -> ApiError {
    ApiError::conflict("草稿已发布")
}

/// 在当前事务内检查 `post-drafts` 所需表、索引与序列是否满足就绪契约。
fn require_schema(tx: &impl Transaction) -> Result<(), DbError> {
    let snapshot = readiness::collect_feature_with("post-drafts", |sql, binds| {
        tx.query(sql, binds)?
            .iter()
            .map(|row| serde_json::to_value(row).map_err(|_| DbError::SchemaNotReady))
            .collect()
    })?;
    readiness::validate_feature_snapshot(&snapshot, "post-drafts")
        .map_err(|_| DbError::SchemaNotReady)
}

/// 构造整数类型 SQL 命名绑定键值对。
fn number(key: &str, id: u64) -> (String, DbValue) {
    (key.into(), DbValue::I64(id as i64))
}

/// 构造文本类型 SQL 命名绑定键值对。
fn text(key: &str, value: impl Into<String>) -> (String, DbValue) {
    (key.into(), DbValue::String(value.into()))
}

/// 将可选正整数 ID 转换为 Oracle 绑定值（`None` 映射为 `DbValue::Null`）。
fn nullable_id(id: Option<u64>) -> DbValue {
    id.map_or(DbValue::Null, |id| DbValue::I64(id as i64))
}

/// 构造以 `(owner_id, draft_id)` 联合定位草稿的绑定参数映射，防止越权访问他人草稿。
fn draft_key(owner: u64, id: u64) -> BindMap {
    BindMap::from([number("owner_id", owner), number("draft_id", id)])
}

/// 从查询结果行安全提取 JS 安全正整数范围内的 ID 列。
fn row_id(row: &DbRow, key: &str) -> Result<u64, DbError> {
    row.get(key)
        .and_then(DbValue::as_i64)
        .filter(|id| (1..=MAX_ID).contains(id))
        .map(|id| id as u64)
        .ok_or_else(|| DbError::ExpectedNumber(key.into()))
}

/// 从查询结果行提取可选字符串字段。
fn row_str<'a>(row: &'a DbRow, key: &str) -> Option<&'a str> {
    row.get(key).and_then(DbValue::as_str)
}

/// 解析草稿行中的 `PAYLOAD_JSON` 并核对其 `group_id` 与表列 `GROUP_ID` 一致，防止脏数据越界发布。
fn stored_payload(row: &DbRow) -> Result<DraftPayload, DbError> {
    let raw = row_str(row, "PAYLOAD_JSON").ok_or(DbError::SchemaNotReady)?;
    let payload = parse_payload(raw.as_bytes()).map_err(|_| DbError::SchemaNotReady)?;
    let stored_group = match row.get("GROUP_ID") {
        None | Some(DbValue::Null) => None,
        _ => Some(row_id(row, "GROUP_ID")?),
    };
    if payload.group_id() != stored_group {
        return Err(DbError::SchemaNotReady);
    }
    Ok(payload)
}

/// 将数据库草稿行序列化为面向前端的草稿 DTO JSON 对象。
fn dto(row: &DbRow) -> Result<Value, DbError> {
    let payload = stored_payload(row)?;
    let published = match row.get("PUBLISHED_POST_ID") {
        None | Some(DbValue::Null) => None,
        _ => Some(row_id(row, "PUBLISHED_POST_ID")?),
    };
    Ok(json!({
        "draft_id": row_id(row, "DRAFT_ID")?, "payload": payload,
        "status": row_str(row, "STATUS").ok_or(DbError::SchemaNotReady)?,
        "scheduled_at": row_str(row, "SCHEDULED_AT"), "published_post_id": published,
        "last_error": row_str(row, "LAST_ERROR"), "updated_at": row_str(row, "UPDATED_AT").ok_or(DbError::SchemaNotReady)?,
    }))
}

/// 在写操作完成后按 `(owner, id)` 回读最新草稿状态作为接口回执。
fn receipt(tx: &impl Transaction, owner: u64, id: u64) -> Result<Value, DbError> {
    let rows = tx.query(&contract().sql.read, draft_key(owner, id))?;
    dto(rows.first().ok_or(DbError::SchemaNotReady)?)
}

/// 将校验通过的草稿载荷序列化为 JSON 并通过 CLOB 绑定写入数据库，同时同步冗余列 `group_id`。
fn write_payload(
    tx: &impl Transaction,
    owner: u64,
    id: u64,
    payload: DraftPayload,
    sql: &str,
) -> Result<(), DbError> {
    let group_id = payload.group_id();
    let serialized = serde_json::to_string(&payload).map_err(|_| DbError::SchemaNotReady)?;
    if serialized.len() > contract().max_payload_bytes {
        return Err(DbError::SchemaNotReady);
    }
    let mut binds = draft_key(owner, id);
    binds.insert("group_id".into(), nullable_id(group_id));
    if tx.execute_clob(sql, binds, "payload_json", &serialized)? != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

/// 执行草稿游标分页查询：多取 1 条以精确判定是否存在下一页，并将末条 `draft_id` 作为 `next_before_id`。
fn list(tx: &impl Transaction, owner: u64, query: ListQuery) -> Result<Outcome, DbError> {
    let rows = tx.query(
        &contract().sql.list,
        BindMap::from([
            number("owner_id", owner),
            number("fetch_limit", query.limit as u64 + 1),
            ("before_id".into(), nullable_id(query.before_id)),
            ("group_scope".into(), nullable_id(query.group_scope)),
        ]),
    )?;
    let items = rows
        .iter()
        .take(query.limit)
        .map(dto)
        .collect::<Result<Vec<_>, _>>()?;
    let next = if rows.len() > query.limit {
        items.last().and_then(|item| item["draft_id"].as_u64())
    } else {
        None
    };
    Ok(Outcome::Saved(
        json!({ "items": items, "next_before_id": next }),
        None,
    ))
}

/// 面向 HTTP 层的草稿操作总入口：校验 schema 就绪、区分只读列表与事务写操作并收尾提交/回滚。
pub(crate) fn execute(
    connection: &oracle::Connection,
    owner: u64,
    operation: Operation,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let tx = OracleTx::new(connection);
    if require_schema(&tx).is_err() {
        return Ok(Outcome::Rejected(unavailable()));
    }
    if let Operation::List(query) = operation {
        return list(&tx, owner, query);
    }
    let outcome = mutate(&tx, owner, operation, storage, |sql, id, payload| {
        write_payload(&tx, owner, id, payload, sql)
    });
    complete(&tx, outcome)
}

/// 事务收尾器：仅当业务返回 `Outcome::Saved` 时提交，提交出错或业务拒绝/底层错误均强制回滚。
fn complete(tx: &impl Transaction, outcome: Result<Outcome, DbError>) -> Result<Outcome, DbError> {
    match outcome {
        Ok(saved @ Outcome::Saved(..)) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(saved)
        }
        result => {
            tx.rollback()?;
            result
        }
    }
}

/// 草稿写操作核心状态机：处理新建、直接删除以及加行锁后的编辑、定时、取消定时与立即发布。
fn mutate(
    tx: &impl Transaction,
    owner: u64,
    operation: Operation,
    storage: &StorageUrlPolicy,
    persist: impl FnOnce(&str, u64, DraftPayload) -> Result<(), DbError>,
) -> Result<Outcome, DbError> {
    let sql = &contract().sql;
    let id = match operation {
        Operation::Create(payload) => {
            // 新建草稿无需先加行锁，从序列取号后直接插入并回读回执。
            let rows = tx.query(NEXT_ID, BindMap::new())?;
            let id = row_id(rows.first().ok_or(DbError::SchemaNotReady)?, "ID")?;
            persist(&sql.insert, id, payload)?;
            return Ok(Outcome::Saved(receipt(tx, owner, id)?, None));
        }
        Operation::Remove(id) => {
            // 删除操作直接按 `(owner_id, draft_id)` 执行条件删除，影响 0 行表示不存在或无权操作。
            return match tx.execute(&sql.remove, draft_key(owner, id))? {
                0 => Ok(Outcome::Rejected(missing())),
                1 => Ok(Outcome::Saved(Value::Null, None)),
                _ => Err(DbError::SchemaNotReady),
            };
        }
        Operation::Edit(id, _)
        | Operation::Schedule(id, _)
        | Operation::Unschedule(id)
        | Operation::Publish(id) => id,
        Operation::List(_) => return Err(DbError::SchemaNotReady),
    };
    // 对已有草稿先加所有者行锁，防止并发编辑、定时与后台发布产生竞态。
    let rows = tx.query(&sql.lock_owner, draft_key(owner, id))?;
    let Some(row) = rows.first() else {
        return Ok(Outcome::Rejected(missing()));
    };
    // 已发布草稿对 Publish 保持幂等返回现有回执，对其余写操作返回 409 冲突。
    if row_str(row, "STATUS") == Some("published") {
        return if matches!(operation, Operation::Publish(_)) {
            Ok(Outcome::Saved(dto(row)?, None))
        } else {
            Ok(Outcome::Rejected(immutable()))
        };
    }
    match operation {
        Operation::Edit(_, payload) => persist(&sql.edit, id, payload)?,
        Operation::Unschedule(_) => write_one(tx, &sql.unschedule, draft_key(owner, id))?,
        Operation::Schedule(_, scheduled_at) => {
            // 定时前提前校验草稿可发布性、投票截止时间晚于定时时间、发帖权限及扩展特性表就绪状态。
            let post = match stored_payload(row)?.post() {
                Ok(post) => post,
                Err(error) => return Ok(Outcome::Rejected(error)),
            };
            if post
                .poll()
                .is_some_and(|poll| poll.cutoff() <= scheduled_at.as_str())
            {
                return Ok(Outcome::Rejected(ApiError::bad_request(
                    "投票截止时间必须晚于定时发布时间",
                )));
            }
            if let Some(error) = check_permission(tx, owner, &post)? {
                return Ok(Outcome::Rejected(error));
            }
            if post.poll().is_some() && super::polls::require_schema(tx).is_err() {
                return Ok(Outcome::Rejected(unavailable()));
            }
            if post.has_markdown() && markdown::require_schema(tx).is_err() {
                return Ok(Outcome::Rejected(markdown::unavailable()));
            }
            let mut binds = draft_key(owner, id);
            binds.extend([text("scheduled_at", scheduled_at)]);
            // SQL 条件内校验 `scheduled_at` 晚于数据库当前时间；更新 0 行说明定时时间已过。
            match tx.execute(&sql.schedule, binds)? {
                0 => {
                    return Ok(Outcome::Rejected(ApiError::bad_request(
                        "定时发布时间必须晚于当前时间",
                    )))
                }
                1 => {}
                _ => return Err(DbError::SchemaNotReady),
            }
        }
        Operation::Publish(_) => {
            return publish_locked(tx, owner, id, row, false, |post| {
                publish_post(tx, owner, post, storage)
            })
        }
        _ => return Err(DbError::SchemaNotReady),
    }
    Ok(Outcome::Saved(receipt(tx, owner, id)?, None))
}

/// 构造账号受发帖风控限制时的 403 错误。
fn account_forbidden() -> ApiError {
    ApiError::forbidden(publish_policy::message())
}

/// 将群组发帖写路径的领域拒绝原因映射为对外 HTTP `ApiError`。
fn group_error(outcome: GroupOutcome) -> Result<ApiError, DbError> {
    match outcome {
        GroupOutcome::MissingGroup => Ok(ApiError::not_found("群组不存在")),
        GroupOutcome::Forbidden(message) => Ok(ApiError::unprocessable(message)),
        GroupOutcome::PublishForbidden => Ok(account_forbidden()),
        GroupOutcome::MissingMedia => Ok(ApiError::bad_request("群组附件不存在或已删除")),
        GroupOutcome::InvalidMedia => Ok(ApiError::bad_request("media_urls 参数错误")),
        GroupOutcome::PollUnavailable => Ok(unavailable()),
        GroupOutcome::PollCutoff => Ok(ApiError::bad_request("投票截止时间必须晚于当前时间")),
        GroupOutcome::MarkdownUnavailable => Ok(markdown::unavailable()),
        _ => Err(DbError::SchemaNotReady),
    }
}

/// 校验草稿所有者当前是否具备发布该普通帖或群组帖（含公告权限）的资格。
fn check_permission(
    tx: &impl Transaction,
    owner: u64,
    post: &Post,
) -> Result<Option<ApiError>, DbError> {
    match post {
        Post::Regular(_) => {
            Ok(
                (!publish_policy::allowed(owner as i64, |sql, binds| tx.query(sql, binds))?)
                    .then(account_forbidden),
            )
        }
        Post::Group { group, input } => group_post_write::check_create_permissions(
            tx,
            owner as i64,
            *group as i64,
            input.announcement,
        )?
        .map(group_error)
        .transpose(),
    }
}

/// 在当前草稿事务内执行实际发帖（分派普通帖或群组帖写入），将领域结果统一转为 `Result<u64, ApiError>`。
fn publish_post(
    tx: &impl Transaction,
    owner: u64,
    post: &Post,
    storage: &StorageUrlPolicy,
) -> Result<Result<u64, ApiError>, DbError> {
    let outcome = match post {
        Post::Regular(input) => {
            match create_transaction::create_in_transaction(tx, owner, input)? {
                PostCreation::Created(post) => Ok(post),
                PostCreation::ContentEmpty => Err(ApiError::bad_request("content 不能为空")),
                PostCreation::MediaUnavailable => Err(ApiError::bad_request("媒体不存在或不可用")),
                PostCreation::ReferenceUnavailable => Err(ApiError::not_found("帖子不存在")),
                PostCreation::Invalid => Err(ApiError::bad_request("草稿内容参数错误")),
                PostCreation::PublishForbidden => Err(account_forbidden()),
                PostCreation::PollUnavailable => Err(unavailable()),
                PostCreation::MarkdownUnavailable => Err(markdown::unavailable()),
                PostCreation::PollCutoff => {
                    Err(ApiError::bad_request("投票截止时间必须晚于当前时间"))
                }
            }
        }
        Post::Group { group, input } => match group_post_write::create_in_transaction(
            tx,
            owner as i64,
            *group as i64,
            input.clone(),
            storage,
        )? {
            Creation::Created(post) => Ok(post as u64),
            Creation::Rejected(reason) => Err(group_error(reason)?),
        },
    };
    Ok(outcome)
}

/// 在已锁定草稿行的事务中执行发布流转：
/// - 发布成功：更新草稿状态为 `published` 并绑定 `published_post_id`，返回回执与待派发 `Notice`；
/// - 发布遇业务拒绝：手动发布（`due == false`）直接返回错误并由外层回滚；后台定时发布（`due == true`）仅对永久性内容/权限拒绝回滚至 `SAVEPOINT` 并写入失败原因 `failed`，临时性 5xx 错误则直接回滚等待下次重试。
fn publish_locked(
    tx: &impl Transaction,
    owner: u64,
    id: u64,
    row: &DbRow,
    due: bool,
    publish: impl FnOnce(&Post) -> Result<Result<u64, ApiError>, DbError>,
) -> Result<Outcome, DbError> {
    if due {
        tx.execute(SAVEPOINT, BindMap::new())?;
    }
    let publication = match stored_payload(row)?.post() {
        Ok(post) => publish(&post)?.map(|post_id| Notice {
            owner,
            post_id,
            post,
        }),
        Err(error) => Err(error),
    };
    match publication {
        Ok(notice) => {
            let mut binds = draft_key(owner, id);
            binds.extend([number("post_id", notice.post_id)]);
            write_one(tx, &contract().sql.published, binds)?;
            Ok(Outcome::Saved(receipt(tx, owner, id)?, Some(notice)))
        }
        Err(error) => {
            // 将可确定性归因的 4xx 拒绝映射为持久化失败码；503 等瞬时故障直接透传拒绝，不标为永久失败。
            let reason = match error.status() {
                StatusCode::BAD_REQUEST => "content_unavailable",
                StatusCode::FORBIDDEN
                | StatusCode::NOT_FOUND
                | StatusCode::UNPROCESSABLE_ENTITY => "permission_denied",
                _ => return Ok(Outcome::Rejected(error)),
            };
            if !due {
                return Ok(Outcome::Rejected(error));
            }
            // 定时发布失败时先回滚子发帖写入，再将草稿记录更新为失败状态并提交，防止重复空转。
            tx.execute(ROLLBACK_PUBLICATION, BindMap::new())?;
            let mut binds = draft_key(owner, id);
            binds.extend([text("reason", reason)]);
            write_one(tx, &contract().sql.failed, binds)?;
            Ok(Outcome::Saved(Value::Null, None))
        }
    }
}

/// 供后台定时 worker 扫描本轮到期可发布的草稿 ID 批次（受 `sweep_batch_size` 限制）；schema 未就绪时静默返回空集。
pub(super) fn candidates(connection: &oracle::Connection) -> Result<Vec<u64>, DbError> {
    let tx = OracleTx::new(connection);
    if require_schema(&tx).is_err() {
        return Ok(Vec::new());
    }
    tx.query(&contract().sql.candidates, BindMap::new())?
        .iter()
        .take(contract().sweep_batch_size)
        .map(|row| row_id(row, "DRAFT_ID"))
        .collect()
}

/// 后台定时 worker 单条草稿到期发布入口，在独立 Oracle 事务中认领并尝试发布指定草稿。
pub(super) fn publish_due(
    connection: &oracle::Connection,
    id: u64,
    storage: &StorageUrlPolicy,
) -> Result<Option<Notice>, DbError> {
    let tx = OracleTx::new(connection);
    claim_due(&tx, id, |owner, post| {
        publish_post(&tx, owner, post, storage)
    })
}

/// 通过 `lock_due` 悲观锁定仍处于到期未发布状态的草稿并执行发布，避免多实例并发重复发布。
fn claim_due(
    tx: &impl Transaction,
    id: u64,
    publish: impl FnOnce(u64, &Post) -> Result<Result<u64, ApiError>, DbError>,
) -> Result<Option<Notice>, DbError> {
    let outcome = (|| {
        let rows = tx.query(
            &contract().sql.lock_due,
            BindMap::from([number("draft_id", id)]),
        )?;
        // 若已被其他实例认领、取消定时或尚未到期，则无操作退出。
        let Some(row) = rows.first() else {
            return Ok(Outcome::Saved(Value::Null, None));
        };
        let owner = row_id(row, "OWNER_ID")?;
        publish_locked(tx, owner, id, row, true, |post| publish(owner, post))
    })();
    match complete(tx, outcome)? {
        Outcome::Saved(_, notice) => Ok(notice),
        Outcome::Rejected(_) => Ok(None),
    }
}

#[cfg(test)]
mod tests;
