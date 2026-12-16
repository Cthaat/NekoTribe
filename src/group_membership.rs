// 群组成员关系变更模块（加入群组与退出群组）。
// 负责在单个 Oracle 事务内通过行锁校验群组状态、成员角色及邀请码有效性，
// 完成成员写入/删除并维护邀请码使用计数，同时提供对应的 Axum HTTP 路由入口。

use crate::{
    auth::{
        session_repository::{row_number, row_text},
        sessions::NativeState,
    },
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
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

/// 群组成员关系变更意图。
pub enum Change {
    /// 加入群组，携带已规范化的可选邀请码（空字符串表示无邀请码）。
    Join(String),
    /// 主动退出群组。
    Leave,
}
/// 成员关系变更事务的执行结果，用于在路由层映射精确的 HTTP 状态码与业务提示。
pub enum Outcome {
    /// 成功加入群组，携带新成员信息 JSON（status 可能为 active 或 pending）。
    Joined(Value),
    /// 成功退出群组。
    Left,
    /// 目标群组不存在、未激活或已被删除。
    MissingGroup,
    /// 用户当前并非群组成员。
    MissingMember,
    /// 用户已存在成员记录（含活跃、待审或被封禁状态），不允许重复加入。
    AlreadyMember,
    /// 群主不能直接退出群组，需先转让所有权或解散群组。
    Owner,
    /// 被封禁成员禁止自行退群以防绕过封禁记录。
    Banned,
    /// 邀请码不存在、已过期、已被用完或不匹配当前受邀用户。
    InvalidInvite,
    /// 私密群组（secret）未提供邀请码时拒绝直接申请加入。
    InviteOnly,
}

/// 按群组 ID 加行锁读取群组核心元数据，防止并发解散、改权限或转让群主时产生竞态；同供其他群组模块复用。
pub(crate) const GROUP:&str="SELECT owner_id, privacy, join_approval, is_active, is_deleted FROM n_groups WHERE group_id=:group_id FOR UPDATE";
/// 按群组与用户加行锁读取成员记录，用于并发防重与角色/状态校验。
pub(crate) const MEMBER:&str="SELECT role,status FROM n_group_members WHERE group_id=:group_id AND user_id=:user_id FOR UPDATE";
/// 查询处于待使用状态、面向所有用户或当前用户、且未超次未过期的有效邀请。
const INVITE:&str="SELECT invite_id,inviter_id FROM n_group_invites WHERE group_id=:group_id AND invite_code=:invite_code
AND status='pending' AND (invitee_id IS NULL OR invitee_id=:user_id)
AND (max_uses IS NULL OR used_count<max_uses) AND (expires_at IS NULL OR expires_at>=SYSTIMESTAMP)";
/// 原子递增邀请码使用次数，并在触及 max_uses 时自动流转为 accepted；WHERE 条件复核防止并发超用。
const CONSUME:&str="UPDATE n_group_invites SET used_count=used_count+1,
status=CASE WHEN max_uses IS NOT NULL AND used_count+1>=max_uses THEN 'accepted' ELSE status END,
responded_at=CASE WHEN max_uses IS NOT NULL AND used_count+1>=max_uses THEN SYSTIMESTAMP ELSE responded_at END
WHERE invite_id=:invite_id AND group_id=:group_id AND invite_code=:invite_code
AND status='pending' AND (invitee_id IS NULL OR invitee_id=:user_id)
AND (max_uses IS NULL OR used_count<max_uses) AND (expires_at IS NULL OR expires_at>=SYSTIMESTAMP)";
/// 向成员表插入普通成员记录，状态由群组审批策略或邀请码决定。
pub(crate) const INSERT: &str =
    "INSERT INTO n_group_members (member_id,group_id,user_id,role,status,invited_by)
VALUES (:member_id,:group_id,:user_id,'member',:status,:invited_by)";
/// 删除成员记录并在 SQL 层二次兜底排除群主与被封禁成员。
pub(crate) const DELETE:&str="DELETE FROM n_group_members WHERE group_id=:group_id AND user_id=:user_id AND role<>'owner' AND status<>'banned'";

/// 在单个 Oracle 事务内执行加群或退群操作，仅在实际发生变更时提交，其余分支显式回滚释放行锁。
pub(crate) fn execute(
    conn: &oracle::Connection,
    user: u64,
    group: u64,
    change: Change,
) -> Result<Outcome, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    let group = i64::try_from(group).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let operation = (|| {
        let group_binds = BindMap::from([("group_id".into(), DbValue::I64(group))]);
        let mut member_binds = group_binds.clone();
        member_binds.insert("user_id".into(), DbValue::I64(user));
        // 先锁定群组行：群组不存在时，退群返回 MissingMember 避免暴露群组状态差异，加群返回 MissingGroup。
        let groups = query(conn, GROUP, group_binds)?;
        let Some(row) = groups.first() else {
            return Ok(if matches!(change, Change::Leave) {
                Outcome::MissingMember
            } else {
                Outcome::MissingGroup
            });
        };
        // 加群额外要求群组处于激活且未删除状态。
        if matches!(change, Change::Join(_))
            && (row_number(row, "IS_ACTIVE") != 1 || row_number(row, "IS_DELETED") != 0)
        {
            return Ok(Outcome::MissingGroup);
        }
        // 锁定当前用户的成员记录，确保后续分支检查与写入串行化。
        let members = query(conn, MEMBER, member_binds.clone())?;
        let Change::Join(code) = change else {
            // 退群分支：校验成员存在性，并阻止群主及被封禁成员直接退出。
            let Some(member) = members.first() else {
                return Ok(Outcome::MissingMember);
            };
            if row_text(member, "ROLE") == "owner" || row_number(row, "OWNER_ID") == user {
                return Ok(Outcome::Owner);
            }
            if row_text(member, "STATUS") == "banned" {
                return Ok(Outcome::Banned);
            }
            write_one(&tx, DELETE, member_binds)?;
            return Ok(Outcome::Left);
        };
        // 只要存在历史成员行（含待审/封禁），均禁止重复写入新记录。
        if !members.is_empty() {
            return Ok(Outcome::AlreadyMember);
        }
        // 默认入群状态：非公开群或开启入群审批时进入待审队列，否则直接生效。
        let privacy = row_text(row, "PRIVACY");
        let mut status = if privacy != "public" || row_number(row, "JOIN_APPROVAL") == 1 {
            "pending"
        } else {
            "active"
        };
        let mut inviter = DbValue::Null;
        if !code.is_empty() {
            // 携带邀请码时校验并原子扣减可用次数；成功消耗后直接置为 active 绕过入群审批。
            let mut binds = member_binds.clone();
            binds.insert("invite_code".into(), DbValue::String(code));
            let invitations = query(conn, INVITE, binds.clone())?;
            let Some(invitation) = invitations.first() else {
                return Ok(Outcome::InvalidInvite);
            };
            binds.insert(
                "invite_id".into(),
                DbValue::I64(row_number(invitation, "INVITE_ID")),
            );
            match tx.execute(CONSUME, binds)?.rows_affected {
                // 影响 0 行说明并发下邀请已被抢光或刚过期。
                0 => return Ok(Outcome::InvalidInvite),
                1 => {}
                _ => return Err(DbError::SchemaNotReady),
            }
            inviter = DbValue::I64(row_number(invitation, "INVITER_ID"));
            status = "active";
        } else if privacy == "secret" {
            // 绝密群组无邀请码时直接拒绝加入。
            return Ok(Outcome::InviteOnly);
        }
        // 申请新成员主键并限定在 JavaScript 安全整数范围（1..=2^53-1）内。
        let ids = query(
            conn,
            "SELECT seq_group_member_id.NEXTVAL AS id FROM dual",
            BindMap::new(),
        )?;
        let id = ids
            .first()
            .map(|row| row_number(row, "ID"))
            .filter(|id| (1..=9_007_199_254_740_991).contains(id))
            .ok_or(DbError::SchemaNotReady)?;
        member_binds.extend([
            ("member_id".into(), DbValue::I64(id)),
            ("status".into(), DbValue::String(status.into())),
            ("invited_by".into(), inviter),
        ]);
        write_one(&tx, INSERT, member_binds)?;
        Ok(Outcome::Joined(
            json!({"member_id":id,"group_id":group,"user_id":user,"role":"member","status":status}),
        ))
    })();
    // 仅在真正完成退群或入群时提交事务；任何业务拒绝或异常均显式回滚以撤销邀请扣减并释放行锁。
    match operation {
        Ok(result @ (Outcome::Left | Outcome::Joined(_))) => match tx.commit() {
            Ok(()) => Ok(result),
            Err(error) => {
                let _ = tx.rollback();
                Err(error)
            }
        },
        result => {
            tx.rollback()?;
            result
        }
    }
}

