// 个人主页置顶帖（Profile Pinned Post）模块。
// 提供读取任意用户主页置顶帖、设置及清除本人置顶帖的 HTTP 路由与 Oracle 事务实现；
// 通过 `readiness` 数据库特性快照守卫实现未迁移环境优雅降级（50301），并在读取时联动水合帖子详情。

use crate::{
    auth::{readiness, sessions::NativeState},
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::{errors::ApiError, response::V2Response},
    posts::{
        bookmark::{interaction_actor, interaction_identity},
        detail::hydrate_post,
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;

/// JS 安全正整数上限（`2^53 - 1`），用于校验路径及请求体中的用户/帖子 ID。
const MAX_ID: u64 = 9_007_199_254_740_991;

/// 置顶帖契约根结构，封装数据库命名 SQL 集合。
#[derive(Deserialize)]
struct Contract {
    sql: Sql,
}

/// 置顶帖业务所需的全部契约 SQL：账号存在校验、帖子置顶资格校验、读取、写入与移除。
#[derive(Deserialize)]
struct Sql {
    owner: String,
    eligible: String,
    read: String,
    write: String,
    remove: String,
}

/// 懒加载并缓存 `profile-pinned-post.json` 契约 SQL。
fn sql() -> &'static Sql {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    &CONTRACT
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../contracts/requirements/profile-pinned-post.json"
            ))
            .expect("valid profile pinned post contract")
        })
        .sql
}

/// 主页置顶帖仓储操作枚举。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    /// 读取指定主页用户当前的置顶帖子 ID（结合当前查看者权限过滤）。
    Read(u64),
    /// 将指定 `post_id` 设为当前登录用户的置顶帖。
    Set(u64),
    /// 取消当前登录用户的置顶帖（幂等）。
    Clear,
}

/// 主页置顶帖操作结果枚举。
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// 查询到的置顶帖子 ID（无置顶或不可见时为 `None`）。
    Read(Option<u64>),
    /// 置顶设置成功，返回置顶的 `post_id`。
    Set(u64),
    /// 置顶已清除。
    Cleared,
    /// 操作者账号记录不存在。
    MissingOwner,
    /// 目标帖子不存在、非本人发帖或不符合置顶条件。
    Ineligible,
    /// 数据库尚不具备 `profile-pinned-post` 特性所需表结构，触发 50301 降级。
    Unavailable,
}

/// 构造 `i64` 命名绑定参数键值对的简写辅助函数。
fn number(key: &str, value: u64) -> (String, DbValue) {
    (key.to_owned(), DbValue::I64(value as i64))
}

/// 在 Oracle 连接上执行置顶帖操作。
/// 先检查 `profile-pinned-post` 特性库表就绪快照，未就绪时直接返回 `Unavailable` 避免抛出 500。
pub(crate) fn execute(
    connection: &oracle::Connection,
    actor: u64,
    operation: Operation,
) -> Result<Outcome, DbError> {
    let ready = readiness::collect_profile_pin_snapshot(connection).and_then(|snapshot| {
        readiness::validate_feature_snapshot(&snapshot, "profile-pinned-post")
            .map_err(|_| DbError::SchemaNotReady)
    });
    if ready.is_err() {
        return Ok(Outcome::Unavailable);
    }
    run(&OracleTx::new(connection), actor, operation)
}

/// 基于抽象 `Transaction` 执行读或带事务边界的写操作。
/// 读路径免提交直接返回校验后的 `POST_ID`；写路径仅在 `Set`/`Cleared` 时提交（提交失败兜底回滚）。
fn run(tx: &impl Transaction, actor: u64, operation: Operation) -> Result<Outcome, DbError> {
    if let Operation::Read(profile) = operation {
        let binds = BindMap::from([number("profile_id", profile), number("viewer_id", actor)]);
        let rows = tx.query(&sql().read, binds)?;
        let post = rows
            .first()
            .map(|row| {
                row.get("POST_ID")
                    .and_then(DbValue::as_i64)
                    .and_then(|id| u64::try_from(id).ok())
                    .filter(|id| (1..=MAX_ID).contains(id))
                    .ok_or_else(|| DbError::ExpectedNumber("POST_ID".into()))
            })
            .transpose()?;
        return Ok(Outcome::Read(post));
    }
    let result = write(tx, actor, operation);
    match result {
        Ok(outcome @ (Outcome::Set(_) | Outcome::Cleared)) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(outcome)
        }
        result => {
            tx.rollback()?;
            result
        }
    }
}

