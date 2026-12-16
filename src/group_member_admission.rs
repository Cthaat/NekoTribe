// 群组成员准入审批与日常治理模块，统一承载入群审批（通过/拒绝）、移除成员、修改角色、禁言与解除禁言五类管理接口。
// 核心执行器在单个 Oracle 事务内实施基于角色等级的权限压制校验（owner > admin > moderator > member）、状态前提校验与审计日志落库。
// 注意主键语义差异：入群审批路径中的目标 ID 为 `member_id`（需行锁反查 `user_id`），其余治理动作的目标 ID 直接为 `user_id`。
// 幂等无变更分支（角色相同、解禁已活跃成员）直接回滚且不记审计日志；涉及成员去留或角色的变更会触发目标用户未读事件刷新。

use crate::{
    auth::{
        session_repository::{nullable_text, row_number, row_text},
        sessions::NativeState,
    },
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    group_membership::{DELETE, GROUP, MEMBER},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 群组成员治理动作枚举，由不同 HTTP 路由解析构造并统一交给 `execute` 执行。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Approve,
    Reject,
    Remove,
    Role(String),
    Mute { hours: u32, reason: Option<String> },
    Unmute,
}

impl Action {
    /// 返回当前动作权限校验失败时面向前端的中文错误提示。
    fn permission_message(&self) -> &'static str {
        match self {
            Self::Approve | Self::Reject => "无权审批成员",
            Self::Remove => "无权移除成员",
            Self::Role(_) => "无权修改角色",
            Self::Mute { .. } => "无权禁言成员",
            Self::Unmute => "无权解除禁言",
        }
    }

    /// 返回写入 `n_group_audit_logs.action` 字段的规范审计动作名。
    fn audit_action(&self) -> &'static str {
        match self {
            Self::Approve => "approve_member",
            Self::Reject => "reject_member",
            Self::Remove => "remove_member",
            Self::Role(_) => "change_role",
            Self::Mute { .. } => "mute_member",
            Self::Unmute => "unmute_member",
        }
    }
}

/// 成员治理执行结果枚举。
/// `ChangedOwner(user_id)` 表示变更影响目标用户的群组可见性/权限，需要通知未读事件总线刷新该用户状态；
/// `Unchanged` 表示幂等无变更，事务层将直接回滚并跳过审计日志。
pub enum Outcome {
    Changed,
    ChangedOwner(u64),
    Unchanged,
    Muted(String),
    GroupMissing,
    MemberMissing,
    Forbidden,
    NotPending,
}

/// 按 `member_id` 锁定待审批成员记录并反查其 `user_id`、`role`、`status`，防止并发重复审批。
const APPROVAL_TARGET: &str = "SELECT user_id,role,status FROM n_group_members WHERE group_id=:group_id AND member_id=:member_id FOR UPDATE";
/// 审批通过 SQL：将待审批的普通成员状态由 `pending` 切换为 `active`。
const APPROVE: &str = "UPDATE n_group_members SET status='active' WHERE group_id=:group_id AND member_id=:member_id AND status='pending' AND role='member'";
/// 审批拒绝 SQL：直接删除处于 `pending` 状态的普通成员申请记录。
const REJECT: &str = "DELETE FROM n_group_members WHERE group_id=:group_id AND member_id=:member_id AND status='pending' AND role='member'";
/// 群组治理审计日志写入 SQL（`pub(crate)` 供其他群组管理模块复用）。
pub(crate) const AUDIT: &str = "INSERT INTO n_group_audit_logs (group_id,actor_id,target_user_id,action,details) VALUES (:group_id,:actor_id,:target_user_id,:action,:details)";
/// 角色变更 SQL：仅更新非群主且处于 `active`/`muted` 状态的成员角色。
const ROLE: &str = "UPDATE n_group_members SET role=:role WHERE group_id=:group_id AND user_id=:user_id AND status IN ('active','muted') AND role<>'owner'";
/// 成员禁言 SQL：将非群主成员置为 `muted`，按小时计算解禁时间并记录禁言原因。
const MUTE: &str = "UPDATE n_group_members SET status='muted',mute_until=SYSTIMESTAMP+NUMTODSINTERVAL(:hours,'HOUR'),ban_reason=:reason WHERE group_id=:group_id AND user_id=:user_id AND status IN ('active','muted') AND role<>'owner'";
/// 解除禁言 SQL：将非群主禁言成员恢复为 `active` 并清空解禁时间与原因。
const UNMUTE: &str = "UPDATE n_group_members SET status='active',mute_until=NULL,ban_reason=NULL WHERE group_id=:group_id AND user_id=:user_id AND status='muted' AND role<>'owner'";
/// 回查禁言截止时间并格式化为标准 ISO-8601 UTC 字符串，保证响应时间与数据库一致。
const EXPIRY: &str = "SELECT TO_CHAR(SYS_EXTRACT_UTC(FROM_TZ(mute_until,TO_CHAR(SYSTIMESTAMP,'TZH:TZM'))),'YYYY-MM-DD\"T\"HH24:MI:SS.FF3\"Z\"') AS mute_until FROM n_group_members WHERE group_id=:group_id AND user_id=:user_id";

