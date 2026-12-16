// 定向群组邀请响应（接受/拒绝）业务逻辑与 HTTP 路由模块。
// 在单个 Oracle 事务内校验邀请归属、目标群组活跃性，通过 `FOR UPDATE` 行锁防并发重入后更新邀请状态，
// 接受时同步插入 `active` 群组成员记录并记录 `invited_by`；事务提交后通知未读事件总线刷新受邀人未读状态。
// 关键不变量：仅 `invitee_id` 本人可响应，非本人记录与不存在均返回 `Missing` 避免信息泄露。

use crate::{
    auth::{session_repository::row_number, sessions::NativeState},
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    direct_send::next_id,
    group_membership::{GROUP, INSERT, MEMBER},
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

/// 邀请响应执行结果枚举，区分已响应、邀请不存在、失效/过期及已是成员状态。
pub enum Outcome {
    Responded(Value),
    Missing,
    Invalid,
    AlreadyMember,
}

/// 按 `invite_id` 与当前用户 `invitee_id` 定位邀请所属群组，兼作归属权校验。
const LOOKUP: &str =
    "SELECT group_id FROM n_group_invites WHERE invite_id=:invite_id AND invitee_id=:viewer_id";
/// 对处于 `pending`、未超使用上限且未过期的邀请加行级排他锁（`FOR UPDATE`），同时读取 `inviter_id` 供入群写库。
const LOCK: &str = "SELECT inviter_id FROM n_group_invites WHERE invite_id=:invite_id AND group_id=:group_id AND invitee_id=:viewer_id\n AND status='pending' AND (max_uses IS NULL OR NVL(used_count,0)<max_uses)\n AND (expires_at IS NULL OR expires_at>=SYSTIMESTAMP) FOR UPDATE";
/// 原子更新邀请状态与响应时间；仅接受时递增 `used_count`，并在 WHERE 条件中复验有效约束防并发竞争。
const UPDATE: &str = "UPDATE n_group_invites SET status=:status, responded_at=SYSTIMESTAMP,\n used_count=CASE WHEN :status='accepted' THEN NVL(used_count,0)+1 ELSE used_count END\n WHERE invite_id=:invite_id AND group_id=:group_id AND invitee_id=:viewer_id\n AND status='pending' AND (max_uses IS NULL OR NVL(used_count,0)<max_uses)\n AND (expires_at IS NULL OR expires_at>=SYSTIMESTAMP)";

/// 解析请求体 JSON 中的接受/拒绝意图。
/// 兼容两种互斥传参：`{"accept": bool}` 或 `{"action": "accept" | "decline" | "reject"}`；两者并存或均缺失一律拒绝。
fn decision(raw: &[u8]) -> Result<bool, ApiError> {
    let bad = || ApiError::bad_request("accept 参数错误");
    let value: Value = serde_json::from_slice(raw).map_err(|_| bad())?;
    match (value.get("accept"), value.get("action")) {
        (Some(value), None) => value.as_bool().ok_or_else(bad),
        (None, Some(value)) => match value.as_str() {
            Some("accept") => Ok(true),
            Some("decline" | "reject") => Ok(false),
            _ => Err(bad()),
        },
        _ => Err(bad()),
    }
}

/// 在单个 Oracle 事务内执行定向邀请的接受或拒绝操作。
/// 仅当响应成功写入时提交事务（提交失败兜底回滚），其余业务拒绝或数据库异常分支一律回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    invite: u64,
    accept: bool,
) -> Result<Outcome, DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let invite = i64::try_from(invite).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let out = (|| {
        let mut binds = BindMap::from([
            ("invite_id".into(), DbValue::I64(invite)),
            ("viewer_id".into(), DbValue::I64(viewer)),
        ]);
        let found = query(conn, LOOKUP, binds.clone())?;
        // 非本人收到的邀请与不存在统一返回 Missing，防止探测他人邀请 ID
        let Some(row) = found.first() else {
            return Ok(Outcome::Missing);
        };
        let group = row_number(row, "GROUP_ID");
        // 群组已停用或已软删除时，该邀请视为无效
        let rows = query(
            conn,
            GROUP,
            BindMap::from([("group_id".into(), DbValue::I64(group))]),
        )?;
        if !rows
            .first()
            .is_some_and(|r| row_number(r, "IS_ACTIVE") == 1 && row_number(r, "IS_DELETED") == 0)
        {
            return Ok(Outcome::Invalid);
        }
        // 锁定待处理且仍在有效期/使用次数内的邀请行，串行化并发响应请求
        binds.insert("group_id".into(), DbValue::I64(group));
        let locked = query(conn, LOCK, binds.clone())?;
        let Some(remaining) = locked.first() else {
            return Ok(Outcome::Invalid);
        };
        let mut member = BindMap::from([
            ("group_id".into(), DbValue::I64(group)),
            ("user_id".into(), DbValue::I64(viewer)),
        ]);
        // 接受邀请前校验是否已有群组成员记录，防止重复入群或绕过封禁/待审状态
        if accept && !query(conn, MEMBER, member.clone())?.is_empty() {
            return Ok(Outcome::AlreadyMember);
        }
        let status = if accept { "accepted" } else { "rejected" };
        binds.insert("status".into(), DbValue::String(status.into()));
        // 校验受影响行数必须精确为 1，0 行说明条件已失效，超过 1 行视为表约束异常
        match tx.execute(UPDATE, binds)?.rows_affected {
            0 => return Ok(Outcome::Invalid),
            1 => {}
            _ => return Err(DbError::SchemaNotReady),
        }
        // 接受邀请时生成新的成员主键，以 active 状态写入成员表并保留邀请人记录
        if accept {
            let id = next_id(conn, "SELECT seq_group_member_id.NEXTVAL AS id FROM dual")?;
            member.extend([
                ("member_id".into(), DbValue::I64(id)),
                ("status".into(), DbValue::String("active".into())),
                (
                    "invited_by".into(),
                    DbValue::I64(row_number(remaining, "INVITER_ID")),
                ),
            ]);
            write_one(&tx, INSERT, member)?;
        }
        Ok(Outcome::Responded(
            json!({"invite_id":invite,"group_id":group,"status":status}),
        ))
    })();
    match out {
        Ok(success @ Outcome::Responded(_)) => match tx.commit() {
            Ok(()) => Ok(success),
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

/// HTTP 路由：处理当前登录用户对指定群组邀请的接受或拒绝请求。
/// 限制请求体上限为 1 MiB；响应成功后刷新当前用户未读状态，并附带 `Cache-Control: private, no-store`。
pub(crate) async fn respond(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        let (viewer, invite) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let bytes = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("accept 参数错误"))?;
        let accept = decision(&bytes)?;
        match state
            .repository
            .respond_group_invite(viewer, invite, accept)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            Outcome::Responded(response) => {
                // 邀请被消耗后刷新当前用户的未读邀请/通知计数
                crate::unread_events::owner_changed(viewer);
                Ok(Json(V2Response::ok_with_message(
                    response,
                    if accept {
                        "invite accepted"
                    } else {
                        "invite rejected"
                    },
                )))
            }
            Outcome::Missing => Err(ApiError::not_found("邀请不存在")),
            Outcome::Invalid => Err(ApiError::unprocessable("邀请无效或已过期")),
            Outcome::AlreadyMember => Err(ApiError::unprocessable("您已经是群组成员")),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
