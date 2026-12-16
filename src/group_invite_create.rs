// 群组邀请创建业务逻辑与 HTTP POST 路由模块，支持两类邀请：
// 1) 定向邀请（指定 `invitee_id`）：不生成邀请码、强制单次使用，并在用户偏好允许时写入站内通知与实时推送；
// 2) 链接邀请（未指定 `invitee_id`）：生成 128 位大写十六进制随机邀请码并支持自定义最大使用次数与有效期。
// 事务提交后才执行未读变更广播与实时通知投递，推送失败降级为日志告警而不影响邀请创建结果。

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
    direct_send::next_id,
    group_membership::{GROUP, MEMBER},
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

/// 经校验后的创建邀请请求参数。
/// 当 `target` 为 `Some`（定向邀请）时，`max_uses` 会在解析阶段被强制收敛为 `1`。
pub struct Input {
    pub target: Option<i64>,
    pub max_uses: i64,
    pub hours: i64,
    pub message: Option<String>,
}

/// 群组邀请创建结果枚举。
/// `Created.push` 在定向邀请生成了站内通知且目标开启推送时携带 `(target_user_id, notification_id)`，供事务提交后异步投递。
pub enum Outcome {
    Created {
        data: Value,
        push: Option<(u64, u64)>,
    },
    GroupMissing,
    TargetMissing,
    Forbidden,
    SelfInvite,
    AlreadyMember,
}

/// 插入群组邀请记录 SQL，过期时间以数据库当前时间 `SYSTIMESTAMP` 加上 `:expire_hours` 小时计算。
const INSERT: &str = "INSERT INTO n_group_invites (invite_id,group_id,inviter_id,invitee_id,invite_code,max_uses,message,expires_at)\nVALUES (:invite_id,:group_id,:inviter_id,:invitee_id,:invite_code,:max_uses,:message,SYSTIMESTAMP+NUMTODSINTERVAL(:expire_hours,'HOUR'))";
/// 回查邀请到期时间并标准化为 ISO-8601 UTC 字符串，保证接口返回与数据库落库时间完全一致。
const EXPIRY: &str = "SELECT TO_CHAR(SYS_EXTRACT_UTC(FROM_TZ(expires_at,TO_CHAR(SYSTIMESTAMP,'TZH:TZM'))),'YYYY-MM-DD\"T\"HH24:MI:SS.FF3\"Z\"') AS expires_at FROM n_group_invites WHERE invite_id=:invite_id";
/// 校验定向被邀请用户存在且处于启用活跃状态。
const TARGET: &str =
    "SELECT user_id FROM n_users WHERE user_id=:target AND is_active=1 AND status='active'";
/// 查询目标用户在指定群组维度的独立通知开关。
const PREFERENCE: &str = "SELECT is_enabled FROM n_group_notification_preferences WHERE group_id=:group_id AND user_id=:user_id";
/// 联查群组名称与邀请者展示名（优先 `display_name`，回退 `username`），用于构造站内通知标题。
const NAMES: &str = "SELECT g.name,COALESCE(u.display_name,u.username) AS inviter_name FROM n_groups g JOIN n_users u ON u.user_id=:inviter_id WHERE g.group_id=:group_id";
/// 查询目标用户的全局推送开关与 `group_invite` 类型通知偏好（未显式配置时通过 `NVL` 默认启用）。
const DELIVERY:&str="SELECT NVL(us.push_notification_enabled,1) AS push_enabled,NVL(np.is_enabled,1) AS type_enabled
FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id
LEFT JOIN n_notification_preferences np ON np.user_id=u.user_id AND np.notification_type='group_invite'
WHERE u.user_id=:user_id AND u.is_active=1";
/// 写入 `group_invite` 类型的站内通知记录。
const NOTICE:&str="INSERT INTO n_notifications
(notification_id,user_id,actor_id,type,title,message,resource_type,resource_id,priority,metadata_json)
VALUES (:notification_id,:user_id,:inviter_id,'group_invite',:title,:message,'group_invite',:invite_id,'normal',:metadata)";

/// 构造 `i64` SQL 绑定键值对的便捷函数。
fn number(key: &str, n: i64) -> (String, DbValue) {
    (key.into(), DbValue::I64(n))
}

