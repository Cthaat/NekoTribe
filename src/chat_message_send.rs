#[path = "chat/idempotency.rs"]
pub(crate) mod idempotency;

use crate::{
    auth::{
        readiness,
        session_repository::{row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    chat_channel_status::lock_channel_access,
    chat_message_history::{append_details, message_json, BY_ID},
    chat_visibility::{candidate_enabled, Visibility},
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_history::{normalize_author, query},
    httpx::{errors::ApiError, response::V2Response},
    media::private_bind::{self, Target},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::Value;
use std::collections::HashSet;

pub struct Input {
    pub content: String,
    pub reply: Option<i64>,
    pub media: Vec<i64>,
    thread_root: Option<i64>,
    reserved_forward: bool,
}

pub enum Outcome {
    Created(Value),
    Forbidden,
    PublishForbidden,
    CannotSpeak,
    Unsupported,
    InvalidReply,
    InvalidThreadTarget,
    ReservedForward,
    ThreadUnavailable,
    InvalidMedia,
}

pub(crate) const ACCESS: &str = "SELECT c.group_id,c.channel_type,gm.status,
CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage
FROM n_chat_channels c JOIN n_group_members gm ON gm.group_id=c.group_id
WHERE c.channel_id=:channel_id AND gm.user_id=:user_id";
const LOCK_TARGET: &str = "SELECT message_id FROM n_chat_messages
WHERE message_id=:message_id AND channel_id=:channel_id AND group_id=:group_id AND is_deleted=0 FOR UPDATE";
const THREAD_TARGETS: &str = "SELECT m.message_id,m.thread_root_id FROM n_chat_messages m
 WHERE m.message_id IN (:first_id,:last_id) AND m.channel_id=:channel_id
 AND m.group_id=:group_id AND m.is_deleted=0";
const INSERT_THREAD: &str = "INSERT INTO n_chat_messages
(message_id,channel_id,group_id,author_id,message_type,content,reply_to_message_id,thread_root_id)
VALUES (:message_id,:channel_id,:group_id,:user_id,'text',:content,:reply,:thread_root_id)";
const MEDIA: &str = "SELECT media_id,storage_key FROM n_media_assets
WHERE media_id=:media_id AND owner_user_id=:user_id AND status='ready' FOR UPDATE";
const INSERT: &str = "INSERT INTO n_chat_messages
(message_id,channel_id,group_id,author_id,message_type,content,reply_to_message_id)
VALUES (:message_id,:channel_id,:group_id,:user_id,'text',:content,:reply)";
const ATTACH: &str =
    "INSERT INTO n_chat_message_media (chat_message_media_id,message_id,media_id,position)
VALUES (seq_chat_message_media_id.NEXTVAL,:message_id,:media_id,:position)";
const SUMMARY: &str = "UPDATE n_chat_channels SET last_message_id=:message_id,
last_message_at=CURRENT_TIMESTAMP,message_count=message_count+1,updated_at=CURRENT_TIMESTAMP
WHERE channel_id=:channel_id AND is_deleted=0";

pub(crate) fn execute(
    conn: &oracle::Connection,
    user: u64,
    channel: u64,
    input: Input,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    let channel = i64::try_from(channel).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let result = (|| {
        if input.reserved_forward && candidate_enabled() {
            return Ok(Outcome::ReservedForward);
        }
        let visibility = Visibility::load(conn)?;
        if input.reserved_forward && visibility.installed() {
            return Ok(Outcome::ReservedForward);
        }
        if input.thread_root.is_some() {
            if !thread_write_enabled() || !visibility.grant_proven() {
                return Ok(Outcome::ThreadUnavailable);
            }
            let Some(catalog) = crate::chat_thread::load_catalog() else {
                return Ok(Outcome::ThreadUnavailable);
            };
            if readiness::check_chat_threads(conn, &catalog).is_err() {
                return Ok(Outcome::ThreadUnavailable);
            }
        }
        if !lock_channel_access(conn, user, channel)? {
            return Ok(if input.thread_root.is_some() {
                Outcome::InvalidThreadTarget
            } else {
                Outcome::Forbidden
            });
        }
        let mut access = query(
            conn,
            ACCESS,
            BindMap::from([
                ("channel_id".into(), DbValue::I64(channel)),
                ("user_id".into(), DbValue::I64(user)),
            ]),
        )?;
        let access = access.pop().ok_or(DbError::SchemaNotReady)?;
        let group = row_number(&access, "GROUP_ID");
        let kind = row_text(&access, "CHANNEL_TYPE");
        let manage = row_number(&access, "CAN_MANAGE") == 1;
        if row_text(&access, "STATUS") != "active" || kind == "announcement" && !manage {
            return Ok(Outcome::CannotSpeak);
        }
        if !matches!(kind.as_str(), "text" | "announcement") {
            return Ok(Outcome::Unsupported);
        }
        if !crate::moderation::publish_policy::allowed(user, |sql, binds| query(conn, sql, binds))?
        {
            return Ok(Outcome::PublishForbidden);
        }
        let mut targets: Vec<i64> = input.thread_root.into_iter().chain(input.reply).collect();
        targets.sort_unstable();
        targets.dedup();
        for &target in &targets {
            let binds = BindMap::from([
                ("message_id".into(), DbValue::I64(target)),
                ("channel_id".into(), DbValue::I64(channel)),
                ("group_id".into(), DbValue::I64(group)),
            ]);
            if query(conn, LOCK_TARGET, binds)?.is_empty() {
                return Ok(if visibility.installed() {
                    Outcome::InvalidThreadTarget
                } else {
                    Outcome::InvalidReply
                });
            }
        }
        let requested_root = input.thread_root;
        let references_visible = || {
            thread_targets_visible(
                conn,
                &visibility,
                user,
                channel,
                group,
                &targets,
                requested_root,
            )
        };
        let mut media_locks = input.media.clone();
        media_locks.sort_unstable();
        for media in media_locks {
            let rows = query(
                conn,
                MEDIA,
                BindMap::from([
                    ("media_id".into(), DbValue::I64(media)),
                    ("user_id".into(), DbValue::I64(user)),
                ]),
            )?;
            let Some(row) = rows.first() else {
                return Ok(Outcome::InvalidMedia);
            };
            if !private_bind::can_attach(&tx, row, DbValue::I64(media), Target::Chat)? {
                return Ok(Outcome::InvalidMedia);
            }
        }
        // Blocks can change while a media row is locked by another transaction.
        // Evaluate the targets together after acquiring every lock and before any DML.
        if !references_visible()? {
            return Ok(Outcome::InvalidThreadTarget);
        }
        let ids = query(
            conn,
            "SELECT seq_chat_message_id.NEXTVAL AS id FROM dual",
            BindMap::new(),
        )?;
        let id = ids
            .first()
            .map(|row| row_number(row, "ID"))
            .filter(|id| (1..=9_007_199_254_740_991).contains(id))
            .ok_or(DbError::SchemaNotReady)?;
        let channel_message = || {
            BindMap::from([
                ("message_id".into(), DbValue::I64(id)),
                ("channel_id".into(), DbValue::I64(channel)),
            ])
        };
        let mut binds = channel_message();
        binds.extend([
            ("group_id".into(), DbValue::I64(group)),
            ("user_id".into(), DbValue::I64(user)),
            ("content".into(), DbValue::String(input.content)),
            (
                "reply".into(),
                input.reply.map_or(DbValue::Null, DbValue::I64),
            ),
        ]);
        let insert = if let Some(thread_root) = input.thread_root {
            binds.insert("thread_root_id".into(), DbValue::I64(thread_root));
            INSERT_THREAD
        } else {
            INSERT
        };
        write_one(&tx, insert, binds)?;
        for (index, media) in input.media.into_iter().enumerate() {
            write_one(
                &tx,
                ATTACH,
                BindMap::from([
                    ("message_id".into(), DbValue::I64(id)),
                    ("media_id".into(), DbValue::I64(media)),
                    ("position".into(), DbValue::I64((index + 1) as i64)),
                ]),
            )?;
        }
        write_one(&tx, SUMMARY, channel_message())?;
        let message = visible_message(conn, &visibility, user, channel, id, manage, storage)?;
        if !references_visible()? {
            return Ok(Outcome::InvalidThreadTarget);
        }
        let Some(message) = message else {
            return if requested_root.is_some() {
                Ok(Outcome::InvalidThreadTarget)
            } else {
                Err(DbError::SchemaNotReady)
            };
        };
        // A suppressed quote in the response must not hide a persisted reference.
        if visibility.installed()
            && input
                .reply
                .is_some_and(|reply| message["reply_to"]["message_id"].as_i64() != Some(reply))
        {
            return Ok(Outcome::InvalidThreadTarget);
        }
        Ok(Outcome::Created(message))
    })();
    match result {
        Ok(outcome @ Outcome::Created(_)) => match tx.commit() {
            Ok(()) => Ok(outcome),
            Err(err) => {
                let _ = tx.rollback();
                Err(err)
            }
        },
        result => {
            tx.rollback()?;
            result
        }
    }
}

pub(crate) fn write_one(tx: &impl Transaction, sql: &str, binds: BindMap) -> Result<(), DbError> {
    if tx.execute(sql, binds)? != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

pub(crate) fn read_message(
    conn: &oracle::Connection,
    user: i64,
    channel: i64,
    id: i64,
    manage: bool,
    storage: &StorageUrlPolicy,
) -> Result<Value, DbError> {
    let visibility = Visibility::load(conn)?;
    visible_message(conn, &visibility, user, channel, id, manage, storage)?
        .ok_or(DbError::SchemaNotReady)
}

pub(crate) fn visible_message(
    conn: &oracle::Connection,
    visibility: &Visibility,
    user: i64,
    channel: i64,
    id: i64,
    manage: bool,
    storage: &StorageUrlPolicy,
) -> Result<Option<Value>, DbError> {
    let rows = visibility.query(
        conn,
        BY_ID,
        BindMap::from([
            ("message_id".into(), DbValue::I64(id)),
            ("channel_id".into(), DbValue::I64(channel)),
            ("viewer_id".into(), DbValue::I64(user)),
        ]),
        user,
        Some(channel),
    )?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let mut message = message_json(row, user, manage)?;
    normalize_author(&mut message, storage)?;
    append_details(
        conn,
        user,
        &rows,
        std::slice::from_mut(&mut message),
        storage,
    )?;
    Ok(Some(message))
}

fn thread_targets_visible(
    conn: &oracle::Connection,
    visibility: &Visibility,
    viewer: i64,
    channel: i64,
    group: i64,
    targets: &[i64],
    root: Option<i64>,
) -> Result<bool, DbError> {
    let Some((&first, &last)) = targets.first().zip(targets.last()) else {
        return Ok(true);
    };
    if !visibility.installed() {
        return Ok(true);
    }
    let marker = if visibility.grant_proven() {
        "/* exact */"
    } else {
        "/* child:m */"
    };
    let rows = visibility.query(
        conn,
        &format!("{THREAD_TARGETS} {marker}"),
        BindMap::from([
            ("first_id".into(), DbValue::I64(first)),
            ("last_id".into(), DbValue::I64(last)),
            ("channel_id".into(), DbValue::I64(channel)),
            ("group_id".into(), DbValue::I64(group)),
        ]),
        viewer,
        Some(channel),
    )?;
    Ok(rows.len() == targets.len()
        && rows.iter().all(|row| {
            same_topic(
                row_number(row, "MESSAGE_ID"),
                row.get("THREAD_ROOT_ID").and_then(DbValue::as_i64),
                root,
            )
        }))
}

fn same_topic(message: i64, parent: Option<i64>, requested_root: Option<i64>) -> bool {
    match requested_root {
        Some(root) if message != root => parent == Some(root),
        _ => parent.is_none(),
    }
}

fn thread_write_enabled() -> bool {
    std::env::var("NEKOTRIBE_B22_THREAD_WRITE").as_deref() != Ok("0")
}

fn thread_unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "话题写入暂不可用")
}

fn reserved_forward() -> ApiError {
    ApiError::bad_request("不支持独立转发")
}

fn parse(raw: &[u8], candidate: bool) -> Result<Input, ApiError> {
    let body: Value =
        serde_json::from_slice(raw).map_err(|_| ApiError::bad_request("请求体格式错误"))?;
    let body = body
        .as_object()
        .ok_or_else(|| ApiError::bad_request("请求体格式错误"))?;
    let has_forward = body.contains_key("forward_from_message_id");
    if has_forward && candidate {
        return Err(reserved_forward());
    }
    let thread_root = body
        .get("thread_root_id")
        .map(|value| {
            value
                .as_i64()
                .filter(|id| (1..=9_007_199_254_740_991).contains(id))
                .ok_or_else(|| ApiError::bad_request("thread_root_id 参数错误"))
        })
        .transpose()?;
    let content = match body.get("content") {
        None | Some(Value::Null) => "",
        Some(value) => value
            .as_str()
            .ok_or_else(|| ApiError::bad_request("content 参数错误"))?,
    }
    .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}');
    if content.len() > 4000 {
        return Err(ApiError::bad_request("content 超过最大长度"));
    }
    let id = |value: &Value| {
        value
            .as_f64()
            .filter(|v| (1.0..=9_007_199_254_740_991.0).contains(v) && v.fract() == 0.0)
            .map(|v| v as i64)
    };
    let reply = body
        .get("reply_to_message_id")
        .filter(|v| !v.is_null())
        .map(|v| id(v).ok_or_else(|| ApiError::bad_request("reply_to_message_id 参数错误")))
        .transpose()?;
    let mut media = Vec::new();
    if let Some(value) = body.get("media_ids") {
        let invalid = || ApiError::bad_request("media_ids 参数错误");
        let items = value
            .as_array()
            .filter(|items| items.len() <= 32)
            .ok_or_else(invalid)?;
        let mut seen = HashSet::new();
        for value in items {
            let id = id(value)
                .filter(|id| seen.insert(*id))
                .ok_or_else(invalid)?;
            media.push(id);
        }
    }
    if content.is_empty() && media.is_empty() {
        return Err(ApiError::bad_request("消息内容或附件不能为空"));
    }
    Ok(Input {
        content: content.to_owned(),
        reply,
        media,
        thread_root,
        reserved_forward: has_forward,
    })
}

async fn create(
    state: &NativeState,
    user: u64,
    channel: u64,
    input: Input,
) -> Result<Value, ApiError> {
    let thread_requested = input.thread_root.is_some();
    let outcome = state
        .repository
        .send_chat_message(user, channel, input, &state.storage_urls)
        .await
        .map_err(|_| {
            if thread_requested {
                thread_unavailable()
            } else {
                ApiError::server_error("服务器内部错误")
            }
        })?;
    let message = match outcome {
        Outcome::Created(message) => message,
        Outcome::PublishForbidden => {
            return Err(ApiError::forbidden(
                crate::moderation::publish_policy::message(),
            ))
        }
        Outcome::Forbidden => return Err(ApiError::forbidden("无权访问该聊天频道")),
        Outcome::CannotSpeak => return Err(ApiError::forbidden("当前群组状态不允许发送消息")),
        Outcome::Unsupported => return Err(ApiError::bad_request("该频道类型暂不支持文字消息")),
        Outcome::InvalidReply => return Err(ApiError::bad_request("回复消息不存在")),
        Outcome::InvalidThreadTarget => return Err(ApiError::not_found("聊天消息不存在")),
        Outcome::ThreadUnavailable => return Err(thread_unavailable()),
        Outcome::ReservedForward => return Err(reserved_forward()),
        Outcome::InvalidMedia => return Err(ApiError::bad_request("附件不存在或无权使用")),
    };
    Ok(message)
}

async fn publish(state: &NativeState, channel: u64, message: Value) -> Value {
    if let Some(id) = message["message_id"].as_u64() {
        crate::unread_events::audience_changed(crate::unread_events::Audience::ChannelMessage(
            channel, id,
        ));
    }
    if let Some(publisher) = &state.notification_publisher {
        if publisher
            .publish_chat_message(channel, &message)
            .await
            .is_err()
        {
            tracing::warn!("chat message delivery unavailable");
        }
    }
    message
}

pub(crate) async fn send(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    Extension(local): Extension<idempotency::Local>,
    shared: Option<Extension<idempotency::Shared>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        let (user, channel) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let bytes = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体格式错误"))?;
        let input = parse(&bytes, candidate_enabled())?;
        let message =
            if let Some(request) = idempotency::Request::parse(&headers, user, channel, &bytes)? {
                let store = idempotency::Store::open(shared.map(|Extension(s)| s), local).await?;
                // A lost HTTP response must not cancel a pending Oracle write or its receipt.
                tokio::spawn(async move {
                    let write = create(&state, user, channel, input);
                    match idempotency::once(store, request, write).await? {
                        idempotency::Receipt::Created(message) => {
                            Ok(publish(&state, channel, message).await)
                        }
                        idempotency::Receipt::Replay(message) => {
                            let allowed = state
                                .repository
                                .can_read_chat_channel(user, channel)
                                .await
                                .map_err(|_| idempotency::unavailable())?;
                            if !allowed {
                                return Err(ApiError::forbidden("无权访问该聊天频道"));
                            }
                            Ok(message)
                        }
                    }
                })
                .await
                .map_err(|_| idempotency::unavailable())??
            } else {
                let message = create(&state, user, channel, input).await?;
                publish(&state, channel, message).await
            };
        Ok::<_, ApiError>(Json(V2Response::ok_with_message(
            message,
            "chat message created",
        )))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_optional_thread_id_and_rejects_reserved_field_by_presence() {
        assert_eq!(
            parse(br#"{"content":"hi","thread_root_id":4}"#, true)
                .unwrap()
                .thread_root,
            Some(4),
        );
        for body in [
            br#"{"content":"hi","thread_root_id":null}"#.as_slice(),
            br#"{"content":"hi","thread_root_id":0}"#,
            br#"{"content":"hi","thread_root_id":9007199254740992}"#,
            br#"{"forward_from_message_id":4}"#,
            br#"{"content":"hi","forward_from_message_id":4}"#,
            br#"{"content":"hi","forward_from_message_id":null}"#,
        ] {
            assert!(parse(body, true).is_err());
        }
        assert!(
            parse(
                br#"{"content":"legacy","forward_from_message_id":null}"#,
                false
            )
            .unwrap()
            .reserved_forward
        );
    }

    #[test]
    fn rejects_nested_roots_and_cross_thread_quotes() {
        assert!(same_topic(4, None, Some(4)));
        assert!(same_topic(8, Some(4), Some(4)));
        assert!(!same_topic(4, Some(2), Some(4)));
        assert!(!same_topic(8, Some(2), Some(4)));
        assert!(!same_topic(8, None, Some(4)));
        assert!(!same_topic(8, Some(4), None));
    }

    #[test]
    fn parses_attachment_only_and_rejects_duplicate_or_invalid_ids() {
        assert_eq!(
            parse(br#"{"media_ids":[8,7]}"#, false).unwrap().media,
            vec![8, 7]
        );
        for input in [
            br#"{"media_ids":[8,8]}"#.as_slice(),
            br#"{"content":"hi","reply_to_message_id":1.5}"#,
            br#"{"content":" "}"#,
        ] {
            assert!(parse(input, false).is_err());
        }
    }
}