/// 置顶帖写入内核：先核验操作者账号存在，再按 `Set`（资格校验 + 单行 upsert）或 `Clear`（幂等删除 0/1 行）落库。
fn write(tx: &impl Transaction, actor: u64, operation: Operation) -> Result<Outcome, DbError> {
    let sql = sql();
    let mut binds = BindMap::from([number("user_id", actor)]);
    if tx.query(&sql.owner, binds.clone())?.is_empty() {
        return Ok(Outcome::MissingOwner);
    }
    match operation {
        Operation::Set(id) => {
            binds.extend([number("post_id", id)]);
            if tx.query(&sql.eligible, binds.clone())?.is_empty() {
                return Ok(Outcome::Ineligible);
            }
            crate::chat_message_send::write_one(tx, &sql.write, binds)?;
            Ok(Outcome::Set(id))
        }
        Operation::Clear => match tx.execute(&sql.remove, binds)? {
            0 | 1 => Ok(Outcome::Cleared),
            _ => Err(DbError::SchemaNotReady),
        },
        Operation::Read(_) => Err(DbError::SchemaNotReady),
    }
}

/// 挂载主页置顶帖相关子路由，供主路由树合并。
pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route("/api/v2/users/{id}/pinned-post", get(get_pin))
        .route(
            "/api/v2/users/me/pinned-post",
            put(set_pin).delete(clear_pin),
        )
}

/// 严格解析设置置顶的 JSON 请求体：禁止多余字段，要求 `post_id` 为 `1..=MAX_ID` 范围内的整数数值。
fn parse_post(raw: &[u8]) -> Result<u64, ApiError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Payload {
        post_id: f64,
    }

    let invalid = || ApiError::bad_request("post_id 参数错误");
    let Payload { post_id } = serde_json::from_slice(raw).map_err(|_| invalid())?;
    if !(1.0..=MAX_ID as f64).contains(&post_id) || post_id.fract() != 0.0 {
        return Err(invalid());
    }
    Ok(post_id as u64)
}

/// 读取指定用户置顶帖处理器（`GET /api/v2/users/{id}/pinned-post`）。
async fn get_pin(
    State(state): State<NativeState>,
    Path(profile): Path<String>,
    headers: HeaderMap,
) -> Response {
    private(
        async {
            let (viewer, profile) = interaction_identity(&state, &profile, &headers).await?;
            respond(&state, viewer, Operation::Read(profile)).await
        }
        .await,
    )
}

/// 设置本人主页置顶帖处理器（`PUT /api/v2/users/me/pinned-post`）。
async fn set_pin(State(state): State<NativeState>, headers: HeaderMap, body: Body) -> Response {
    private(
        async {
            let actor = interaction_actor(&state, &headers).await?;
            let raw = to_bytes(body, 1 << 20)
                .await
                .map_err(|_| ApiError::bad_request("post_id 参数错误"))?;
            respond(&state, actor, Operation::Set(parse_post(&raw)?)).await
        }
        .await,
    )
}

/// 取消本人主页置顶帖处理器（`DELETE /api/v2/users/me/pinned-post`）。
async fn clear_pin(State(state): State<NativeState>, headers: HeaderMap) -> Response {
    private(
        async {
            let actor = interaction_actor(&state, &headers).await?;
            respond(&state, actor, Operation::Clear).await
        }
        .await,
    )
}

/// 为置顶帖接口统一附加 `Cache-Control: private, no-store` 响应头。
fn private(result: Result<Json<V2Response<Value>>, ApiError>) -> Response {
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 调用仓储执行置顶操作并统一映射 `Outcome` 到 V2 响应或对应 HTTP 错误码（含 50301 服务暂不可用）。
async fn respond(
    state: &NativeState,
    actor: u64,
    operation: Operation,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let outcome = state
        .repository
        .profile_pin(actor, operation)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    let response = match outcome {
        Outcome::Read(post) => {
            let post = match post {
                Some(id) => read_hydrated(state, actor, id).await?,
                None => None,
            };
            V2Response::ok(json!({ "post": post }))
        }
        Outcome::Set(id) => V2Response::ok_with_message(json!({ "post_id": id }), "post pinned"),
        Outcome::Cleared => V2Response::ok_with_message(Value::Null, "post unpinned"),
        Outcome::MissingOwner => return Err(ApiError::not_found("账号不存在")),
        Outcome::Ineligible => return Err(ApiError::not_found("帖子不存在")),
        Outcome::Unavailable => {
            return Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                50301,
                "服务暂不可用，请稍后重试。",
            ))
        }
    };
    Ok(Json(response))
}

/// 按查看者权限读取并水合置顶帖完整视图。
/// 若置顶帖在并发窗口中被删除或对当前查看者不可见（404），平滑降级为 `Ok(None)` 而非阻断主页加载。
async fn read_hydrated(
    state: &NativeState,
    actor: u64,
    id: u64,
) -> Result<Option<Value>, ApiError> {
    let post = state
        .repository
        .read_visible_post(Some(actor), id)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    let Some(post) = post else {
        return Ok(None);
    };
    match hydrate_post(state, Some(actor), post).await {
        Ok(post) => Ok(Some(post)),
        Err(error) if error.status() == StatusCode::NOT_FOUND => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests;