/// 将群成员角色映射为权限等级数值用于职级比较；未知角色返回 `0`（视为无权限）。
fn member_rank(role: &str) -> u8 {
    match role {
        "owner" => 4,
        "admin" => 3,
        "moderator" => 2,
        "member" => 1,
        _ => 0,
    }
}

/// 在单个 Oracle 事务内执行成员准入审批或治理动作，并同步写入审计日志。
/// 仅当发生实质状态变更（`Changed`/`ChangedOwner`/`Muted`）时提交事务，幂等无变更与错误分支一律回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    group: u64,
    target: u64,
    action: Action,
) -> Result<Outcome, DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let group = i64::try_from(group).map_err(|_| DbError::SchemaNotReady)?;
    let target = i64::try_from(target).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let result = (|| {
        let group_binds = BindMap::from([("group_id".into(), DbValue::I64(group))]);
        let groups = query(conn, GROUP, group_binds.clone())?;
        let Some(group_row) = groups.first() else {
            return Ok(Outcome::GroupMissing);
        };
        if row_number(group_row, "IS_ACTIVE") != 1 || row_number(group_row, "IS_DELETED") != 0 {
            return Ok(Outcome::GroupMissing);
        }
        let mut actor_binds = group_binds.clone();
        actor_binds.insert("user_id".into(), DbValue::I64(viewer));
        let actors = query(conn, MEMBER, actor_binds)?;
        let Some(actor) = actors.first() else {
            return Ok(Outcome::Forbidden);
        };
        let rank = member_rank(&row_text(actor, "ROLE"));
        // 操作者须为活跃状态；角色变更要求至少 admin(3)，其余审批/移人/禁言动作要求至少 moderator(2)
        if row_text(actor, "STATUS") != "active"
            || rank
                < if matches!(action, Action::Role(_)) {
                    3
                } else {
                    2
                }
        {
            return Ok(Outcome::Forbidden);
        }

        // 入群审批按 member_id 加锁查询并取出 user_id，其余治理动作直接按 user_id 定位目标成员
        let approval = matches!(action, Action::Approve | Action::Reject);
        let mut binds = group_binds.clone();
        let key = if approval { "member_id" } else { "user_id" };
        binds.insert(key.into(), DbValue::I64(target));
        let members = query(
            conn,
            if approval { APPROVAL_TARGET } else { MEMBER },
            binds.clone(),
        )?;
        let Some(member) = members.first() else {
            return Ok(Outcome::MemberMissing);
        };
        let user = if approval {
            row_number(member, "USER_ID")
        } else {
            target
        };
        let role = row_text(member, "ROLE");
        let status = row_text(member, "STATUS");
        let target_rank = member_rank(&role);
        // 职级与安全防线：禁止操作自己、群主、同级/上级成员、未知角色及已封禁（banned）记录
        if user == viewer
            || user == row_number(group_row, "OWNER_ID")
            || target_rank == 0
            || target_rank >= rank
            || status == "banned"
        {
            return Ok(Outcome::Forbidden);
        }
        // 审批动作仅允许处理处于 pending 状态的普通成员申请
        if approval && (role != "member" || status != "pending") {
            return Ok(Outcome::NotPending);
        }
        // 变更角色/禁言/解除禁言仅允许作用于已入群的 active 或 muted 成员（排除 pending）
        if matches!(
            action,
            Action::Role(_) | Action::Mute { .. } | Action::Unmute
        ) && status != "active"
            && status != "muted"
        {
            return Ok(Outcome::Forbidden);
        }
        let mut details = DbValue::Null;
        let lookup = binds.clone();
        let statement = match &action {
            Action::Approve => APPROVE,
            Action::Reject => REJECT,
            Action::Remove => DELETE,
            Action::Role(new) => {
                // 赋予的新角色同样必须严格低于操作者当前职级，防止权限提升或平级授权
                let new_rank = member_rank(new);
                if new_rank == 0 || new_rank >= rank {
                    return Ok(Outcome::Forbidden);
                }
                // 目标已是该角色时按幂等无变更返回，不写库也不记审计日志
                if new == &role {
                    return Ok(Outcome::Unchanged);
                }
                details = DbValue::String(json!({"old_role":role,"new_role":new}).to_string());
                binds.insert("role".into(), DbValue::String(new.clone()));
                ROLE
            }
            Action::Mute { hours, reason } => {
                details = DbValue::String(
                    json!({"duration_hours":hours, "reason":reason.as_deref().unwrap_or_default()})
                        .to_string(),
                );
                binds.insert("hours".into(), DbValue::I64(i64::from(*hours)));
                binds.insert("reason".into(), DbValue::from_option_string(reason.clone()));
                MUTE
            }
            Action::Unmute => {
                // 已处于活跃未禁言状态时按幂等无变更处理
                if status == "active" {
                    return Ok(Outcome::Unchanged);
                }
                UNMUTE
            }
        };
        write_one(&tx, statement, binds)?;
        // 按动作类型组装返回结果：禁言回查 UTC 到期时间；涉及入群/移出/改角色返回目标 user_id 以刷新未读
        let outcome = if matches!(action, Action::Mute { .. }) {
            let rows = query(conn, EXPIRY, lookup)?;
            let expiry = rows
                .first()
                .and_then(|row| nullable_text(row, "MUTE_UNTIL"))
                .filter(|value| !value.is_empty())
                .ok_or(DbError::SchemaNotReady)?;
            Outcome::Muted(expiry)
        } else if matches!(action, Action::Role(_) | Action::Remove | Action::Approve) {
            Outcome::ChangedOwner(u64::try_from(user).map_err(|_| DbError::SchemaNotReady)?)
        } else {
            Outcome::Changed
        };
        let mut audit = group_binds;
        audit.extend([
            ("actor_id".into(), DbValue::I64(viewer)),
            ("target_user_id".into(), DbValue::I64(user)),
            (
                "action".into(),
                DbValue::String(action.audit_action().into()),
            ),
            ("details".into(), details),
        ]);
        write_one(&tx, AUDIT, audit)?;
        Ok(outcome)
    })();
    // 仅实际变更分支提交事务（提交失败兜底回滚），其余分支（含 Unchanged/业务拒绝/异常）一律回滚
    match result {
        Ok(outcome @ (Outcome::Changed | Outcome::ChangedOwner(_) | Outcome::Muted(_))) => match tx.commit() {
            Ok(()) => Ok(outcome),
            Err(error) => {
                let _ = tx.rollback();
                Err(error)
            }
        },
        other => {
            tx.rollback()?;
            other
        }
    }
}

