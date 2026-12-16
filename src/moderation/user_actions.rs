// 用户审核处置（Moderation User Actions）模块。
// 提供审核员对目标用户执行封禁（ban）、解封（unban）、禁言（mute）、解除禁言（unmute）与备注（note）的接口与事务实现；
// 严格校验账号状态机与封禁历史，联动吊销被封禁用户的全部会话、替换同类生效限制并落库审计，
// 成功后同时向审核员队列与目标用户资料推送状态变更事件。

use crate::{
    ai::conversation_http::ModerationSettings,
    auth::{
        login::{js_trim, request_body},
        session_list::SessionPage,
        session_repository::{row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    httpx::errors::ApiError,
    moderation::{
        appeals::{authorized, private, server_error},
        post_actions, user_queue,
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::Request,
    response::Response,
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::OnceLock};

/// 用户审核动作契约配置：支持动作集合、时长上下限/默认值、文本长度限制及命名 SQL 模板。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    actions: Vec<String>,
    max_duration_hours: i64,
    default_duration_hours: i64,
    max_note_bytes: usize,
    max_reason_bytes: usize,
    sql: HashMap<String, String>,
}
/// 懒加载并缓存 `moderation-user-actions.json` 契约定义。
fn contract() -> &'static Contract {
    static SPEC: OnceLock<Contract> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/moderation-user-actions.json"
        ))
        .expect("valid moderation user actions contract")
    })
}

/// 已校验的用户审核处置输入参数。
pub struct Input {
    pub id: i64,
    pub action: String,
    pub note: String,
    pub reason: String,
    pub hours: Option<i64>,
}
/// 用户审核处置执行结果枚举。
pub enum Outcome {
    /// 处置成功，携带最新用户审核队列视图。
    Applied(Value),
    /// 目标用户不存在。
    Missing,
    /// 目标账号当前状态不允许执行封禁或解封（如非封禁原因停用/注销）。
    InvalidState,
}

/// 解析处罚时长（小时）：兼容纯数字字符串（允许全零解析为 `0`）与整数 JSON 数值，
/// 校验结果位于 `0..=max_duration_hours` 区间内。
fn hours(value: &Value) -> Option<i64> {
    let n = match value {
        Value::String(raw) => {
            let raw = js_trim(raw);
            if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let digits = raw.trim_start_matches('0');
            if digits.is_empty() {
                0
            } else {
                digits.parse().ok()?
            }
        }
        Value::Number(v) => {
            let v = v.as_f64()?;
            if v.fract() != 0.0 {
                return None;
            }
            v as i64
        }
        _ => return None,
    };
    (0..=contract().max_duration_hours)
        .contains(&n)
        .then_some(n)
}

/// 解析并校验用户审核动作请求体。
/// 仅 `ban` / `mute` 动作处理 `duration_hours` 字段，且禁言（`mute`）要求时长严格大于 0。
fn parse(id: i64, body: &Value) -> Result<Input, ApiError> {
    let spec = contract();
    let action = js_trim(body["action"].as_str().unwrap_or_default()).to_owned();
    if !spec.actions.contains(&action) {
        return Err(ApiError::bad_request("action 参数错误"));
    }
    let text = |key: &str, max| {
        let value = &body[key];
        if value.is_null() {
            return Ok(String::new());
        }
        value
            .as_str()
            .map(js_trim)
            .filter(|v| v.len() <= max && !v.contains('\0'))
            .map(str::to_owned)
            .ok_or_else(|| ApiError::bad_request(format!("{key} 参数错误")))
    };
    let reason = text("reason", spec.max_reason_bytes)?;
    let note = text("note", spec.max_note_bytes)?;
    let mut duration = None;
    if matches!(action.as_str(), "ban" | "mute") {
        if let Some(value) = body.get("duration_hours") {
            duration = Some(
                hours(value)
                    .filter(|n| action != "mute" || *n > 0)
                    .ok_or_else(|| ApiError::bad_request("duration_hours 参数错误"))?,
            );
        }
    }
    Ok(Input {
        id,
        action,
        note,
        reason,
        hours: duration,
    })
}

