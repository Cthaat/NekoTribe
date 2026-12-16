// 群组管理辅助模块：负责群成员个人通知偏好的读取/修改，以及面向群管理层的审计日志分页查询。
// 核心流程：偏好修改在群组行锁保护下执行 `MERGE` 并回读验证；审计日志通过单条 CTE 同时核验群组存在性与管理角色权限，
// 并在单次请求内缓存操作者/目标用户公开资料以减少重复查询。
// 关键不变量：审计日志仅限 `owner`/`admin`/`moderator` 活跃成员访问；通知偏好缺省视为开启；所有响应禁用缓存。

use crate::{
    auth::{
        session_list::{session_pagination, SessionPage},
        session_repository::{nullable_text, profile_date, row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    group_content::user,
    group_post_write::{number, LOCK},
    httpx::errors::ApiError,
};
use axum::{
    body::{to_bytes, Body},
    extract::{OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use std::collections::{hash_map::Entry, HashMap};

/// 群组管理端支持的操作类型：读/写个人通知偏好及分页查看审计日志。
#[derive(Clone, Copy)]
pub enum Operation {
    ReadPreference,
    WritePreference(bool),
    Audit(SessionPage),
}

/// 群组管理查询或写入的数据库层执行结果。
pub enum Outcome {
    Preference(Value),
    Audit(Vec<Value>, i64),
    MissingGroup,
    Forbidden(&'static str),
}

/// 查询活跃群组、当前用户活跃成员资格及其通知偏好（未显式配置时默认开启 `1`）。
const PREFERENCE: &str =
    "SELECT g.group_id, m.user_id AS member_id, COALESCE(p.is_enabled,1) AS is_enabled,
  p.updated_at
FROM n_groups g
LEFT JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:user_id AND m.status='active'
LEFT JOIN n_group_notification_preferences p ON p.group_id=g.group_id AND p.user_id=m.user_id
WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0";
/// 以 `(user_id, group_id)` 为键幂等更新或插入群组通知偏好。
const MERGE: &str = "MERGE INTO n_group_notification_preferences p
USING (SELECT :user_id AS user_id,:group_id AS group_id,:is_enabled AS is_enabled FROM dual) src
ON (p.user_id=src.user_id AND p.group_id=src.group_id)
WHEN MATCHED THEN UPDATE SET p.is_enabled=src.is_enabled,p.updated_at=SYSTIMESTAMP
WHEN NOT MATCHED THEN INSERT (user_id,group_id,is_enabled) VALUES (src.user_id,src.group_id,src.is_enabled)";
/// 通过 CTE 一次性返回群组存在性、当前用户管理权限、审计日志总数及指定分页区间的日志记录。
const AUDIT: &str = "WITH active_group AS (
  SELECT group_id FROM n_groups WHERE group_id=:group_id AND is_active=1 AND is_deleted=0
), allowed_group AS (
  SELECT g.group_id FROM active_group g
  JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:user_id
  WHERE m.status='active' AND m.role IN ('owner','admin','moderator')
), ranked AS (
  SELECT l.log_id,l.group_id,l.actor_id,l.target_user_id,l.target_post_id,l.target_comment_id,l.action,l.details,l.ip_address,l.created_at,
    ROW_NUMBER() OVER (ORDER BY l.created_at DESC,l.log_id DESC) AS rn
  FROM allowed_group g JOIN n_group_audit_logs l ON l.group_id=g.group_id
)
SELECT (SELECT COUNT(*) FROM active_group) AS group_exists,
  (SELECT COUNT(*) FROM allowed_group) AS scope_allowed,t.total,
  r.log_id,r.group_id,r.actor_id,r.target_user_id,r.target_post_id,r.target_comment_id,r.action,r.details,r.ip_address,r.created_at
FROM (SELECT COUNT(*) AS total FROM ranked) t
LEFT JOIN ranked r ON r.rn BETWEEN :start_row AND :end_row
ORDER BY r.rn";

/// 查询指定用户在群组内的通知偏好；群组不存在返回 `MissingGroup`，非活跃成员返回 `Forbidden`。
fn preference(
    conn: &oracle::Connection,
    viewer: i64,
    group: i64,
    denied: &'static str,
) -> Result<Outcome, DbError> {
    let rows = query(
        conn,
        PREFERENCE,
        BindMap::from([number("user_id", viewer), number("group_id", group)]),
    )?;
    let Some(row) = rows.first() else {
        return Ok(Outcome::MissingGroup);
    };
    if row.get("MEMBER_ID").and_then(DbValue::as_i64).is_none() {
        return Ok(Outcome::Forbidden(denied));
    }
    let updated = nullable_text(row, "UPDATED_AT")
        .map(|s| profile_date(&s))
        .unwrap_or_default();
    Ok(Outcome::Preference(
        json!({"user_id":viewer,"group_id":group,"is_enabled":row_number(row,"IS_ENABLED")==1,"updated_at":updated}),
    ))
}

/// 在事务中更新群通知偏好：先锁定群组行校验存活与成员资格，再执行 `MERGE` 并回读核对落库值，失败一律回滚。
fn update(
    conn: &oracle::Connection,
    viewer: i64,
    group: i64,
    enabled: bool,
) -> Result<Outcome, DbError> {
    let tx = OracleTx::new(conn);
    let result = (|| {
        // 先对群组行加锁，防止更新偏好期间群组被并发删除或停用。
        let group_rows = query(conn, LOCK, BindMap::from([number("group_id", group)]))?;
        if group_rows.is_empty() {
            return Ok(Outcome::MissingGroup);
        }
        let denied = "只有群组成员可以修改通知设置";
        let current = preference(conn, viewer, group, denied)?;
        if !matches!(current, Outcome::Preference(_)) {
            return Ok(current);
        }
        write_one(
            &tx,
            MERGE,
            BindMap::from([
                number("user_id", viewer),
                number("group_id", group),
                number("is_enabled", i64::from(enabled)),
            ]),
        )?;
        // 回读刚刚写入的偏好记录并断言开关值一致，避免静默未生效。
        let Outcome::Preference(saved) = preference(conn, viewer, group, denied)? else {
            return Err(DbError::SchemaNotReady);
        };
        if saved["is_enabled"].as_bool() != Some(enabled) {
            return Err(DbError::SchemaNotReady);
        }
        tx.commit()?;
        Ok(Outcome::Preference(saved))
    })();
    if !matches!(result, Ok(Outcome::Preference(_))) {
        tx.rollback()?;
    }
    result
}

/// 分页查询群组审计日志，校验群组存活及管理角色权限，并按请求内缓存补全操作者与目标用户公开资料。
fn audit(
    conn: &oracle::Connection,
    viewer: i64,
    group: i64,
    page: SessionPage,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let rows = query(
        conn,
        AUDIT,
        BindMap::from([
            number("user_id", viewer),
            number("group_id", group),
            ("start_row".into(), DbValue::F64(page.start)),
            ("end_row".into(), DbValue::F64(page.end)),
        ]),
    )?;
    let first = rows.first().ok_or(DbError::SchemaNotReady)?;
    if row_number(first, "GROUP_EXISTS") != 1 {
        return Ok(Outcome::MissingGroup);
    }
    if row_number(first, "SCOPE_ALLOWED") != 1 {
        return Ok(Outcome::Forbidden("无权查看审计日志"));
    }
    let total = row_number(first, "TOTAL");
    // 同一页审计日志常重复涉及少数管理员或目标用户，按 user_id 缓存其公开资料以避免 N+1 重复查询。
    let mut profiles = HashMap::new();
    let mut profile = |id: Option<i64>| -> Result<Option<Value>, DbError> {
        let Some(id) = id else {
            return Ok(None);
        };
        let value = match profiles.entry(id) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => entry.insert(user(conn, viewer, id, storage)?),
        };
        Ok(value.clone())
    };
    let mut logs = Vec::new();
    for row in &rows {
        let id = |key| row.get(key).and_then(DbValue::as_i64);
        // 当分页超出总数或日志为空时，`LEFT JOIN` 会返回一条 `LOG_ID` 为空的汇总行，此处需跳过。
        let Some(log) = id("LOG_ID") else {
            continue;
        };
        let actor = id("ACTOR_ID");
        let target = id("TARGET_USER_ID");
        // 审计详情优先解析为结构化 JSON，若历史数据为纯文本则保留原字符串。
        let details = nullable_text(row, "DETAILS")
            .filter(|s| !s.is_empty())
            .map(|s| serde_json::from_str(&s).unwrap_or(Value::String(s)));
        logs.push(json!({
            "log_id":log,"group_id":group,"actor_id":actor,"actor":profile(actor)?,
            "target_user_id":target,"target_user":profile(target)?,
            "target_post_id":id("TARGET_POST_ID"),"target_comment_id":id("TARGET_COMMENT_ID"),
            "action":row_text(row,"ACTION"),"details":details,
            "ip_address":nullable_text(row,"IP_ADDRESS").filter(|s|!s.is_empty()),
            "created_at":nullable_text(row,"CREATED_AT").map(|s|profile_date(&s)).unwrap_or_default()
        }));
    }
    Ok(Outcome::Audit(logs, total))
}

/// 数据库执行入口：分发通知偏好读/写及审计日志查询；从未保存过的默认偏好在读取时以当前 UTC 时间补齐 `updated_at`。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    group: u64,
    operation: Operation,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let id = |value| i64::try_from(value).map_err(|_| DbError::SchemaNotReady);
    let (viewer, group) = (id(viewer)?, id(group)?);
    match operation {
        Operation::ReadPreference => {
            let mut result = preference(conn, viewer, group, "只有群组成员可以查看通知设置")?;
            if let Outcome::Preference(value) = &mut result {
                // 用户未在偏好表建行时 `updated_at` 为空串，填充当前时间以维持前端时间字段契约。
                if value["updated_at"].as_str() == Some("") {
                    value["updated_at"] = chrono::Utc::now()
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                        .into();
                }
            }
            Ok(result)
        }
        Operation::WritePreference(enabled) => update(conn, viewer, group, enabled),
        Operation::Audit(page) => audit(conn, viewer, group, page, storage),
    }
}

/// 路由层入参枚举，封装未解析的 HTTP 载荷或分页参数。
enum Input {
    ReadPreference,
    WritePreference(Body),
    Audit(SessionPage),
}

/// 群管理接口公共路由处理：鉴权、宽容解析布尔开关、调用仓储层包装分页/提示响应，并统一禁用缓存。
async fn route(state: NativeState, headers: HeaderMap, group: String, input: Input) -> Response {
    let result=async{
        let (viewer,group)=crate::posts::bookmark::interaction_identity(&state,&group,&headers).await?;
        let operation=match input {
            Input::ReadPreference=>Operation::ReadPreference,
            Input::Audit(page)=>Operation::Audit(page),
            Input::WritePreference(body)=>{
                let bad=||ApiError::bad_request("请求体必须是 JSON 对象");
                let bytes=to_bytes(body,1<<20).await.map_err(|_|bad())?;
                let value:Value=serde_json::from_slice(&bytes).map_err(|_|bad())?;
                let object=value.as_object().ok_or_else(bad)?;
                // 兼容布尔、数值 `1` 及大小写不敏感字符串 `"1"/"true"/"yes"`，其余值统一视作关闭。
                let enabled = match object.get("is_enabled") {
                    Some(Value::Bool(value)) => *value,
                    Some(Value::Number(value)) => value.as_f64() == Some(1.0),
                    Some(Value::String(value)) => ["1", "true", "yes"].iter()
                        .any(|option| value.eq_ignore_ascii_case(option)),
                    _ => false,
                };
                Operation::WritePreference(enabled)
            }
        };
        let outcome=state.repository.group_administration(viewer,group,operation,&state.storage_urls).await
            .map_err(|_|ApiError::server_error("服务器内部错误"))?;
        let body=match outcome{
            Outcome::Preference(value)=>{
                let message=if matches!(operation,Operation::WritePreference(_)){"group notification preference updated"}else{"success"};
                json!({"code":200,"message":message,"data":value,"meta":null})
            }
            Outcome::Audit(logs,total)=>{
                let Operation::Audit(page)=operation else{return Err(ApiError::server_error("服务器内部错误"));};
                json!({"code":200,"message":"success","data":logs,"meta":{
                    "page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end<total as f64
                }})
            }
            Outcome::MissingGroup=>return Err(ApiError::not_found("群组不存在")),
            // 权限/业务规则拒绝按契约返回 422 Unprocessable Entity。
            Outcome::Forbidden(message)=>return Err(ApiError::unprocessable(message)),
        };
        Ok::<_,ApiError>(Json(body))
    }.await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// HTTP 路由入口：获取当前用户在指定群组的通知开关偏好。
pub(crate) async fn get_preference(
    State(state): State<NativeState>,
    Path(group): Path<String>,
    headers: HeaderMap,
) -> Response {
    route(state, headers, group, Input::ReadPreference).await
}

/// HTTP 路由入口：更新当前用户在指定群组的通知开关偏好。
pub(crate) async fn put_preference(
    State(state): State<NativeState>,
    Path(group): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, headers, group, Input::WritePreference(body)).await
}

/// HTTP 路由入口：分页获取指定群组的管理审计日志。
pub(crate) async fn audit_logs(
    State(state): State<NativeState>,
    Path(group): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    route(
        state,
        headers,
        group,
        Input::Audit(session_pagination(uri.query().unwrap_or_default())),
    )
    .await
}
