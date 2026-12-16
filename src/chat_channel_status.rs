// 聊天频道状态变更模块：负责处理成员的已读游标推进与频道免打扰开关。
// 核心流程：通过群组与成员行锁串行化权限校验，在 Oracle 事务内原子更新已读/静音表，
// 并借助 `Visibility` 过滤话题子消息的可见性；已读推进提交后通知未读汇总失效。
// 上游由 HTTP 路由 `read` / `mute` 经仓储层调用，下游供历史记录与消息变更模块复用 `lock_channel_access`。

use crate::{
    auth::{session_repository::row_number, sessions::NativeState},
    chat_channels::LOCK,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    chat_visibility::Visibility,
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

/// 频道状态变更指令：区分推进已读游标与切换免打扰开关。
pub enum Operation {
    /// 推进频道已读游标；为 `None` 时自动定位至当前可见最新消息，为 `Some(id)` 时校验目标消息可见性。
    Read(Option<u64>),
    /// 设置或取消当前用户对该频道的免打扰标记。
    Mute(bool),
}

/// 频道状态变更的事务执行结果。
pub enum Outcome {
    /// 更新成功，携带序列化后的响应数据（已读游标与未读数，或最新静音状态）。
    Updated(Value),
    /// 调用者不是该群组有效成员、群组已停用/删除，或无权访问私密频道。
    Forbidden,
    /// 显式指定的 `last_read_message_id` 不存在、已删除、不属于该频道或对当前用户不可见。
    InvalidMessage,
}

/// 频道访问权限基础校验 SQL（供本模块及关联读写路径复用）：
/// 校验频道未删除、所属群组活跃未删除、成员处于 `active`/`muted` 状态，且满足公开频道或管理角色条件。
pub(crate) const ACCESS: &str = "SELECT 1 FROM n_chat_channels c
JOIN n_groups g ON g.group_id=c.group_id
JOIN n_group_members gm ON gm.group_id=c.group_id AND gm.user_id=:user_id
WHERE c.channel_id=:channel_id AND c.is_deleted=0 AND g.is_active=1 AND g.is_deleted=0
AND gm.status IN ('active','muted') AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))";

/// 解析目标已读消息 ID 的 SQL：`:target=0` 时取最新可见消息，否则精确校验目标消息；
/// `/* child:m */` 标记由 `Visibility::query` 在启用话题架构时改写为可见性谓词。
const TARGET: &str = "SELECT MAX(message_id) AS message_id FROM n_chat_messages m
WHERE m.channel_id=:channel_id AND m.is_deleted=0/* child:m */ AND (:target=0 OR m.message_id=:target)";

/// 幂等更新频道已读记录：确保 `last_read_message_id` 单调不减，同时刷新 `last_read_at`。
pub(crate) const MERGE_READ: &str = "MERGE INTO n_chat_channel_reads r USING
(SELECT :channel_id AS channel_id,:user_id AS user_id,:message_id AS message_id FROM dual) src
ON (r.channel_id=src.channel_id AND r.user_id=src.user_id)
WHEN MATCHED THEN UPDATE SET r.last_read_message_id=CASE
 WHEN NVL(src.message_id,0)>NVL(r.last_read_message_id,0) THEN src.message_id ELSE r.last_read_message_id END,
 r.last_read_at=CURRENT_TIMESTAMP
WHEN NOT MATCHED THEN INSERT (channel_id,user_id,last_read_message_id,last_read_at)
VALUES (src.channel_id,src.user_id,src.message_id,CURRENT_TIMESTAMP)";

/// 回查当前用户最新已读游标与剩余未读消息数；`/* last read */` 与 `/* child:m */` 供 `Visibility::query` 动态重写。
const READ_RESULT: &str = "SELECT r.last_read_message_id /* last read */,
(SELECT COUNT(*) FROM n_chat_messages m WHERE m.channel_id=r.channel_id
 AND m.is_deleted=0/* child:m */ AND m.message_id>NVL(r.last_read_message_id,0)) AS unread_count
FROM n_chat_channel_reads r WHERE r.channel_id=:channel_id AND r.user_id=:user_id";

/// 幂等写入频道免打扰记录，已存在时保持无副作用。
const MERGE_MUTE: &str = "MERGE INTO n_chat_channel_mutes m USING
(SELECT :channel_id AS channel_id,:user_id AS user_id FROM dual) src
ON (m.channel_id=src.channel_id AND m.user_id=src.user_id)
WHEN NOT MATCHED THEN INSERT (channel_id,user_id) VALUES (src.channel_id,src.user_id)";