/// 解析并严格校验创建邀请的 JSON 请求体。
/// `max_uses` 默认 1（上限 99,999），`expire_hours` 默认 168（7 天，上限 8760 即 1 年），`message` 上限 200 字节；
/// 若指定 `invitee_id`（定向邀请），强制忽略用户传入的 `max_uses` 并锁定为 1。
fn parse(raw: &[u8]) -> Result<Input, ApiError> {
    let invalid = || ApiError::bad_request("请求体必须是 JSON 对象");
    let value: Value = serde_json::from_slice(raw).map_err(|_| invalid())?;
    let fields = value.as_object().ok_or_else(invalid)?;
    // 校验无小数部分的正整数，避免浮点截断或超出 JS 安全整数 / 业务上限
    let integer = |key: &str, value: &Value, max: i64| {
        value
            .as_f64()
            .filter(|v| *v >= 1.0 && *v <= max as f64 && v.fract() == 0.0)
            .map(|v| v as i64)
            .ok_or_else(|| ApiError::bad_request(format!("{key} 参数错误")))
    };
    let target = fields
        .get("invitee_id")
        .filter(|v| !v.is_null())
        .map(|v| integer("invitee_id", v, 9_007_199_254_740_991))
        .transpose()?;
    let max_uses = fields
        .get("max_uses")
        .map(|v| integer("max_uses", v, 99_999))
        .transpose()?
        .unwrap_or(1);
    let hours = fields
        .get("expire_hours")
        .map(|v| integer("expire_hours", v, 8760))
        .transpose()?
        .unwrap_or(168);
    let message = fields
        .get("message")
        .filter(|v| !v.is_null())
        .map(|v| {
            v.as_str()
                .filter(|s| s.len() <= 200)
                .map(str::to_owned)
                .ok_or_else(|| ApiError::bad_request("message 参数错误"))
        })
        .transpose()?;
    Ok(Input {
        target,
        max_uses: if target.is_some() { 1 } else { max_uses },
        hours,
        message,
    })
}

/// 在当前事务内为定向邀请写入站内通知，并依据用户推送偏好决定是否返回实时推送凭证。
/// 若目标用户关闭了该群组通知或关闭了 `group_invite` 类型通知，则静默跳过通知落库并返回 `Ok(None)`。
fn notice(
    conn: &oracle::Connection,
    tx: &OracleTx<'_>,
    viewer: i64,
    group: i64,
    target: i64,
    invite: i64,
    message: Option<&str>,
) -> Result<Option<(u64, u64)>, DbError> {
    let target_binds = BindMap::from([number("user_id", target)]);
    let prefs = query(
        conn,
        PREFERENCE,
        BindMap::from([number("group_id", group), number("user_id", target)]),
    )?;
    // 群组级通知偏好显式关闭时，不写入站内通知也不触发推送
    if prefs
        .first()
        .is_some_and(|r| row_number(r, "IS_ENABLED") == 0)
    {
        return Ok(None);
    }
    // 校验用户处于活跃状态且未关闭 group_invite 类型通知
    let preferences = query(conn, DELIVERY, target_binds.clone())?;
    let Some(pref) = preferences
        .first()
        .filter(|r| row_number(r, "TYPE_ENABLED") != 0)
    else {
        return Ok(None);
    };
    let names = query(
        conn,
        NAMES,
        BindMap::from([number("group_id", group), number("inviter_id", viewer)]),
    )?;
    let names = names.first().ok_or(DbError::SchemaNotReady)?;
    let mut title = format!(
        "{} 邀请你加入 {}",
        row_text(names, "INVITER_NAME"),
        row_text(names, "NAME")
    );
    // 按字符边界安全截断至 200 字节以内，适配数据库列长度约束且不破坏多字节 UTF-8 字符
    while title.len() > 200 {
        title.pop();
    }
    let id = next_id(conn, "SELECT seq_notification_id.NEXTVAL AS id FROM dual")?;
    let mut binds = target_binds;
    binds.extend([
        number("notification_id", id),
        number("inviter_id", viewer),
        number("invite_id", invite),
        ("title".into(), DbValue::String(title)),
        (
            "message".into(),
            DbValue::String(
                message
                    .filter(|text| !text.is_empty())
                    .unwrap_or("你收到了一条新的群组邀请。")
                    .into(),
            ),
        ),
        (
            "metadata".into(),
            DbValue::String(
                json!({"group_id":group,"invite_id":invite,"event":"group_invite_created"})
                    .to_string(),
            ),
        ),
    ]);
    write_one(tx, NOTICE, binds)?;
    // 仅当用户开启全局推送开关时，向调用方返回 (target_user_id, notification_id) 用于事务提交后实时推送
    Ok((row_number(pref, "PUSH_ENABLED") != 0).then_some((target as u64, id as u64)))
}