/// 解析加群请求体中的可选 `invite_code` 字段：空请求体或 null 视作无邀请码，
/// 非空字符串按与 JS 对齐的空白规则裁剪并转大写，且长度不得超过 32 字节。
fn invite_body(raw: &[u8]) -> Result<String, ApiError> {
    let bad = || ApiError::bad_request("invite_code 参数错误");
    if raw.iter().all(u8::is_ascii_whitespace) {
        return Ok(String::new());
    }
    let body: Value = serde_json::from_slice(raw).map_err(|_| bad())?;
    let body = body.as_object().ok_or_else(bad)?;
    let Some(value) = body.get("invite_code").filter(|v| !v.is_null()) else {
        return Ok(String::new());
    };
    let code = value
        .as_str()
        .ok_or_else(bad)?
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
        .to_uppercase();
    if code.len() > 32 {
        return Err(bad());
    }
    Ok(code)
}

/// 统一处理加群（含请求体）与退群（无请求体）的 HTTP 流程：鉴权、参数解析、执行事务、
/// 成功后触发未读事件汇总刷新，并为响应强制附加 `private, no-store` 缓存策略。
async fn route(
    state: NativeState,
    raw: String,
    headers: HeaderMap,
    body: Option<Body>,
) -> Response {
    let result = async {
        let (user, group) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let change = match body {
            Some(body) => {
                let body = to_bytes(body, 1 << 20)
                    .await
                    .map_err(|_| ApiError::bad_request("invite_code 参数错误"))?;
                Change::Join(invite_body(&body)?)
            }
            None => Change::Leave,
        };
        match state
            .repository
            .change_group_membership(user, group, change)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            Outcome::Joined(member) => {
                crate::unread_events::owner_changed(user);
                let label = if member["status"] == "pending" {
                    "pending approval"
                } else {
                    "joined"
                };
                Ok(Json(V2Response::ok_with_message(member, label)))
            }
            Outcome::Left => {
                crate::unread_events::owner_changed(user);
                Ok(Json(V2Response::ok_with_message(Value::Null, "left group")))
            }
            Outcome::MissingGroup => Err(ApiError::not_found("群组不存在")),
            Outcome::MissingMember => Err(ApiError::not_found("成员不存在")),
            Outcome::AlreadyMember => Err(ApiError::unprocessable("您已经是群组成员")),
            Outcome::Owner => Err(ApiError::unprocessable("群主不能退出群组")),
            Outcome::Banned => Err(ApiError::unprocessable("被封禁的成员不能退出群组")),
            Outcome::InvalidInvite => Err(ApiError::unprocessable("邀请码无效或已过期")),
            Outcome::InviteOnly => Err(ApiError::unprocessable("该群组仅限邀请加入")),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 加群 HTTP 路由入口（解析可选邀请码请求体）。
pub(crate) async fn join(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, raw, headers, Some(body)).await
}

/// 退群 HTTP 路由入口。
pub(crate) async fn leave(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    route(state, raw, headers, None).await
}