/// 取消频道免打扰时删除对应的用户静音记录。
const DELETE_MUTE: &str =
    "DELETE FROM n_chat_channel_mutes WHERE channel_id=:channel_id AND user_id=:user_id";

/// 在当前事务内按固定锁序锁定频道所属群组与调用者成员角色行，并复核频道访问权限。
/// 先执行无锁预检以尽早拦截非法请求，再依次锁群组行（`LOCK`）与成员角色行，避免并发退群/降权竞态与死锁。
pub(crate) fn lock_channel_access(
    conn: &oracle::Connection,
    user: i64,
    channel: i64,
) -> Result<bool, DbError> {
    let channel_binds = BindMap::from([("channel_id".into(), DbValue::I64(channel))]);
    let mut member_binds = channel_binds.clone();
    member_binds.insert("user_id".into(), DbValue::I64(user));
    // 无锁快速路径：无权限直接返回，避免为非法请求争抢群组排他锁。
    if query(conn, ACCESS, member_binds.clone())?.is_empty() {
        return Ok(false);
    }
    let groups = query(
        conn,
        "SELECT group_id FROM n_chat_channels WHERE channel_id=:channel_id AND is_deleted=0",
        channel_binds.clone(),
    )?;
    let Some(group) = groups.first() else {
        return Ok(false);
    };
    let group_binds = BindMap::from([(
        "group_id".into(),
        DbValue::I64(row_number(group, "GROUP_ID")),
    )]);
    // 统一先锁群组根行再锁成员角色行并复核访问权，防止并发删群、删频道或成员权限变更导致的越权。
    if query(conn, LOCK, group_binds)?.is_empty()
        || query(
            conn,
            &format!("{ACCESS} FOR UPDATE OF gm.role"),
            member_binds.clone(),
        )?
        .is_empty()
    {
        return Ok(false);
    }

    Ok(true)
}

/// 在已开启的数据库事务内执行频道已读或免打扰状态变更，不负责事务提交或回滚。
fn change(
    conn: &oracle::Connection,
    tx: &OracleTx<'_>,
    user: u64,
    channel: u64,
    operation: Operation,
) -> Result<Outcome, DbError> {
    let number = |id| {
        i64::try_from(id)
            .map(DbValue::I64)
            .map_err(|_| DbError::SchemaNotReady)
    };
    let channel_binds = BindMap::from([("channel_id".into(), number(channel)?)]);
    let mut member_binds = channel_binds.clone();
    member_binds.insert("user_id".into(), number(user)?);

    // 加锁鉴权失败直接拒绝，确保后续读写均处于一致的群组与成员快照下。
    if !lock_channel_access(
        conn,
        i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?,
        i64::try_from(channel).map_err(|_| DbError::SchemaNotReady)?,
    )? {
        return Ok(Outcome::Forbidden);
    }

    let data = match operation {
        Operation::Read(target) => {
            let mut binds = channel_binds;
            // 未指定目标消息时以 0 触发 SQL 选取当前频道最新可见消息。
            binds.insert("target".into(), number(target.unwrap_or(0))?);
            let viewer = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
            let channel_sql = Some(i64::try_from(channel).map_err(|_| DbError::SchemaNotReady)?);
            let visibility = Visibility::load(conn)?;
            let rows = visibility.query(conn, TARGET, binds, viewer, channel_sql)?;
            let candidate = rows
                .first()
                .and_then(|row| row.get("MESSAGE_ID"))
                .and_then(DbValue::as_i64);
            // 若客户端显式指定了目标消息 ID 但未命中可见记录，拒绝更新；空频道隐式标记最新则允许写入 NULL 游标。
            if target.is_some() && candidate.is_none() {
                return Ok(Outcome::InvalidMessage);
            }
            let mut binds = member_binds.clone();
            binds.insert(
                "message_id".into(),
                candidate.map_or(DbValue::Null, DbValue::I64),
            );
            // 单调推进已读游标后在同一事务内重查权威已读位置与剩余未读数。
            tx.execute(MERGE_READ, binds)?;
            let rows = visibility.query(conn, READ_RESULT, member_binds, viewer, channel_sql)?;
            let row = rows.first().ok_or(DbError::SchemaNotReady)?;
            json!({
                "channel_id": channel,
                "last_read_message_id": row.get("LAST_READ_MESSAGE_ID").and_then(DbValue::as_i64),
                "unread_count": row_number(row, "UNREAD_COUNT")
            })
        }
        Operation::Mute(mute) => {
            tx.execute(if mute { MERGE_MUTE } else { DELETE_MUTE }, member_binds)?;
            json!({"channel_id":channel,"is_muted":mute})
        }
    };
    Ok(Outcome::Updated(data))
}

