// 推荐系统用户反馈写入与契约 SQL 管理模块。
// 职责：加载推荐反馈契约（合法动作、目标校验 SQL、写库及信息流过滤/排序语句），
// 提供 HTTP 反馈提交入口（`write`）与 Oracle 事务持久化实现（`persist`）。
// 关键不变量：同时兼容旧版帖子反馈载荷与新版通用资源反馈载荷，拒绝未知键、非法 ID 及超长/含 NUL 原因；
// 事务仅在明确返回 `FeedbackOutcome::Saved` 时提交，其余分支（缺表、账号失效、目标缺失或 DB 异常）一律回滚。

use crate::{
    auth::{
        login::{js_trim, request_body},
        sessions::NativeState,
    },
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    httpx::errors::ApiError,
    posts::bookmark::interaction_actor,
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{header::CACHE_CONTROL, HeaderValue, Request, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::OnceLock};

/// 从推荐反馈契约 JSON 加载的规则与 SQL 集合，兼供推荐信息流读取过滤/排序条件。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FeedbackSql {
    actions: Vec<String>,
    targets: HashMap<String, String>,
    pub schema: String,
    lock_actor: String,
    save: String,
    pub feed_filter: String,
    pub feed_order: String,
}

/// 惰性加载并缓存进程级推荐反馈契约单例。
pub(crate) fn feedback_sql() -> &'static FeedbackSql {
    static SQL: OnceLock<FeedbackSql> = OnceLock::new();
    SQL.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../contracts/requirements/recommendation-feedback.json"
        ))
        .expect("valid recommendation feedback SQL")
    })
}

/// 归一化后的推荐反馈输入参数（由旧版或新版 JSON 请求体解析得出）。
#[derive(Debug)]
pub struct FeedbackInput {
    pub resource_type: String,
    pub resource_id: i64,
    pub action: String,
    pub reason: String,
}

/// 推荐反馈落库结果枚举，由 HTTP 处理器映射为 200 / 404 / 403 / 503 状态码。
#[derive(PartialEq, Eq)]
pub enum FeedbackOutcome {
    Saved,
    Missing,
    SchemaUnavailable,
    ActorUnavailable,
}

/// 解析并严格校验推荐反馈请求体。
/// 兼容旧版 `{post_id, feedback, reason}`（隐式映射为 `resource_type = "post"`）与新版通用载荷；
/// 拒绝混用未知键、非安全整数 ID、契约外动作/资源类型以及超 500 字节或包含 `\0` 的原因文本。
fn parse(value: &Value) -> Option<FeedbackInput> {
    let body = value.as_object()?;
    // 只要出现旧版字段即按旧版白名单解析，防止新旧字段混传绕过键校验。
    let legacy = body.contains_key("post_id") || body.contains_key("feedback");
    let (keys, kind, id, action): (&[&str], &str, &Value, &Value) = if legacy {
        (
            &["post_id", "feedback", "reason"],
            "post",
            body.get("post_id")?,
            body.get("feedback")?,
        )
    } else {
        (
            &["resource_type", "resource_id", "action", "reason"],
            body.get("resource_type")?.as_str()?,
            body.get("resource_id")?,
            body.get("action")?,
        )
    };
    let id = id
        .as_f64()
        .filter(|id| id.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(id))?;
    let action = action.as_str()?;
    if body.keys().any(|key| !keys.contains(&key.as_str()))
        || !feedback_sql().targets.contains_key(kind)
        || !feedback_sql().actions.iter().any(|a| a == action)
    {
        return None;
    }
    let reason = match body.get("reason") {
        Some(value) => js_trim(value.as_str()?),
        None => "",
    };
    if reason.len() > 500 || reason.contains('\0') {
        return None;
    }
    Some(FeedbackInput {
        resource_type: kind.into(),
        resource_id: id as i64,
        action: action.into(),
        reason: reason.into(),
    })
}

/// 在单个 Oracle 事务内持久化推荐反馈：
/// 1) 探测反馈表 schema 就绪；2) 行锁校验活跃操作者；3) 按资源类型校验目标存在性与可见性；
/// 4) 执行 upsert/save 并断言影响行数恰好为 1，仅 `Saved` 时提交事务否则回滚。
pub(crate) fn persist(
    connection: &oracle::Connection,
    actor: u64,
    input: FeedbackInput,
) -> Result<FeedbackOutcome, DbError> {
    let sql = feedback_sql();
    // 若数据库尚未完成反馈表迁移，直接返回 SchemaUnavailable 以输出 503 降级响应。
    if query(connection, &sql.schema, BindMap::new())?.is_empty() {
        return Ok(FeedbackOutcome::SchemaUnavailable);
    }
    let tx = OracleTx::new(connection);
    let result = (|| {
        let actor_id = DbValue::I64(actor as i64);
        let resource_id = DbValue::I64(input.resource_id);
        let actor_binds = BindMap::from([("actor_id".into(), actor_id.clone())]);
        // 锁定并核验操作者账号当前仍处于可用状态，避免并发封禁/注销期间写入脏反馈。
        if query(connection, &sql.lock_actor, actor_binds.clone())?.is_empty() {
            return Ok(FeedbackOutcome::ActorUnavailable);
        }
        let mut target = BindMap::from([("resource_id".into(), resource_id.clone())]);
        // 除全局公开的 tag 外，其余资源目标校验均需传入 actor_id 以执行拉黑/权限等可见性过滤。
        if input.resource_type != "tag" {
            target.extend(actor_binds.clone());
        }
        let statement = sql
            .targets
            .get(&input.resource_type)
            .ok_or(DbError::SchemaNotReady)?;
        if query(connection, statement, target)?.is_empty() {
            return Ok(FeedbackOutcome::Missing);
        }
        let mut binds = actor_binds;
        binds.extend([
            ("resource_id".into(), resource_id),
            ("resource_type".into(), DbValue::String(input.resource_type)),
            ("action".into(), DbValue::String(input.action)),
            (
                "reason".into(),
                DbValue::from_option_string((!input.reason.is_empty()).then_some(input.reason)),
            ),
        ]);
        if tx.execute(&sql.save, binds)?.rows_affected != 1 {
            return Err(DbError::SchemaNotReady);
        }
        Ok(FeedbackOutcome::Saved)
    })();
    if matches!(result, Ok(FeedbackOutcome::Saved)) {
        tx.commit()?;
    } else {
        tx.rollback()?;
    }
    result
}

/// 推荐反馈提交 HTTP 处理器：完成交互身份鉴权、1 MiB 请求体解析、落库与错误码映射，
/// 并为所有响应附加 `Cache-Control: private, no-store`。
pub(crate) async fn write(State(state): State<NativeState>, request: Request<Body>) -> Response {
    let result: Result<Json<Value>, ApiError> = async {
        let (parts, body) = request.into_parts();
        let actor = interaction_actor(&state, &parts.headers).await?;
        let body = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
        let input = parse(&request_body(&parts.headers, &body)?)
            .ok_or_else(|| ApiError::bad_request("推荐反馈参数错误"))?;
        match state
            .repository
            .write_recommendation_feedback(actor, input)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            FeedbackOutcome::Saved => Ok(Json(
                json!({"code":200,"message":"success","data":{"accepted":true},"meta":null}),
            )),
            FeedbackOutcome::Missing => Err(ApiError::not_found("反馈目标不存在")),
            FeedbackOutcome::ActorUnavailable => Err(ApiError::forbidden("账号不可用")),
            FeedbackOutcome::SchemaUnavailable => Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                50301,
                "服务暂不可用，请稍后重试。",
            )),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
