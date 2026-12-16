// 频道消息变更模块：支持消息编辑、软删除、置顶切换及表情回应的添加与取消。
// 核心流程：先反查消息所属频道并依次持有群组/成员锁与消息行锁，按操作类型执行角色权限、可见性与发帖风控校验，
// 在事务内更新消息记录（删除时同步维护频道统计摘要），提交后触发未读变更通知并尽力向房间广播实时事件。
// 上游由 `edit` / `remove` / `pin` / `react` / `unreact` 五个路由入口经仓储层调用。

use crate::{
    auth::{
        session_repository::{row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    chat_channel_status::lock_channel_access,
    chat_message_send::{read_message, write_one, ACCESS},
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
use serde_json::Value;

/// 聊天消息变更操作指令枚举。
pub enum Change {
    /// 编辑文本消息正文内容。
    Edit(String),
    /// 软删除消息并重算频道消息数与最新消息摘要。
    Delete,
    /// 切换消息置顶标记（需群组管理权限）。
    Pin(bool),
    /// 添加（`add=true`）或取消（`add=false`）当前用户的表情回应。
    Reaction { emoji: String, add: bool },
}

/// 消息变更事务的执行结果枚举。
pub enum Outcome {
    /// 变更已落库，携带所属 `channel` ID 与变更后的最新消息视图（删除时为 `Value::Null`）。
    Changed { channel: u64, message: Value },
    /// 消息不存在、已删除、对当前用户不可见，或尝试编辑非文本消息。
    Missing,
    /// 调用者无权访问频道、已被禁言（编辑场景），或不满足对应操作的角色/作者要求。
    Forbidden,
    /// 编辑消息时触发全局内容发布风控策略被拦截。
    PublishForbidden,
}

/// 预查未删除消息所属频道的 SQL，用于定位需要加锁的群组与频道范围。
const CHANNEL: &str =
    "SELECT channel_id FROM n_chat_messages WHERE message_id=:message_id AND is_deleted=0";

/// 幂等写入表情回应的 Oracle `MERGE` 语句，重复表态不产生错误。
const REACT: &str = "MERGE INTO n_chat_message_reactions r
USING (SELECT :message_id AS message_id,:user_id AS user_id,:emoji AS emoji FROM dual) src
ON (r.message_id=src.message_id AND r.user_id=src.user_id AND r.emoji=src.emoji)
WHEN NOT MATCHED THEN INSERT (message_id,user_id,emoji) VALUES (src.message_id,src.user_id,src.emoji)";

/// 取消指定用户对某消息的特定表情回应。
const UNREACT: &str = "DELETE FROM n_chat_message_reactions WHERE message_id=:message_id AND user_id=:user_id AND emoji=:emoji";

/// 锁定目标消息行并查询作者与消息类型的 SQL；`/* child:m */` 由 `Visibility::query` 改写为话题可见性过滤。
const TARGET: &str = "SELECT m.author_id,m.message_type FROM n_chat_messages m
WHERE m.message_id=:message_id AND m.channel_id=:channel_id AND m.is_deleted=0/* child:m */ FOR UPDATE OF m.message_id";

/// 更新消息正文并记录 `edited_at` 与 `updated_at`。
const EDIT: &str = "UPDATE n_chat_messages SET content=:content,edited_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
WHERE message_id=:message_id AND is_deleted=0";

/// 切换消息置顶状态的更新语句。
const PIN: &str = "UPDATE n_chat_messages SET is_pinned=:is_pinned,updated_at=CURRENT_TIMESTAMP
WHERE message_id=:message_id AND is_deleted=0";

/// 软删除消息并记录删除人 `deleted_by` 与删除时间 `deleted_at`。
const DELETE: &str = "UPDATE n_chat_messages SET is_deleted=1,deleted_by=:user_id,deleted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
WHERE message_id=:message_id AND is_deleted=0";

/// 传统模式（未安装话题列）删消息后的频道摘要增量维护 SQL：计数减一，仅当删掉的是最新消息时重查最后一条。
const SUMMARY: &str = "UPDATE n_chat_channels c
SET message_count=GREATEST(c.message_count-1,0),
last_message_id=CASE WHEN c.last_message_id=:message_id THEN
 (SELECT MAX(m.message_id) FROM n_chat_messages m WHERE m.channel_id=c.channel_id AND m.is_deleted=0)
 ELSE c.last_message_id END,
last_message_at=CASE WHEN c.last_message_id=:message_id THEN
 (SELECT MAX(m.created_at) KEEP (DENSE_RANK LAST ORDER BY m.message_id) FROM n_chat_messages m
  WHERE m.channel_id=c.channel_id AND m.is_deleted=0)
 ELSE c.last_message_at END,
updated_at=CURRENT_TIMESTAMP WHERE c.channel_id=:channel_id AND c.is_deleted=0";

// Rebuild the channel's structural summary under the same group lock as the deletion.
/// 话题模式（已安装 `thread_root_id` 列）删消息后的频道摘要全量重算 SQL：
/// 在同一群组锁下排除“所属话题根已被删除”的孤立子回复，确保 `message_count` 与最新消息指针结构一致。
const THREAD_SUMMARY: &str = "UPDATE n_chat_channels c
SET (message_count,last_message_id,last_message_at) = (
 SELECT COUNT(*),MAX(m.message_id),MAX(m.created_at) KEEP (DENSE_RANK LAST ORDER BY m.message_id)
 FROM n_chat_messages m WHERE m.channel_id=c.channel_id AND m.group_id=c.group_id AND m.is_deleted=0
 AND (m.thread_root_id IS NULL OR EXISTS (
   SELECT 1 FROM n_chat_messages r WHERE r.message_id=m.thread_root_id AND r.is_deleted=0
   AND r.thread_root_id IS NULL AND r.channel_id=m.channel_id AND r.group_id=m.group_id))
), updated_at=CURRENT_TIMESTAMP WHERE c.channel_id=:channel_id AND c.is_deleted=0";

/// 在单次 Oracle 事务内执行消息编辑、删除、置顶或表情回应，并完成全链路加锁、鉴权与视图回查。
/// 仅当返回 `Outcome::Changed` 时提交事务，其余业务拒绝或错误分支均显式回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    user: u64,
    id: u64,
    change: Change,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    let id = i64::try_from(id).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let result = (|| {
        let message = || BindMap::from([("message_id".into(), DbValue::I64(id))]);
        // 先定位消息所在频道，消息不存在或已删除直接返回 Missing。
        let rows = query(conn, CHANNEL, message())?;
        let Some(row) = rows.first() else {
            return Ok(Outcome::Missing);
        };
        let channel = row_number(row, "CHANNEL_ID");
        // 按统一锁序锁定群组与当前成员角色行，确认调用者有权访问该频道。
        if !lock_channel_access(conn, user, channel)? {
            return Ok(Outcome::Forbidden);
        }
        let rows = query(
            conn,
            ACCESS,
            BindMap::from([
                ("channel_id".into(), DbValue::I64(channel)),
                ("user_id".into(), DbValue::I64(user)),
            ]),
        )?;
        let access = rows.first().ok_or(DbError::SchemaNotReady)?;
        let manage = row_number(access, "CAN_MANAGE") == 1;
        let status = row_text(access, "STATUS");
        let mut channel_message = message();
        channel_message.insert("channel_id".into(), DbValue::I64(channel));
        // 借助 `Visibility` 校验消息对当前用户的可见性并施加消息行锁，防止并发编辑/删除竞态。
        let visibility = Visibility::load(conn)?;
        let rows = visibility.query(conn, TARGET, channel_message.clone(), user, Some(channel))?;
        let Some(target) = rows.first() else {
            return Ok(Outcome::Missing);
        };
        let author = row_number(target, "AUTHOR_ID");
        let deleted = matches!(change, Change::Delete);
        let reaction = matches!(change, Change::Reaction { .. });
        let mut binds = message();
        // 按操作类型执行差异化权限与风控检查，并选择目标 SQL。
        let sql = match change {
            Change::Edit(content) => {
                // 仅文本消息支持编辑，系统消息视作不可编辑目标返回 Missing。
                if row_text(target, "MESSAGE_TYPE") != "text" {
                    return Ok(Outcome::Missing);
                }
                // 仅允许消息原作者在未被禁言（`active`）状态下修改正文。
                if author != user || status != "active" {
                    return Ok(Outcome::Forbidden);
                }
                if !crate::moderation::publish_policy::allowed(user, |sql, binds| {
                    query(conn, sql, binds)
                })? {
                    return Ok(Outcome::PublishForbidden);
                }
                binds.insert("content".into(), DbValue::String(content));
                EDIT
            }
            Change::Delete => {
                // 作者本人或频道管理员均可软删除消息。
                if author != user && !manage {
                    return Ok(Outcome::Forbidden);
                }
                binds.insert("user_id".into(), DbValue::I64(user));
                DELETE
            }
            Change::Pin(pinned) => {
                // 置顶/取消置顶仅限群组管理角色操作。
                if !manage {
                    return Ok(Outcome::Forbidden);
                }
                binds.insert("is_pinned".into(), DbValue::I64(i64::from(pinned)));
                PIN
            }
            Change::Reaction { emoji, add } => {
                binds.insert("user_id".into(), DbValue::I64(user));
                binds.insert("emoji".into(), DbValue::String(emoji));
                if add {
                    REACT
                } else {
                    UNREACT
                }
            }
        };
        // 表情回应的添加/取消允许幂等 0 行变更；编辑/删除/置顶则要求精确命中 1 行消息。
        if reaction {
            tx.execute(sql, binds)?;
        } else {
            write_one(&tx, sql, binds)?;
        }
        // 删除消息后依据话题 schema 安装状态更新频道统计摘要；非删除操作则回查完整最新消息 JSON。
        let message = if deleted {
            if visibility.installed() {
                channel_message.remove("message_id");
                write_one(&tx, THREAD_SUMMARY, channel_message)?;
            } else {
                write_one(&tx, SUMMARY, channel_message)?;
            }
            Value::Null
        } else {
            read_message(conn, user, channel, id, manage, storage)?
        };
        Ok(Outcome::Changed {
            channel: u64::try_from(channel).map_err(|_| DbError::SchemaNotReady)?,
            message,
        })
    })();
    match result {
        Ok(outcome @ Outcome::Changed { .. }) => match tx.commit() {
            Ok(()) => Ok(outcome),
            Err(err) => {
                let _ = tx.rollback();
                Err(err)
            }
        },
        other => {
            tx.rollback()?;
            other
        }
    }
}

/// 路由层内部操作类型标记，用于区分请求体解析规则、响应提示文案及实时推送事件名。
#[derive(Clone, Copy)]
enum Kind {
    Edit,
    Delete,
    Pin,
    Reaction(bool),
}

/// 按路由类型解析并校验请求体。
/// `emoji` 与 `content` 沿用与 JS `String.prototype.trim` 一致的空白裁剪规则（保留 U+0085、裁剪 U+FEFF），
/// 分别限制 `emoji` 为 1..=32 字节且 UTF-16 长度 <= 16、`content` 为 1..=4000 字节。
fn parse(kind: Kind, bytes: &[u8]) -> Result<Change, ApiError> {
    if matches!(kind, Kind::Delete) {
        return Ok(Change::Delete);
    }
    let invalid = || ApiError::bad_request("请求体格式错误");
    let body: Value = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    let body = body.as_object().ok_or_else(invalid)?;
    if let Kind::Reaction(add) = kind {
        let emoji = body
            .get("emoji")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}');
        if emoji.is_empty() || emoji.len() > 32 || emoji.encode_utf16().count() > 16 {
            return Err(ApiError::bad_request("emoji 参数错误"));
        }
        return Ok(Change::Reaction {
            emoji: emoji.to_owned(),
            add,
        });
    }
    if matches!(kind, Kind::Pin) {
        return Ok(Change::Pin(
            body.get("is_pinned")
                .is_some_and(crate::chat_channel_write::channel_boolean),
        ));
    }
    let content = body
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}');
    if content.is_empty() || content.len() > 4000 {
        return Err(ApiError::bad_request("content 参数错误"));
    }
    Ok(Change::Edit(content.to_owned()))
}