/// 频道状态变更事务入口：开启 `OracleTx` 并仅在返回 `Outcome::Updated` 时提交，其余分支显式回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    user: u64,
    channel: u64,
    operation: Operation,
) -> Result<Outcome, DbError> {
    let tx = OracleTx::new(conn);
    match change(conn, &tx, user, channel, operation) {
        Ok(outcome @ Outcome::Updated(_)) => match tx.commit() {
            Ok(()) => Ok(outcome),
            Err(error) => {
                // 提交失败时尽力回滚以清理连接事务状态。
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

/// 解析 HTTP 请求体为 `Operation`。
/// `read == true` 时支持空白体、`null` 或省略 `last_read_message_id`（表示标记到最新），
/// 若提供游标则强制校验其为 JS 安全正整数（`1..=2^53-1`）；`read == false` 时宽松解析 `is_muted`。
fn parse(raw: &[u8], read: bool) -> Result<Operation, ApiError> {
    if read && raw.iter().all(u8::is_ascii_whitespace) {
        return Ok(Operation::Read(None));
    }
    let value: Value =
        serde_json::from_slice(raw).map_err(|_| ApiError::bad_request("请求体格式错误"))?;
    if read && value.is_null() {
        return Ok(Operation::Read(None));
    }
    let body = value
        .as_object()
        .ok_or_else(|| ApiError::bad_request("请求体格式错误"))?;
    if !read {
        return Ok(Operation::Mute(
            body.get("is_muted")
                .is_some_and(crate::chat_channel_write::channel_boolean),
        ));
    }
    let Some(id) = body.get("last_read_message_id").filter(|v| !v.is_null()) else {
        return Ok(Operation::Read(None));
    };
    // 校验整数部分与范围不超过 IEEE-754 双精度安全整数上限（9_007_199_254_740_991），拒绝小数与精度丢失大数。
    let id = id
        .as_f64()
        .filter(|v| (1.0..=9_007_199_254_740_991.0).contains(v) && v.fract() == 0.0)
        .ok_or_else(|| ApiError::bad_request("last_read_message_id 参数错误"))?;
    Ok(Operation::Read(Some(id as u64)))
}

/// 已读与静音接口共享的 Axum 处理流程：完成身份校验、1 MiB 请求体解析、事务落库与结果映射。
/// 已读更新成功后异步触发当前用户未读汇总失效，并在所有响应上强制禁用缓存。
async fn route(
    state: NativeState,
    raw: String,
    headers: HeaderMap,
    body: Body,
    read: bool,
) -> Response {
    let result = async {
        let (user, id) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let bytes = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体格式错误"))?;
        let operation = parse(&bytes, read)?;
        let outcome = state
            .repository
            .set_chat_channel_status(user, id, operation)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        let data = match outcome {
            Outcome::Updated(data) => data,
            Outcome::Forbidden => return Err(ApiError::forbidden("无权访问该聊天频道")),
            Outcome::InvalidMessage => {
                return Err(ApiError::bad_request("已读消息不存在或不属于该频道"))
            }
        };
        // 仅已读游标变动会影响未读角标计数，静音变更无需广播未读失效。
        if read {
            crate::unread_events::owner_changed(user);
        }
        let message = if read {
            "chat read status updated"
        } else {
            "chat channel mute status updated"
        };
        Ok(Json(V2Response::ok_with_message(data, message)))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 标记聊天频道已读的 Axum 路由处理器。
pub(crate) async fn read(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, raw, headers, body, true).await
}

/// 切换聊天频道免打扰状态的 Axum 路由处理器。
pub(crate) async fn mute(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, raw, headers, body, false).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_optional_latest_cursor_and_rejects_unsafe_ids() {
        assert!(matches!(parse(b"", true).unwrap(), Operation::Read(None)));
        assert!(matches!(
            parse(br#"{"last_read_message_id":7}"#, true).unwrap(),
            Operation::Read(Some(7))
        ));
        for raw in [
            br#"{"last_read_message_id":1.5}"#.as_slice(),
            br#"{"last_read_message_id":9007199254740992}"#,
        ] {
            assert!(parse(raw, true).is_err());
        }
        assert!(matches!(
            parse(br#"{"is_muted":false}"#, false).unwrap(),
            Operation::Mute(false)
        ));
    }
}