/// 在单个 Oracle 事务内完成权限与目标校验、邀请入库、UTC 过期时间回查及定向站内通知写入。
/// 只有 `Outcome::Created` 会提交事务（提交失败则兜底回滚），其余业务拒绝与错误分支均回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    group: u64,
    input: Input,
) -> Result<Outcome, DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let group = i64::try_from(group).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let outcome = (|| {
        let gb = BindMap::from([number("group_id", group)]);
        let groups = query(conn, GROUP, gb.clone())?;
        let Some(info) = groups.first() else {
            return Ok(Outcome::GroupMissing);
        };
        if row_number(info, "IS_ACTIVE") != 1 || row_number(info, "IS_DELETED") != 0 {
            return Ok(Outcome::GroupMissing);
        }
        let member = |id| {
            let mut binds = gb.clone();
            binds.insert("user_id".into(), DbValue::I64(id));
            query(conn, MEMBER, binds)
        };
        // 仅活跃群组的正式活跃成员（群主/管理员/版主/普通成员）有权创建邀请
        if !member(viewer)?.first().is_some_and(|r| {
            row_text(r, "STATUS") == "active"
                && matches!(
                    row_text(r, "ROLE").as_str(),
                    "owner" | "admin" | "moderator" | "member"
                )
        }) {
            return Ok(Outcome::Forbidden);
        }

        // 定向邀请校验自邀、目标账号存在及是否已有成员记录；公开邀请则生成 16 字节加密随机邀请码
        let code = if let Some(target) = input.target {
            if target == viewer {
                return Ok(Outcome::SelfInvite);
            }
            if query(conn, TARGET, BindMap::from([number("target", target)]))?.is_empty() {
                return Ok(Outcome::TargetMissing);
            }
            // 只要存在任意状态的成员记录（含待审批、禁言、封禁）均拒绝重复邀请
            if !member(target)?.is_empty() {
                return Ok(Outcome::AlreadyMember);
            }
            None
        } else {
            let mut random = [0_u8; 16];
            getrandom::fill(&mut random).map_err(|_| DbError::SchemaNotReady)?;
            Some(hex::encode_upper(random))
        };
        let id = next_id(conn, "SELECT seq_group_invite_id.NEXTVAL AS id FROM dual")?;
        let mut binds = gb;
        binds.extend([
            number("invite_id", id),
            number("inviter_id", viewer),
            number("max_uses", input.max_uses),
            number("expire_hours", input.hours),
            (
                "invitee_id".into(),
                input.target.map(DbValue::I64).unwrap_or(DbValue::Null),
            ),
            (
                "invite_code".into(),
                DbValue::from_option_string(code.clone()),
            ),
            (
                "message".into(),
                DbValue::from_option_string(input.message.clone()),
            ),
        ]);
        write_one(&tx, INSERT, binds)?;
        // 回查数据库计算出的标准 UTC 过期时间，避免应用层与数据库时钟偏差
        let rows = query(conn, EXPIRY, BindMap::from([number("invite_id", id)]))?;
        let expires = rows
            .first()
            .and_then(|r| nullable_text(r, "EXPIRES_AT"))
            .filter(|s| !s.is_empty())
            .ok_or(DbError::SchemaNotReady)?;
        // 仅定向邀请生成站内通知，公开邀请码不针对特定用户发通知
        let push = match input.target {
            Some(target) => notice(
                conn,
                &tx,
                viewer,
                group,
                target,
                id,
                input.message.as_deref(),
            )?,
            None => None,
        };
        let url = code.as_ref().map(|code| format!("/groups/invite/{code}"));
        Ok(Outcome::Created {
            data: json!({"invite_id":id,"invite_code":code,"invite_url":url,"expires_at":expires}),
            push,
        })
    })();
    // 事务收尾：成功创建时提交并在提交失败时兜底回滚，其他业务拒绝/异常直接回滚
    match outcome {
        Ok(created @ Outcome::Created { .. }) => match tx.commit() {
            Ok(()) => Ok(created),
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

/// 事务提交后的尽力而为实时推送：回读并水合通知详情后发布 `notification_created` 事件。
/// 实时通道不可用或回读失败时仅打印 stderr 告警，不影响已落库的邀请与站内通知。
async fn push_notice(state: &NativeState, target: u64, id: u64) {
    if let Some(publisher) = &state.notification_publisher {
        let result = async {
            let mut notice = state
                .repository
                .read_notification(target, id)
                .await
                .ok()??;
            crate::notifications::hydrate_notification(state, target, &mut notice)
                .await
                .ok()?;
            let event = json!({"notification":notice,"notification_type":"group_invite"});
            publisher
                .publish(target, "notification_created", event.as_object()?)
                .await
                .ok()
        }
        .await;
        if result.is_none() {
            eprintln!("group invitation realtime delivery unavailable");
        }
    }
}

/// HTTP 路由：为指定群组创建定向邀请或公开邀请码。
/// 限制请求体不超过 1 MiB；创建成功后刷新定向受邀人的未读状态并按需触发实时推送，响应附带 `private, no-store`。
pub(crate) async fn create(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        let (viewer, group) =
            crate::posts::bookmark::interaction_identity(&state, &id, &headers).await?;
        let body = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
        let input = parse(&body)?;
        let invitee = input.target;
        match state
            .repository
            .create_group_invite(viewer, group, input)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            Outcome::Created { data, push } => {
                // 定向邀请会使被邀请人的收件箱未读数变化，通知未读事件总线刷新
                if let Some(id) = invitee {
                    crate::unread_events::owner_changed(id as u64);
                }
                if let Some((target, id)) = push {
                    push_notice(&state, target, id).await;
                }
                Ok(Json(V2Response::ok_with_message(data, "invite created")))
            }
            Outcome::GroupMissing => Err(ApiError::not_found("群组不存在")),
            Outcome::TargetMissing => Err(ApiError::not_found("被邀请用户不存在")),
            Outcome::Forbidden => Err(ApiError::unprocessable("无权创建邀请")),
            Outcome::SelfInvite => Err(ApiError::unprocessable("不能邀请自己")),
            Outcome::AlreadyMember => Err(ApiError::unprocessable("被邀请用户已有群组成员记录")),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
