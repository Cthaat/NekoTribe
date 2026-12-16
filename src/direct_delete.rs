// 私聊单条消息软删除模块。
//
// 职责：从 `contracts/requirements/direct-message-delete.json` 加载契约 SQL，在单个 Oracle 事务内
// 按“先会话行、后消息行”的顺序加 `FOR UPDATE` 锁校验会话参与权与发送者归属，执行软删除、
// 重算会话最新未删消息与计数、脱敏站内私信通知；提交后通知接收方刷新未读计数并推送实时删除事件。

use crate::{
    auth::{session_repository::row_number, sessions::NativeState},
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::{conversation_id, query},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{Path, State},
    http::HeaderMap,
    Json,
};
use serde_json::Value;
use std::sync::OnceLock;

/// 对应 `direct-message-delete.json` 的 5 条原子删除契约 SQL。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Statements {
    /// 锁定未删私聊会话并解析对端用户 ID（`RECIPIENT`）。
    lock_conversation: String,
    /// 锁定目标私聊消息并读取其发送者与软删标记。
    lock_message: String,
    /// 将属于发送者且尚未删除的消息标记为软删除。
    delete_message: String,
    /// 按剩余未删消息重算会话的 `last_message_id`、`last_message_at` 与 `message_count`。
    refresh_conversation: String,
    /// 将该条私信对应的站内通知正文覆写为“私信已删除”，避免通知中心残留原文。
    redact_notification: String,
}

/// 私聊消息软删除事务的执行结果。
pub enum DirectDelete {
    /// 本次事务首次完成软删除，携带对端用户 ID 供后续刷新未读数与下发实时事件。
    Deleted { recipient: u64 },
    /// 消息此前已被软删除（幂等命中，无需二次写入与广播）。
    AlreadyDeleted,
    /// 当前用户不是该有效私聊会话的参与方。
    ConversationForbidden,
    /// 目标消息存在但发送者非当前用户，无权删除。
    MessageForbidden,
    /// 会话内不存在目标消息 ID。
    MessageMissing,
}

/// 在单个 Oracle 事务内执行私聊消息软删除、会话摘要刷新与通知脱敏。
///
/// 加锁顺序严格为“先锁会话行，再锁消息行”，与发送/已读流程保持一致以避免死锁；
/// 仅在返回 `DirectDelete::Deleted` 时提交事务，幂等命中与任何拒绝/异常分支均回滚释放锁。
pub(crate) fn execute(
    connection: &oracle::Connection,
    user: u64,
    conversation: u64,
    message: u64,
) -> Result<DirectDelete, DbError> {
    static STATEMENTS: OnceLock<Statements> = OnceLock::new();
    let sql = STATEMENTS.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../contracts/requirements/direct-message-delete.json"
        ))
        .expect("valid direct message delete contract")
    });
    let bind = |name: &str, value: u64| (name.to_owned(), DbValue::I64(value as i64));
    let actor = || bind("user_id", user);
    let conversation = || bind("conversation_id", conversation);
    let message = || bind("message_id", message);
    let tx = OracleTx::new(connection);
    let action = (|| {
        // 第一步：锁定会话并验证当前用户是否为参与方，同时取得对端用户 ID。
        let members = query(
            connection,
            &sql.lock_conversation,
            BindMap::from([conversation(), actor()]),
        )?;
        let Some(member) = members.first() else {
            return Ok(DirectDelete::ConversationForbidden);
        };
        let recipient = row_number(member, "RECIPIENT");
        // 防御性校验对端 ID 合法且不等于操作者自身，避免脏数据导致异常事件投递。
        if recipient <= 0
            || recipient as u64 == user
            || recipient as u64 > crate::notification_websocket::MAX_SOCKET_ID
        {
            return Err(DbError::SchemaNotReady);
        }
        // 第二步：锁定目标消息，依次检查存在性、发送者归属与幂等已删标记。
        let rows = query(
            connection,
            &sql.lock_message,
            BindMap::from([conversation(), message()]),
        )?;
        let Some(row) = rows.first() else {
            return Ok(DirectDelete::MessageMissing);
        };
        if row_number(row, "SENDER_ID") != user as i64 {
            return Ok(DirectDelete::MessageForbidden);
        }
        if row_number(row, "IS_DELETED") == 1 {
            return Ok(DirectDelete::AlreadyDeleted);
        }
        // 第三步：软删除消息并重算会话摘要，两处核心写操作均必须精确影响 1 行。
        if tx
            .execute(
                &sql.delete_message,
                BindMap::from([conversation(), message(), actor()]),
            )?
            .rows_affected
            != 1
            || tx
                .execute(&sql.refresh_conversation, BindMap::from([conversation()]))?
                .rows_affected
                != 1
        {
            return Err(DbError::SchemaNotReady);
        }
        // 第四步：脱敏关联的私信站内通知（允许影响 0 行，例如通知已清理或未生成）。
        tx.execute(
            &sql.redact_notification,
            BindMap::from([message(), actor()]),
        )?;
        Ok(DirectDelete::Deleted {
            recipient: recipient as u64,
        })
    })();
    match action {
        Ok(deleted @ DirectDelete::Deleted { .. }) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(deleted)
        }
        other => {
            tx.rollback()?;
            other
        }
    }
}

/// Axum HTTP 处理器：软删除指定私聊会话中的单条消息。
///
/// 幂等语义：`Deleted` 与 `AlreadyDeleted` 均返回成功，但仅在首次删除（`Deleted`）时
/// 触发对端未读计数失效与 WebSocket 删除事件推送（推送失败仅记告警不回滚事务）。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    Path((conversation, message)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
    let conversation = conversation_id(&conversation)?;
    let message =
        conversation_id(&message).map_err(|_| ApiError::bad_request("message_id 参数错误"))?;
    let result = state
        .repository
        .delete_direct_message(user, conversation, message)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    // 仅在真正发生状态变更时更新对端未读事件并推送删除通知，避免重复广播。
    if let DirectDelete::Deleted { recipient } = &result {
        crate::unread_events::owner_changed(*recipient);
        if let Some(publisher) = &state.notification_publisher {
            if publisher
                .publish_direct_deleted(user, *recipient, conversation, message)
                .await
                .is_err()
            {
                tracing::warn!("direct deletion delivery unavailable");
            }
        }
    }
    match result {
        DirectDelete::Deleted { .. } | DirectDelete::AlreadyDeleted => Ok(Json(
            V2Response::ok_with_message(Value::Null, "direct message deleted"),
        )),
        DirectDelete::ConversationForbidden => Err(ApiError::forbidden("无权访问该私聊会话")),
        DirectDelete::MessageForbidden => Err(ApiError::forbidden("无权删除该私信")),
        DirectDelete::MessageMissing => Err(ApiError::not_found("私信不存在")),
    }
}