/// 五个消息变更接口共用的 Axum 处理管线：完成鉴权、按需读取 1 MiB 以内请求体、执行事务变更并映射业务结果，
/// 删除消息时触发受众未读汇总失效，随后尽力向房间广播实时事件（失败仅记日志不阻断响应），并禁止响应缓存。
async fn route(
    state: NativeState,
    raw: String,
    headers: HeaderMap,
    kind: Kind,
    body: Body,
) -> Response {
    let result = async {
        let (user, id) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let bytes = if matches!(kind, Kind::Delete) {
            axum::body::Bytes::new()
        } else {
            to_bytes(body, 1 << 20)
                .await
                .map_err(|_| ApiError::bad_request("请求体格式错误"))?
        };
        let change = parse(kind, &bytes)?;
        let outcome = state
            .repository
            .mutate_chat_message(user, id, change, &state.storage_urls)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        let (channel, message) = match outcome {
            Outcome::Changed { channel, message } => (channel, message),
            Outcome::Missing => return Err(ApiError::not_found("聊天消息不存在")),
            Outcome::PublishForbidden => {
                return Err(ApiError::forbidden(
                    crate::moderation::publish_policy::message(),
                ))
            }
            Outcome::Forbidden => return Err(ApiError::forbidden("无权操作该聊天消息")),
        };
        // 删除消息可能改变未读计数，事务提交后异步通知相关成员刷新未读汇总。
        if matches!(kind, Kind::Delete) {
            crate::unread_events::audience_changed(crate::unread_events::Audience::ChannelMessage(
                channel, id,
            ));
        }
        let (event, label) = match kind {
            Kind::Delete => ("chat_message_deleted", "chat message deleted"),
            Kind::Edit => ("chat_message_updated", "chat message updated"),
            Kind::Pin => ("chat_message_updated", "chat message pin status updated"),
            Kind::Reaction(true) => ("chat_reaction_updated", "chat reaction created"),
            Kind::Reaction(false) => ("chat_reaction_updated", "chat reaction deleted"),
        };
        // 实时事件推送采用尽力投递策略，推送通道不可用时仅记录警告而不回滚已生效的持久化变更。
        if let Some(publisher) = &state.notification_publisher {
            if publisher
                .publish_chat_room_event(channel, event, id, &message)
                .await
                .is_err()
            {
                tracing::warn!("chat message delivery unavailable");
            }
        }
        Ok(Json(V2Response::ok_with_message(message, label)))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 编辑聊天消息内容的 Axum 路由处理器。
pub(crate) async fn edit(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, raw, headers, Kind::Edit, body).await
}

/// 软删除聊天消息的 Axum 路由处理器。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    route(state, raw, headers, Kind::Delete, Body::empty()).await
}

/// 设置或取消聊天消息置顶的 Axum 路由处理器。
pub(crate) async fn pin(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, raw, headers, Kind::Pin, body).await
}

/// 为聊天消息添加表情回应的 Axum 路由处理器。
pub(crate) async fn react(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, raw, headers, Kind::Reaction(true), body).await
}

/// 取消聊天消息表情回应的 Axum 路由处理器。
pub(crate) async fn unreact(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, raw, headers, Kind::Reaction(false), body).await
}