/// 在单一 Oracle 事务中执行用户审核处置：
/// 1. 锁定目标用户并核查账号状态机（防止误封/误解封非审核停用账号）；
/// 2. 计算默认时长（`mute` 优先读取系统配置 `defaultMute` 并保底 1 小时）；
/// 3. 懒创建用户审核案件，同步账号状态、封禁时踢出全部会话、替换对应类型限制记录并落库审计；
/// 4. 复用 `user_queue::read` 回读最新队列项视图，仅在 `Applied` 时提交事务。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    input: Input,
    storage: StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let spec = contract();
    let tx = OracleTx::new(conn);
    let apply = (|| {
        let key = BindMap::from([("user_id".into(), DbValue::I64(input.id))]);
        let rows = query(conn, &spec.sql["lock"], key.clone())?;
        let Some(target) = rows.first() else {
            return Ok(Outcome::Missing);
        };
        let status = row_text(target, "STATUS");
        let active = row_number(target, "IS_ACTIVE");
        let ban_state = status == "suspended" && active == 0;
        let action = input.action.as_str();
        // 封禁/解封状态机守卫：目标必须为正常活跃账号，或处于停用态且确有历史封禁记录，防止解封误激活注销/待审账号
        if matches!(action, "ban" | "unban")
            && !(status == "active" && active == 1)
            && (!ban_state || query(conn, &spec.sql["banHistory"], key.clone())?.is_empty())
        {
            return Ok(Outcome::InvalidState);
        }
        // 未显式指定处罚时长时：`mute` 优先读系统默认禁言配置（保底 >=1h），其余回退契约默认时长
        let adding = matches!(action, "ban" | "mute");
        let duration = if input.hours.is_none() && adding {
            let value = if action == "mute" {
                query(conn, &spec.sql["defaultMute"], BindMap::new())?
                    .first()
                    .and_then(|row| hours(&Value::String(row_text(row, "SETTING_VALUE"))))
                    .map(|n| n.max(1))
            } else {
                None
            };
            Some(value.unwrap_or(spec.default_duration_hours))
        } else {
            input.hours
        };
        let one = |name: &str, values: BindMap| {
            if tx.execute(&spec.sql[name], values)?.rows_affected != 1 {
                return Err(DbError::SchemaNotReady);
            }
            Ok(())
        };
        // 懒创建目标用户对应的审核案件记录
        let mut cases = query(conn, &spec.sql["case"], key.clone())?;
        if cases.is_empty() {
            one("create", key.clone())?;
            cases = query(conn, &spec.sql["case"], key.clone())?;
        }
        let case_id = row_number(cases.first().ok_or(DbError::SchemaNotReady)?, "CASE_ID");
        if case_id <= 0 {
            return Err(DbError::SchemaNotReady);
        }
        // 封禁切换为 `suspended/0`；解封仅在当前处于封禁停用态时恢复为 `active/1`
        if action == "ban" || action == "unban" && ban_state {
            let (status, active) = if action == "ban" {
                ("suspended", 0)
            } else {
                ("active", 1)
            };
            let mut params = key.clone();
            params.insert("status".into(), DbValue::String(status.into()));
            params.insert("active".into(), DbValue::I64(active));
            one("updateUser", params)?;
        }
        // 封禁生效时立即吊销该用户所有在线会话，阻断已有令牌继续访问
        if action == "ban" {
            tx.execute(&spec.sql["revokeSessions"], key.clone())?;
        }
        let mut actor = key;
        actor.insert("viewer_id".into(), DbValue::I64(viewer as i64));
        let reason =
            DbValue::from_option_string((!input.reason.is_empty()).then_some(input.reason));
        let note = DbValue::from_option_string((!input.note.is_empty()).then_some(input.note));
        let hours = duration.map(DbValue::I64).unwrap_or(DbValue::Null);
        // 非纯备注动作：先撤销该类别（ban 或 mute）既有活跃限制，若为施加处罚则再写入新的限制记录
        if action != "note" {
            let kind = if matches!(action, "ban" | "unban") {
                "ban"
            } else {
                "mute"
            };
            let mut params = actor.clone();
            params.insert("kind".into(), DbValue::String(kind.into()));
            tx.execute(&spec.sql["revokeRestriction"], params.clone())?;
            if adding {
                params.insert("reason".into(), reason.clone());
                params.insert("hours".into(), hours.clone());
                one("addRestriction", params)?;
            }
        }
        actor.extend([
            ("case_id".into(), DbValue::I64(case_id)),
            ("action".into(), DbValue::String(action.into())),
            ("reason".into(), reason),
            ("note".into(), note),
            ("hours".into(), hours),
        ]);
        one("audit", actor)?;
        // 事务内回读单用户审核队列视图，返回含最新限制与账号状态的完整响应
        let (items, _) = user_queue::read(
            conn,
            Some(input.id),
            user_queue::Filters {
                status: None,
                search: None,
                sort: "newest".into(),
                page: SessionPage {
                    page: 1.,
                    page_size: 1.,
                    start: 1.,
                    end: 1.,
                },
                storage,
            },
        )?;
        Ok(Outcome::Applied(
            items.into_iter().next().ok_or(DbError::SchemaNotReady)?,
        ))
    })();
    if matches!(apply, Ok(Outcome::Applied(_))) {
        tx.commit()?;
    } else {
        tx.rollback()?;
    }
    apply
}

/// 用户审核处置 HTTP 处理器（`POST /api/v2/moderation/users/{user_id}/action`）。
/// 校验审核权限并拦截审核员处罚自身账号（403），处置成功后广播审核员队列与目标用户资料变更事件。
pub(crate) async fn handle(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    policy: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    private(async{
        let (parts,body)=request.into_parts();
        let viewer=authorized(&state,&parts.headers,policy.clone()).await?;
        let id=post_actions::id(&Value::String(raw)).ok_or_else(||ApiError::bad_request("user_id 参数错误"))?;
        // 禁止审核员对自己执行封禁、禁言或备注等处罚操作
        if id==viewer as i64{return Err(ApiError::forbidden("不能处罚自己"));}
        let bytes=to_bytes(body,1<<20).await.map_err(|_|ApiError::bad_request("请求体必须是 JSON 对象"))?;
        let input=parse(id,&request_body(&parts.headers,&bytes)?)?;
        match state.repository.moderate_user(viewer,input,state.storage_urls.clone()).await.map_err(|_|server_error())?{
            Outcome::Applied(data)=> {
                    // 同步通知审核员未读汇总变更与目标用户资料/状态刷新
                    crate::unread_events::moderators_changed(policy.as_ref().map(|p| &p.0));
                    crate::unread_events::profile_changed(id as u64);
                    Ok(Json(json!({"code":200,"message":"user moderation action applied","data":data,"meta":null})))
                },
            Outcome::Missing=>Err(ApiError::not_found("用户不存在")),
            Outcome::InvalidState=>Err(ApiError::conflict("账号状态不允许此处置")),
        }
    }.await)
}