/// 路由层动作输入封装：区分需解析 JSON 请求体的动作与无请求体的即用动作（如移出、解禁）。
enum RequestKind {
    Approve(Body),
    Role(Body),
    Mute(Body),
    Ready(Action),
}

/// 读取最大 1 MiB 的 HTTP 请求体并反序列化为 JSON 对象，格式非法时使用调用方指定的错误文案。
async fn body_value(body: Body, message: &str) -> Result<Value, ApiError> {
    let bytes = to_bytes(body, 1 << 20)
        .await
        .map_err(|_| ApiError::bad_request(message))?;
    let body: Value = serde_json::from_slice(&bytes).map_err(|_| ApiError::bad_request(message))?;
    if !body.is_object() {
        return Err(ApiError::bad_request(message));
    }
    Ok(body)
}

/// 将各端点的 `RequestKind` 解析并校验为强类型 `Action`。
/// 审批要求布尔 `approved`；角色仅允许 `admin`/`moderator`/`member`；禁言时长默认 24 小时（范围 `1..=8760` 整数），原因上限 200 字节。
async fn action(request: RequestKind) -> Result<Action, ApiError> {
    const BAD_OBJECT: &str = "请求体必须是 JSON 对象";
    match request {
        RequestKind::Ready(action) => Ok(action),
        RequestKind::Approve(body) => {
            let body = body_value(body, "approved 参数错误").await?;
            match body.get("approved").and_then(Value::as_bool) {
                Some(true) => Ok(Action::Approve),
                Some(false) => Ok(Action::Reject),
                None => Err(ApiError::bad_request("approved 参数错误")),
            }
        }
        RequestKind::Role(body) => {
            let body = body_value(body, BAD_OBJECT).await?;
            match body.get("role").and_then(Value::as_str) {
                Some(value @ ("admin" | "moderator" | "member")) => Ok(Action::Role(value.into())),
                _ => Err(ApiError::bad_request("role 参数错误")),
            }
        }
        RequestKind::Mute(body) => {
            let body = body_value(body, BAD_OBJECT).await?;
            let hours = match body.get("duration_hours") {
                None => 24,
                Some(value) => value
                    .as_f64()
                    .filter(|v| (1.0..=8760.0).contains(v) && v.fract() == 0.0)
                    .map(|v| v as u32)
                    .ok_or_else(|| ApiError::bad_request("duration_hours 参数错误"))?,
            };
            let reason = match body.get("reason") {
                None | Some(Value::Null) => None,
                Some(value) => Some(
                    value
                        .as_str()
                        .filter(|s| s.len() <= 200)
                        .ok_or_else(|| ApiError::bad_request("reason 参数错误"))?
                        .to_owned(),
                ),
            };
            Ok(Action::Mute { hours, reason })
        }
    }
}

