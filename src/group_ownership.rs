// 群组所有权转让模块。
// 在单个 Oracle 事务内串行锁定群组与新旧群主记录，原子完成原群主降级、新群主晋升、
// 群表 owner_id 切换及审计日志记录，并提供对应的 Axum HTTP 路由处理器。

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
    group_member_admission::AUDIT,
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

/// 群组所有权转让事务的执行结果。
pub enum Outcome {
    /// 所有权转让成功并已写入审计日志。
    Transferred,
    /// 目标群组不存在、未激活或已删除。
    MissingGroup,
    /// 目标接任用户不在该群组中。
    MissingMember,
    /// 当前操作者并非该群组的活跃群主。
    Forbidden,
    /// 不允许将所有权转让给当前群主本人。
    SelfTransfer,
    /// 目标成员处于非活跃状态或已是群主，无法接任。
    IneligibleMember,
}

/// 将原活跃群主降级为群管理员。
const DEMOTE: &str = "UPDATE n_group_members SET role='admin' WHERE group_id=:group_id AND user_id=:user_id AND role='owner' AND status='active'";
/// 将符合条件的活跃成员晋升为群主。
const PROMOTE: &str = "UPDATE n_group_members SET role='owner' WHERE group_id=:group_id AND user_id=:user_id AND role<>'owner' AND status='active'";
/// 更新群组主表的 owner_id，并在条件中复核旧群主与活跃未删除状态。
const TRANSFER: &str = "UPDATE n_groups SET owner_id=:new_owner_id WHERE group_id=:group_id AND owner_id=:old_owner_id AND is_active=1 AND is_deleted=0";

/// 在单个 Oracle 事务内执行群主转让：锁定群组与双方成员行，核验权限与资格后原子更新并记录审计日志。
pub(crate) fn execute(
    conn: &oracle::Connection,
    actor: u64,
    group: u64,
    target: u64,
) -> Result<Outcome, DbError> {
    let id = |n| i64::try_from(n).map_err(|_| DbError::SchemaNotReady);
    let (actor, group, target) = (id(actor)?, id(group)?, id(target)?);
    let tx = OracleTx::new(conn);
    let result = (|| {
        let gb = BindMap::from([("group_id".into(), DbValue::I64(group))]);
        // 锁定群组记录并校验其有效未删除、且主表 owner_id 与操作者一致。
        let rows = query(conn, GROUP, gb.clone())?;
        let Some(group_row) = rows.first() else {
            return Ok(Outcome::MissingGroup);
        };
        if row_number(group_row, "IS_ACTIVE") != 1 || row_number(group_row, "IS_DELETED") != 0 {
            return Ok(Outcome::MissingGroup);
        }
        if row_number(group_row, "OWNER_ID") != actor {
            return Ok(Outcome::Forbidden);
        }
        let member = |user| {
            let mut binds = gb.clone();
            binds.insert("user_id".into(), DbValue::I64(user));
            binds
        };
        let old = member(actor);
        let new = member(target);
        // 锁定原群主成员行并双重校验角色与活跃状态，防止主表与成员表状态不一致导致越权。
        let owners = query(conn, MEMBER, old.clone())?;
        if !owners.first().is_some_and(|row| {
            row_text(row, "ROLE") == "owner" && row_text(row, "STATUS") == "active"
        }) {
            return Ok(Outcome::Forbidden);
        }
        if actor == target {
            return Ok(Outcome::SelfTransfer);
        }
        // 锁定接任者成员行，确认其存在且为活跃的非群主成员。
        let targets = query(conn, MEMBER, new.clone())?;
        let Some(successor) = targets.first() else {
            return Ok(Outcome::MissingMember);
        };
        if row_text(successor, "STATUS") != "active" || row_text(successor, "ROLE") == "owner" {
            return Ok(Outcome::IneligibleMember);
        }
        // 严格要求每步变更均精确影响 1 行：降级旧群主 -> 晋升新群主 -> 切换群主表 -> 写审计日志。
        write_one(&tx, DEMOTE, old)?;
        write_one(&tx, PROMOTE, new)?;
        let mut transfer = gb.clone();
        transfer.extend([
            ("old_owner_id".into(), DbValue::I64(actor)),
            ("new_owner_id".into(), DbValue::I64(target)),
        ]);
        write_one(&tx, TRANSFER, transfer)?;
        let mut audit = gb;
        audit.extend([
            ("actor_id".into(), DbValue::I64(actor)),
            ("target_user_id".into(), DbValue::I64(target)),
            (
                "action".into(),
                DbValue::String("transfer_ownership".into()),
            ),
            (
                "details".into(),
                DbValue::String(json!({"from":actor,"to":target}).to_string()),
            ),
        ]);
        write_one(&tx, AUDIT, audit)?;
        Ok(Outcome::Transferred)
    })();
    // 仅在全部变更与审计成功时提交，否则回滚并释放行锁。
    match result {
        Ok(Outcome::Transferred) => match tx.commit() {
            Ok(()) => Ok(Outcome::Transferred),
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

/// 群组所有权转让 HTTP 路由处理器：校验身份与目标用户 ID，执行转让后刷新新群主未读状态，
/// 并强制设置 `Cache-Control: private, no-store`。
pub(crate) async fn transfer(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        let (actor, group) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let bad = || ApiError::bad_request("new_owner_id 参数错误");
        // 限制请求体不超过 1 MiB，并校验 new_owner_id 为 JS 安全正整数（1..=2^53-1）。
        let bytes = to_bytes(body, 1 << 20).await.map_err(|_| bad())?;
        let input: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
        let target = input
            .get("new_owner_id")
            .and_then(Value::as_f64)
            .filter(|id| (1.0..=9_007_199_254_740_991.0).contains(id) && id.fract() == 0.0)
            .map(|id| id as u64)
            .ok_or_else(bad)?;
        match state
            .repository
            .transfer_group_ownership(actor, group, target)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            Outcome::Transferred => {
                // 通知新群主刷新群组相关的未读/权限状态聚合事件。
                crate::unread_events::owner_changed(target);
                Ok(Json(V2Response::ok_with_message(
                    json!({"group_id":group,"owner_id":target}),
                    "ownership transferred",
                )))
            }
            Outcome::MissingGroup => Err(ApiError::not_found("群组不存在")),
            Outcome::MissingMember => Err(ApiError::not_found("成员不存在")),
            Outcome::Forbidden => Err(ApiError::unprocessable("只有群主可以转让群组")),
            Outcome::SelfTransfer => Err(ApiError::unprocessable("不能转让给自己")),
            Outcome::IneligibleMember => {
                Err(ApiError::unprocessable("目标用户不是可接任的活跃成员"))
            }
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
