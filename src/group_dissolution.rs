// 群组解散（软删除）业务逻辑与 HTTP DELETE 路由模块。
// 在单个 Oracle 事务内完成群组存在性、群主身份双重核验、群组软删除与审计日志入库，
// 解散提交成功后向未读事件总线广播群组解散变更，通知相关会话刷新未读状态。
// 关键不变量：仅 `n_groups.owner_id` 匹配且成员表角色为活跃 `owner` 的操作者可执行解散，非成功分支一律回滚事务。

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
    group_membership::{GROUP, MEMBER},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};

/// 群组解散执行结果枚举，区分解散成功、群组不存在/已删以及非群主越权操作。
pub enum Outcome {
    Dissolved,
    MissingGroup,
    Forbidden,
}

/// 群组软删除 SQL：同步将 `is_deleted` 置 1、`is_active` 置 0，并再次约束群主身份与未删除状态防止并发重入。
const DISSOLVE: &str = "UPDATE n_groups SET is_deleted=1,is_active=0 WHERE group_id=:group_id AND owner_id=:actor_id AND is_deleted=0";
/// 群组解散审计日志写入 SQL，记录操作者与 `delete_group` 动作。
const AUDIT: &str = "INSERT INTO n_group_audit_logs (group_id,actor_id,action) VALUES (:group_id,:actor_id,'delete_group')";

/// 在单个事务内校验群主权限并软删除群组，同时写入审计日志。
/// 任一校验失败或数据库异常均触发事务回滚，确保群组状态与审计记录原子一致。
pub(crate) fn execute(
    conn: &oracle::Connection,
    actor: u64,
    group: u64,
) -> Result<Outcome, DbError> {
    let id = |n| i64::try_from(n).map_err(|_| DbError::SchemaNotReady);
    let (actor, group) = (id(actor)?, id(group)?);
    let tx = OracleTx::new(conn);
    let result = (|| {
        let mut binds = BindMap::from([("group_id".into(), DbValue::I64(group))]);
        let rows = query(conn, GROUP, binds.clone())?;
        let Some(group_row) = rows.first() else {
            return Ok(Outcome::MissingGroup);
        };
        // 已软删除的群组对外表现与不存在一致
        if row_number(group_row, "IS_DELETED") != 0 {
            return Ok(Outcome::MissingGroup);
        }
        // 第一重校验：群组记录上的群主 ID 必须与当前操作者一致
        if row_number(group_row, "OWNER_ID") != actor {
            return Ok(Outcome::Forbidden);
        }
        // 第二重校验：操作者在成员表中仍须处于 active 状态的 owner，防止异常数据越权
        let mut member = binds.clone();
        member.insert("user_id".into(), DbValue::I64(actor));
        let owners = query(conn, MEMBER, member)?;
        if !owners.first().is_some_and(|row| {
            row_text(row, "ROLE") == "owner" && row_text(row, "STATUS") == "active"
        }) {
            return Ok(Outcome::Forbidden);
        }
        // 原子执行软删除与审计入库，write_one 确保每条写语句精确影响 1 行
        binds.insert("actor_id".into(), DbValue::I64(actor));
        write_one(&tx, DISSOLVE, binds.clone())?;
        write_one(&tx, AUDIT, binds)?;
        tx.commit()?;
        Ok(Outcome::Dissolved)
    })();
    // 除成功提交分支外一律回滚，避免提前返回或写失败导致事务悬挂
    if !matches!(result, Ok(Outcome::Dissolved)) {
        tx.rollback()?;
    }
    result
}

/// HTTP 路由：解散指定群组。
/// 鉴权并执行软删除后，通过未读事件总线广播 `DissolvedGroup`，并附加 `Cache-Control: private, no-store` 响应头。
pub(crate) async fn delete(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let (actor, group) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        match state
            .repository
            .dissolve_group(actor, group)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            Outcome::Dissolved => {
                // 通知未读汇总子系统失效该群组对应的所有受众未读计数
                crate::unread_events::audience_changed(
                    crate::unread_events::Audience::DissolvedGroup(group),
                );
                Ok(Json(V2Response::null("group deleted")))
            }
            Outcome::MissingGroup => Err(ApiError::not_found("群组不存在")),
            Outcome::Forbidden => Err(ApiError::unprocessable("只有群主可以解散群组")),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