/// 五类成员治理端点的公共 HTTP 处理管道。
/// 依次校验操作者身份与群组 ID、按 JS 安全正整数规则解析目标 ID、解析请求动作、调用仓储执行并组装差异化响应与防缓存头。
async fn route(
    state: NativeState,
    ids: (String, String),
    headers: HeaderMap,
    request: RequestKind,
) -> Response {
    let result = async {
        let (viewer, group) = crate::posts::bookmark::interaction_identity(&state, &ids.0, &headers).await?;
        let raw = ids.1;
        // 严格校验目标成员/用户 ID：须为无前导零纯 ASCII 数字且在 JS 安全正整数范围内
        let target = raw.parse::<u64>().ok().filter(|id| {
            (1..=9_007_199_254_740_991).contains(id) && !raw.starts_with('0') && raw.bytes().all(|c| c.is_ascii_digit())
        }).ok_or_else(|| ApiError::bad_request("成员 ID 参数错误"))?;
        let action = action(request).await?;
        let expiry = match state.repository.manage_group_admission(viewer,group,target,action.clone()).await
            .map_err(|_| ApiError::server_error("服务器内部错误"))? {
            // 成员准入、移出或角色变动后，通知目标用户刷新其未读与群组权限缓存
            Outcome::ChangedOwner(user) => { crate::unread_events::owner_changed(user); None }
            Outcome::Changed | Outcome::Unchanged => None,
            Outcome::Muted(expiry) => Some(expiry),
            Outcome::GroupMissing => return Err(ApiError::not_found("群组不存在")),
            Outcome::MemberMissing => return Err(ApiError::not_found("成员不存在")),
            Outcome::Forbidden => return Err(ApiError::unprocessable(action.permission_message())),
            Outcome::NotPending => return Err(ApiError::unprocessable("只能处理待审批的普通成员")),
        };
        let response = match action {
            Action::Approve => V2Response::ok_with_message(json!({"member_id":target,"status":"active"}),"member approved"),
            Action::Reject => V2Response::ok_with_message(json!({"member_id":target,"status":"rejected"}),"member rejected"),
            Action::Remove => V2Response::ok_with_message(Value::Null,"member removed"),
            Action::Role(role) => V2Response::ok_with_message(json!({"user_id":target,"role":role}),"role updated"),
            Action::Mute { .. } => V2Response::ok_with_message(
                json!({"user_id":target,"status":"muted","mute_until":expiry.ok_or_else(|| ApiError::server_error("服务器内部错误"))?}),"member muted"),
            Action::Unmute => V2Response::ok_with_message(json!({"user_id":target,"status":"active"}),"member unmuted"),
        };
        Ok(Json(response))
    }.await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// HTTP 路由：审批待处理的入群申请（按 `member_id` 通过或拒绝）。
pub(crate) async fn approve(
    State(state): State<NativeState>,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, ids, headers, RequestKind::Approve(body)).await
}

/// HTTP 路由：将指定用户（按 `user_id`）移出群组。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    route(state, ids, headers, RequestKind::Ready(Action::Remove)).await
}

/// HTTP 路由：调整指定群组成员（按 `user_id`）的角色（`admin`/`moderator`/`member`）。
pub(crate) async fn role(
    State(state): State<NativeState>,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, ids, headers, RequestKind::Role(body)).await
}

/// HTTP 路由：对指定群组成员（按 `user_id`）施加限时禁言。
pub(crate) async fn mute(
    State(state): State<NativeState>,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, ids, headers, RequestKind::Mute(body)).await
}

/// HTTP 路由：解除指定群组成员（按 `user_id`）的禁言状态。
pub(crate) async fn unmute(
    State(state): State<NativeState>,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    route(state, ids, headers, RequestKind::Ready(Action::Unmute)).await
}
