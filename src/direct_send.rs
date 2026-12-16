// 私信发送核心模块：负责入参校验（正文/附件/回复）、会话锁与收件人隐私/拉黑校验、事务内原子落库与站内通知创建，
// 以及事务提交后的实时私信、已读回执和通知事件分发。
// 上下游关系：上游承接私信发送 HTTP 路由，下游协同 `direct_extras`、`direct_read`、`moderation::publish_policy` 与通知发布器。
// 关键不变量：正文与附件不能同时为空；纯附件消息在库内正文以单空格 `" "` 占位；任一校验失败均在事务提交前回滚且不发推送。

use crate::{
    auth::{
        login::{js_trim, request_body, scalar},
        session_repository::row_number,
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_extras,
    direct_history::{conversation_id, map_message, normalize_author, query},
    direct_read::{self, ReadAdvance},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{HeaderValue, Request, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::collections::HashSet;

/// 私信发送事务执行结果，细粒度区分权限、风控、收件人策略、附件/回复校验失败及创建成功后的推送上下文。
pub enum DirectSend {
    Forbidden,
    PublishForbidden,
    MissingRecipient,
    Blocked,
    StrangersDenied,
    AttachmentMissing,
    InvalidReply,
    Created {
        recipient: u64,
        message: Value,
        push_notice: Option<u64>,
        read_advance: Option<ReadAdvance>,
    },
}

/// 经校验后的私信发送载荷，包含裁剪后的文本、去重且保序的附件 ID 列表以及可选的引用回复消息 ID。
pub struct Input {
    content: String,
    media: Vec<i64>,
    reply: Option<i64>,
}

impl Input {
    /// 构造仅包含文本内容的私信输入，不携带附件与引用回复。
    pub(crate) fn text(content: &str) -> Self {
        Self {
            content: content.to_owned(),
            media: Vec::new(),
            reply: None,
        }
    }

    /// 校验并解析私信发送 JSON 请求体：限制正文字节数、附件个数与唯一性、回复 ID 合法性，并要求正文与附件至少其一非空。
    fn parse(body: &Value) -> Result<Self, ApiError> {
        let contract = direct_extras::contract();
        let raw_content = scalar(body.get("content"));
        let content = js_trim(&raw_content);
        if content.len() > contract.max_content_bytes {
            return Err(ApiError::bad_request("content 超过最大长度"));
        }
        let media_error = || ApiError::bad_request("media_ids 参数错误");
        let media = match body.get("media_ids") {
            None => Vec::new(),
            Some(value) => {
                let ids = value
                    .as_array()
                    .filter(|ids| ids.len() <= contract.max_media)
                    .ok_or_else(media_error)?;
                // 保持客户端传入的附件展示顺序，同时拒绝重复 ID 或超出安全整数范围的值。
                let mut unique = HashSet::new();
                ids.iter()
                    .map(|value| {
                        direct_extras::safe_id(value)
                            .filter(|id| unique.insert(*id))
                            .ok_or_else(media_error)
                    })
                    .collect::<Result<Vec<_>, _>>()?
            }
        };
        let reply = body
            .get("reply_to_message_id")
            .filter(|value| !value.is_null())
            .map(|value| {
                direct_extras::safe_id(value)
                    .ok_or_else(|| ApiError::bad_request("reply_to_message_id 参数错误"))
            })
            .transpose()?;
        if content.is_empty() && media.is_empty() {
            return Err(ApiError::bad_request("content 不能为空"));
        }
        Ok(Self {
            content: content.to_owned(),
            media,
            reply,
        })
    }

    /// 判断本条私信是否依赖扩展表能力（附件或引用回复）。
    fn has_extras(&self) -> bool {
        !self.media.is_empty() || self.reply.is_some()
    }

    /// 若为不带附件与回复的纯文本私信则返回正文引用，供兼容逻辑快速判断。
    pub(crate) fn plain_content(&self) -> Option<&str> {
        (!self.has_extras()).then_some(&self.content)
    }

    /// 返回写入 `n_direct_messages.content` 的持久化文本；纯附件消息使用单空格 `" "` 满足数据库非空列约束。
    fn stored_content(&self) -> &str {
        if self.content.is_empty() {
            " "
        } else {
            self.content.as_str()
        }
    }
}

/// 锁定未删除私聊会话行并校验当前用户为参与者，返回会话另一端的用户 ID。
const ACCESS: &str =
    "SELECT CASE WHEN user_low_id=:user_id THEN user_high_id ELSE user_low_id END AS recipient
FROM n_direct_conversations WHERE conversation_id=:conversation_id AND is_deleted=0
AND (user_low_id=:user_id OR user_high_id=:user_id) FOR UPDATE";
/// 查询收件人活跃状态、陌生人私信开关、双方社交关系及共同活跃群组数量，用于判定是否允许投递私信。
const RECIPIENT: &str = "SELECT NVL(us.allow_dm_from_strangers,0) AS allow_strangers,
fn_get_user_relationship(:sender_id,u.user_id) AS relation,
(SELECT COUNT(*) FROM n_group_members sender
 JOIN n_group_members recipient ON recipient.group_id=sender.group_id
 JOIN n_groups g ON g.group_id=sender.group_id
 WHERE sender.user_id=:sender_id AND recipient.user_id=u.user_id
 AND sender.status IN ('active','muted') AND recipient.status IN ('active','muted')
 AND g.is_active=1 AND g.is_deleted=0) AS shared_groups
FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id
WHERE u.user_id=:target_user_id AND u.is_active=1";
/// 回读刚创建的私信记录及其发送者公开资料（视角为发送者本人，关系固定为 `'self'`）。
const MESSAGE: &str = "SELECT dm.message_id,dm.conversation_id,dm.sender_id AS user_id,dm.content,dm.is_deleted,
dm.created_at,dm.updated_at,dm.edited_at,dm.deleted_at,u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,
u.is_verified,u.followers_count,u.following_count,u.posts_count,u.likes_count,'self' AS relation
FROM n_direct_messages dm JOIN v_user_profile_public u ON u.user_id=dm.sender_id
WHERE dm.message_id=:message_id AND dm.sender_id=:sender_id";
/// 查询收件人全局推送开关与 `direct_message` 类型通知偏好（未配置时默认开启）。
const DELIVERY: &str = "SELECT NVL(us.push_notification_enabled,1) AS push_enabled,NVL(np.is_enabled,1) AS type_enabled
FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id
LEFT JOIN n_notification_preferences np ON np.user_id=u.user_id AND np.notification_type='direct_message'
WHERE u.user_id=:target_user_id AND u.is_active=1";
/// 向 `n_notifications` 插入私信站内通知记录。
const NOTICE: &str = "INSERT INTO n_notifications
(notification_id,user_id,actor_id,type,title,message,resource_type,resource_id,priority,metadata_json)
VALUES (:notification_id,:target_user_id,:sender_id,'direct_message',:title,:preview,'direct_message',:message_id,'normal',:metadata)";

/// 在事务中以 `FOR UPDATE` 锁定会话行并解析对端用户 ID；若发现非正数、自发自收或越界 ID 则判定 schema/数据异常。
pub(crate) fn locked_recipient(
    tx: &impl Transaction,
    sender: i64,
    conversation: i64,
) -> Result<Option<u64>, DbError> {
    let rows = tx.query(
        ACCESS,
        BindMap::from([
            ("user_id".into(), DbValue::I64(sender)),
            ("conversation_id".into(), DbValue::I64(conversation)),
        ]),
    )?;
    let Some(member) = rows.first() else {
        return Ok(None);
    };
    let recipient = row_number(member, "RECIPIENT");
    if recipient <= 0
        || recipient == sender
        || recipient as u64 > crate::notification_websocket::MAX_SOCKET_ID
    {
        return Err(DbError::SchemaNotReady);
    }
    Ok(Some(recipient as u64))
}

/// 执行 Oracle 序列 `NEXTVAL` 查询并校验返回主键处于安全正整数区间。
pub(crate) fn next_id(connection: &oracle::Connection, sql: &str) -> Result<i64, DbError> {
    query(connection, sql, BindMap::new())?
        .first()
        .map(|row| row_number(row, "ID"))
        .filter(|id| *id > 0 && *id as u64 <= crate::notification_websocket::MAX_SOCKET_ID)
        .ok_or(DbError::SchemaNotReady)
}

/// 收件人私信接收策略校验失败原因。
#[derive(Debug, PartialEq, Eq)]
pub enum RecipientDenial {
    Missing,
    Blocked,
    Strangers,
}

/// 校验目标收件人是否允许接收来自 `sender` 的私信：拉黑必拒；互关或被对方关注放行；陌生人需对方开启开关或存在共同活跃群组。
pub(crate) fn check_recipient(
    connection: &oracle::Connection,
    sender: i64,
    recipient: i64,
) -> Result<Option<RecipientDenial>, DbError> {
    let rows = query(
        connection,
        RECIPIENT,
        BindMap::from([
            ("sender_id".into(), DbValue::I64(sender)),
            ("target_user_id".into(), DbValue::I64(recipient)),
        ]),
    )?;
    let Some(row) = rows.first() else {
        return Ok(Some(RecipientDenial::Missing));
    };
    Ok(match row.get("RELATION").and_then(DbValue::as_str) {
        Some("blocking" | "blocked_by") => Some(RecipientDenial::Blocked),
        Some("mutual_follow" | "followed_by") => None,
        _ if row_number(row, "ALLOW_STRANGERS") != 1 && row_number(row, "SHARED_GROUPS") == 0 => {
            Some(RecipientDenial::Strangers)
        }
        _ => None,
    })
}

/// 执行预期恰好影响 1 行的 DML 语句，行数不符时按 schema/数据异常终止事务。
fn execute_one(tx: &OracleTx<'_>, sql: &str, binds: BindMap) -> Result<(), DbError> {
    if tx.execute(sql, binds)?.rows_affected != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

/// 生成私信通知摘要：按 JS 空白规则折叠连续空白为单个空格，并在超过 80 个 UTF-16 码元时截断追加 `...`。
fn preview(content: &str) -> String {
    let normalized = content
        .split(|ch: char| {
            let mut buffer = [0; 4];
            js_trim(ch.encode_utf8(&mut buffer)).is_empty()
        })
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut units = 0;
    for (offset, ch) in normalized.char_indices() {
        units += ch.len_utf16();
        if units > 80 {
            return format!("{}...", &normalized[..offset]);
        }
    }
    normalized
}

/// 在单个 Oracle 事务内完成私信发送的完整校验、落库、会话元数据与已读游标更新以及站内通知生成。
pub(crate) fn execute(
    connection: &oracle::Connection,
    sender: u64,
    conversation: u64,
    input: &Input,
    storage: &StorageUrlPolicy,
) -> Result<DirectSend, DbError> {
    let sender = i64::try_from(sender).map_err(|_| DbError::SchemaNotReady)?;
    let conversation = i64::try_from(conversation).map_err(|_| DbError::SchemaNotReady)?;
    let number = |key: &str, value| (key.to_owned(), DbValue::I64(value));
    let text = |key: &str, value: &str| (key.to_owned(), DbValue::String(value.into()));
    let tx = OracleTx::new(connection);
    let result = (|| {
        // 1. 锁定会话行确认参与者身份，再依次校验收件人策略与发送者内容发布风控策略。
        let Some(recipient) = locked_recipient(&tx, sender, conversation)? else {
            return Ok(DirectSend::Forbidden);
        };
        if let Some(denial) = check_recipient(connection, sender, recipient as i64)? {
            return Ok(match denial {
                RecipientDenial::Missing => DirectSend::MissingRecipient,
                RecipientDenial::Blocked => DirectSend::Blocked,
                RecipientDenial::Strangers => DirectSend::StrangersDenied,
            });
        }
        if !crate::moderation::publish_policy::allowed(sender, |sql, binds| {
            query(connection, sql, binds)
        })? {
            return Ok(DirectSend::PublishForbidden);
        }
        // 2. 探测扩展表就绪状态（纯文本可兼容旧库）；携带回复或附件时先完成父消息检查与媒体资产有序加锁。
        let metadata_ready = direct_extras::metadata_ready(connection, !input.has_extras())?;
        if input.has_extras() {
            if let Some(reply) = input.reply {
                if !direct_extras::message_exists(&tx, conversation, reply)? {
                    return Ok(DirectSend::InvalidReply);
                }
            }
            if !direct_extras::lock_assets(&tx, sender, &input.media)? {
                return Ok(DirectSend::AttachmentMissing);
            }
        }
        // 3. 写入主消息、按序绑定附件（1-based 位置）与回复关联，并更新会话末条消息统计及发送者自身已读游标。
        let id = next_id(
            connection,
            "SELECT seq_direct_message_id.NEXTVAL AS id FROM dual",
        )?;
        execute_one(
            &tx,
            "INSERT INTO n_direct_messages (message_id,conversation_id,sender_id,content)
            VALUES (:message_id,:conversation_id,:sender_id,:content)",
            BindMap::from([
                number("message_id", id),
                number("conversation_id", conversation),
                number("sender_id", sender),
                text("content", input.stored_content()),
            ]),
        )?;
        let sql = &direct_extras::contract().sql;
        for (position, media) in input.media.iter().enumerate() {
            execute_one(
                &tx,
                &sql.insert_media,
                BindMap::from([
                    number("message_id", id),
                    number("media_id", *media),
                    number("position", position as i64 + 1),
                ]),
            )?;
        }
        if let Some(reply) = input.reply {
            execute_one(
                &tx,
                &sql.insert_reply,
                BindMap::from([
                    number("message_id", id),
                    number("reply_to_message_id", reply),
                ]),
            )?;
        }
        execute_one(&tx, "UPDATE n_direct_conversations SET last_message_id=:message_id,last_message_at=CURRENT_TIMESTAMP,
            message_count=message_count+1,updated_at=CURRENT_TIMESTAMP WHERE conversation_id=:conversation_id",
            BindMap::from([number("message_id", id), number("conversation_id", conversation)]))?;
        let read_advance =
            direct_read::advance(&tx, sender, conversation, id as u64)?.then_some(ReadAdvance {
                recipient,
                message: id as u64,
            });
        // 4. 在同事务内回读新建消息，并在扩展表就绪时补全附件/回复等元数据并规范化作者存储链接。
        let rows = query(
            connection,
            MESSAGE,
            BindMap::from([number("message_id", id), number("sender_id", sender)]),
        )?;
        let mut message = map_message(rows.first().ok_or(DbError::SchemaNotReady)?, sender);
        if metadata_ready {
            direct_extras::enrich(&tx, sender, std::slice::from_mut(&mut message))?;
        }
        normalize_author(&mut message, storage)?;
        // 5. 按收件人通知偏好决定是否落库站内通知及后续推送；纯附件消息预览显示为 `[附件]`。
        let delivery = query(
            connection,
            DELIVERY,
            BindMap::from([number("target_user_id", recipient as i64)]),
        )?;
        let mut push_notice = None;
        if let Some(row) = delivery
            .first()
            .filter(|row| row_number(row, "TYPE_ENABLED") != 0)
        {
            let notification = next_id(
                connection,
                "SELECT seq_notification_id.NEXTVAL AS id FROM dual",
            )?;
            let author = &message["author"];
            let name = ["display_name", "username"]
                .into_iter()
                .filter_map(|field| author[field].as_str())
                .find(|value| !value.is_empty())
                .unwrap_or("有人");
            let metadata = json!({"conversation_id":conversation,"event":"direct_message_created"})
                .to_string();
            execute_one(
                &tx,
                NOTICE,
                BindMap::from([
                    number("notification_id", notification),
                    number("target_user_id", recipient as i64),
                    number("sender_id", sender),
                    number("message_id", id),
                    text("title", &format!("{name} 给你发来私信")),
                    text(
                        "preview",
                        &preview(if input.content.is_empty() {
                            "[附件]"
                        } else {
                            &input.content
                        }),
                    ),
                    text("metadata", &metadata),
                ]),
            )?;
            if row_number(row, "PUSH_ENABLED") != 0 {
                push_notice = Some(notification as u64);
            }
        }
        Ok(DirectSend::Created {
            recipient,
            message,
            push_notice,
            read_advance,
        })
    })();
    // 仅消息创建成功时提交事务，提交失败或任何业务拒绝/错误路径一律回滚。
    match result {
        Ok(created @ DirectSend::Created { .. }) => match tx.commit() {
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

/// HTTP 路由入口：发送私信并为响应强制注入 `Cache-Control: private, no-store`。
pub(crate) async fn send(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    request: Request<Body>,
) -> Response {
    let mut response = send_inner(&state, &raw, request).await.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 私信发送主处理逻辑：鉴权、解析载荷、执行仓储落库，并在提交后异步分发未读变更、私信、已读与通知事件。
async fn send_inner(
    state: &NativeState,
    raw: &str,
    request: Request<Body>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let (parts, body) = request.into_parts();
    let sender = crate::posts::bookmark::interaction_actor(state, &parts.headers).await?;
    let conversation = conversation_id(raw)?;
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = request_body(&parts.headers, &bytes)?;
    let input = Input::parse(&body)?;
    let outcome = state
        .repository
        .send_direct_message_with_extras(sender, conversation, input, &state.storage_urls)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    let (recipient, message, notice, read_advance) = match outcome {
        DirectSend::Created {
            recipient,
            message,
            push_notice,
            read_advance,
        } => (recipient, message, push_notice, read_advance),
        DirectSend::PublishForbidden => {
            return Err(ApiError::forbidden(
                crate::moderation::publish_policy::message(),
            ));
        }
        DirectSend::Forbidden => return Err(ApiError::forbidden("无权访问该私聊会话")),
        DirectSend::MissingRecipient => return Err(ApiError::not_found("用户不存在")),
        DirectSend::Blocked => return Err(ApiError::forbidden("无法向该用户发送私信")),
        DirectSend::StrangersDenied => return Err(ApiError::forbidden("对方不接收陌生人私信")),
        DirectSend::AttachmentMissing => return Err(ApiError::not_found("附件不存在或不可用")),
        DirectSend::InvalidReply => {
            return Err(ApiError::bad_request("reply_to_message_id 参数错误"));
        }
    };
    // 事务已提交：先通知收件人未读聚合变更，再尽力异步推送私信本体、发送者已读回执与站内通知。
    crate::unread_events::owner_changed(recipient);
    if let Some(publisher) = &state.notification_publisher {
        if publisher
            .publish_direct(sender, recipient, &message)
            .await
            .is_err()
        {
            eprintln!("direct message delivery unavailable");
        }
        direct_read::publish(state, sender, conversation, read_advance).await;
        if let Some(id) = notice {
            // 按收件人视角回读并水合站内通知后再推送，推送通道故障仅打日志不影响主响应。
            let result = async {
                let mut item = state
                    .repository
                    .direct_notification(recipient, id)
                    .await
                    .ok()
                    .flatten()?;
                crate::notifications::hydrate_notification(state, recipient, &mut item)
                    .await
                    .ok()?;
                let data = json!({"notification":item,"notification_type":"direct_message"});
                publisher
                    .publish(recipient, "notification_created", data.as_object()?)
                    .await
                    .ok()
            }
            .await;
            if result.is_none() {
                eprintln!("notification delivery unavailable");
            }
        }
    }
    Ok(Json(V2Response::ok_with_message(
        message,
        "direct message created",
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_attachment_only_with_safe_reply_id_and_preserves_order() {
        let input = Input::parse(&json!({"content":" \u{feff}","media_ids":[12,11],"reply_to_message_id":9007199254740991_i64})).unwrap();
        assert_eq!(input.content, "");
        assert_eq!(input.media, [12, 11]);
        assert_eq!(input.reply, Some(9007199254740991));
        assert_eq!(input.stored_content(), " ");
    }

    #[test]
    fn rejects_duplicate_out_of_range_and_malformed_attachment_ids() {
        for ids in [
            json!([1, 1]),
            json!([0]),
            json!([9007199254740992_i64]),
            json!(["1"]),
            json!(null),
        ] {
            assert!(Input::parse(&json!({"content":"body","media_ids":ids})).is_err());
        }
        assert!(Input::parse(&json!({"media_ids":[]})).is_err());
        assert!(Input::parse(&json!({"content":"x","reply_to_message_id":0})).is_err());
        assert!(
            Input::parse(&json!({"content":"x","reply_to_message_id":null}))
                .unwrap()
                .plain_content()
                .is_some()
        );
        assert!(Input::parse(&json!({"content":"你".repeat(1334)})).is_err());
    }
}
