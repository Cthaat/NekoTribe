// 私聊会话列表查询与幂等创建模块。
//
// 职责：
// 1. 分页查询当前用户参与的未删私聊会话（支持按单个 `conversation_id` 精确过滤），联表返回对方公开资料、
//    关系状态、最新未删消息摘要及基于 `n_direct_conversation_reads` 的未读数；
// 2. 幂等创建/获取两人私聊会话：校验接收者私信策略 -> 以 `(min(a,b), max(a,b))` 规范化用户对写入，
//    并处理并发插入触发的 ORA-00001 唯一键冲突，对已软删除的历史会话显式返回冲突拒绝。

use crate::{
    auth::{
        login::request_body,
        session_list::{session_pagination, SessionPage},
        session_repository::{
            nullable_text, profile_date, public_profile_json, row_number, row_text,
        },
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::{conversation_id, query},
    direct_send::{check_recipient, next_id, RecipientDenial},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{OriginalUri, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, Request},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 创建或获取私聊会话的数据库事务结果。
pub enum ConversationCreation {
    /// 会话已就绪（新建或复用已有未删会话），附带完整会话视图 JSON。
    Ready(Value),
    /// 接收者校验未通过（用户不存在、存在双向拉黑或不接收陌生人私信）。
    Denied(RecipientDenial),
    /// 两人间已存在会话记录但已被软删除，不允许直接复用。
    Deleted,
}

/// 私聊会话通用投影字段：包含会话时间戳、对方公开资料与关系、最新未删消息摘要，
/// 以及统计“对方发送、未删、且 `message_id` 大于查看者已读位点”的未读计数子查询。
const PROJECTION: &str = "SELECT c.conversation_id,c.created_at,c.updated_at,
p.user_id,p.username,p.avatar_url,p.display_name,p.bio,p.location,p.website,p.is_verified,
p.followers_count,p.following_count,p.posts_count,p.likes_count,
fn_get_user_relationship(:viewer_id,p.user_id) AS relation,
lm.message_id AS last_message_id,lm.content AS last_message_content,
COALESCE(lu.display_name,lu.username) AS last_message_author,lm.created_at AS last_message_at,
(SELECT COUNT(*) FROM n_direct_messages dm
 LEFT JOIN n_direct_conversation_reads r ON r.conversation_id=dm.conversation_id AND r.user_id=:viewer_id
 WHERE dm.conversation_id=c.conversation_id AND dm.sender_id<>:viewer_id
 AND dm.is_deleted=0 AND dm.message_id>NVL(r.last_read_message_id,0)) AS unread_count";
/// 会话主查询 FROM/WHERE 子句：按查看者身份动态定位对端用户（`user_low_id` 与 `user_high_id` 的另一侧），
/// 并过滤已删除会话与非参与方。
const FROM: &str = " FROM n_direct_conversations c
JOIN v_user_profile_public p ON p.user_id=CASE WHEN c.user_low_id=:viewer_id THEN c.user_high_id ELSE c.user_low_id END
LEFT JOIN n_direct_messages lm ON lm.message_id=c.last_message_id AND lm.is_deleted=0
LEFT JOIN n_users lu ON lu.user_id=lm.sender_id
WHERE c.is_deleted=0 AND (c.user_low_id=:viewer_id OR c.user_high_id=:viewer_id)";
/// 按规范化无序用户对 `(low_id, high_id)` 查找既有私聊会话及其软删标记。
const PAIR: &str = "SELECT conversation_id,is_deleted FROM n_direct_conversations
WHERE user_low_id=:low_id AND user_high_id=:high_id";

/// 将单条会话查询行转换为响应 JSON：规范化对端头像 URL，并对最新消息正文提取可见文本。
fn map_conversation(row: &DbRow, storage: &StorageUrlPolicy) -> Result<Value, DbError> {
    let date = |key| {
        nullable_text(row, key)
            .map(|value| profile_date(&value))
            .unwrap_or_default()
    };
    let mut participant = public_profile_json(row);
    let avatar = storage
        .normalize_avatar(participant["avatar_url"].as_str().unwrap_or_default())
        .map_err(|_| DbError::SchemaNotReady)?;
    participant["avatar_url"] = avatar.into();
    let last = row_number(row, "LAST_MESSAGE_ID");
    // 仅当存在未删除的最新消息时输出 `last_message` 对象，否则返回 `null`。
    let last_message = if last > 0 {
        json!({"message_id":last,"content":crate::direct_extras::visible_content(&row_text(row,"LAST_MESSAGE_CONTENT")),
            "author_name":row_text(row,"LAST_MESSAGE_AUTHOR"),"created_at":date("LAST_MESSAGE_AT")})
    } else {
        Value::Null
    };
    Ok(
        json!({"conversation_id":row_number(row,"CONVERSATION_ID"),"participant":participant,
        "unread_count":row_number(row,"UNREAD_COUNT"),"last_message":last_message,
        "created_at":date("CREATED_AT"),"updated_at":date("UPDATED_AT")}),
    )
}

/// 分页查询查看者的私聊会话列表及总条数；`conversation == 0` 表示不限制特定会话 ID。
///
/// 使用单条 CTE + `LEFT JOIN` 将总数 `total` 与当前页切片合并在一次查询中返回：
/// 即使请求的页码超出总页数，外层仍至少返回 1 行携带准确 `TOTAL`（此时 `CONVERSATION_ID` 为空，过滤后 `items` 为空）。
pub(crate) fn list_rows(
    connection: &oracle::Connection,
    viewer: u64,
    conversation: u64,
    page: SessionPage,
    storage: &StorageUrlPolicy,
) -> Result<(Vec<Value>, u64), DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let conversation = i64::try_from(conversation).map_err(|_| DbError::SchemaNotReady)?;
    // 排序优先按最新未删消息时间，无消息会话回退到会话 `updated_at`，并用 `conversation_id DESC` 保证全序稳定。
    let sql = format!(
        "WITH ranked AS ({PROJECTION},ROW_NUMBER() OVER
        (ORDER BY NVL(lm.created_at,c.updated_at) DESC,c.conversation_id DESC) AS rn{FROM}
        AND (:conversation_id=0 OR c.conversation_id=:conversation_id))
        SELECT r.*, t.total FROM (SELECT COUNT(*) AS total FROM ranked) t
        LEFT JOIN ranked r ON r.rn BETWEEN :start_row AND :end_row ORDER BY r.rn"
    );
    let rows = query(
        connection,
        &sql,
        BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("conversation_id".into(), DbValue::I64(conversation)),
            ("start_row".into(), DbValue::F64(page.start)),
            ("end_row".into(), DbValue::F64(page.end)),
        ]),
    )?;
    let total = rows
        .first()
        .and_then(|row| row.get("TOTAL"))
        .and_then(DbValue::as_i64)
        .and_then(|n| u64::try_from(n).ok())
        .ok_or(DbError::SchemaNotReady)?;
    // 过滤掉 `LEFT JOIN` 未命中分页区间时产生的空会话占位行。
    let items = rows
        .iter()
        .filter(|row| row_number(row, "CONVERSATION_ID") > 0)
        .map(|row| map_conversation(row, storage))
        .collect::<Result<Vec<_>, _>>()?;
    Ok((items, total))
}

/// 在单个 Oracle 事务内幂等创建或复用 `(sender, target)` 的私聊会话。
///
/// 并发安全：两人同时发起建会话时，后到达的 INSERT 会命中唯一约束 `ORA-00001`（错误码 1），
/// 此时立即回查已有会话对，确保不会返回 500；仅当最终得到 `ConversationCreation::Ready` 时提交事务。
pub(crate) fn create_row(
    connection: &oracle::Connection,
    sender: u64,
    target: u64,
    storage: &StorageUrlPolicy,
) -> Result<ConversationCreation, DbError> {
    let sender = i64::try_from(sender).map_err(|_| DbError::SchemaNotReady)?;
    let target = i64::try_from(target).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(connection);
    let result = (|| {
        // 先校验目标用户是否存在、是否拉黑或拒收陌生人私信。
        if let Some(denial) = check_recipient(connection, sender, target)? {
            return Ok(ConversationCreation::Denied(denial));
        }
        // 将无序双方 ID 归一化为 `(low_id, high_id)`，匹配表级唯一索引避免重复建双份会话。
        let pair = BindMap::from([
            ("low_id".into(), DbValue::I64(sender.min(target))),
            ("high_id".into(), DbValue::I64(sender.max(target))),
        ]);
        let read_pair = || -> Result<Option<(i64, bool)>, DbError> {
            let rows = query(connection, PAIR, pair.clone())?;
            Ok(rows.first().map(|row| {
                (
                    row_number(row, "CONVERSATION_ID"),
                    row_number(row, "IS_DELETED") != 0,
                )
            }))
        };
        let (id, deleted) = if let Some(existing) = read_pair()? {
            existing
        } else {
            let id = next_id(
                connection,
                "SELECT seq_direct_conversation_id.NEXTVAL AS id FROM dual",
            )?;
            let mut binds = pair.clone();
            binds.extend([
                ("conversation_id".into(), DbValue::I64(id)),
                ("sender_id".into(), DbValue::I64(sender)),
            ]);
            match tx.execute("INSERT INTO n_direct_conversations (conversation_id,user_low_id,user_high_id,created_by)
                VALUES (:conversation_id,:low_id,:high_id,:sender_id)", binds) {
                Ok(result) if result.rows_affected == 1 => (id, false),
                Ok(_) => return Err(DbError::SchemaNotReady),
                // 捕获并发创建导致的 Oracle 唯一约束冲突（ORA-00001），回查竞争胜出的会话记录。
                Err(error) if matches!(&error, DbError::Oracle(e) if e.db_error().is_some_and(|e| e.code() == 1)) =>
                    read_pair()?.ok_or(error)?,
                Err(error) => return Err(error),
            }
        };
        if deleted {
            return Ok(ConversationCreation::Deleted);
        }
        // 以发起者为视角回查完整的会话投影（含对方资料、关系与未读数）。
        let sql = format!("{PROJECTION}{FROM} AND c.conversation_id=:conversation_id");
        let rows = query(
            connection,
            &sql,
            BindMap::from([
                ("viewer_id".into(), DbValue::I64(sender)),
                ("conversation_id".into(), DbValue::I64(id)),
            ]),
        )?;
        Ok(ConversationCreation::Ready(map_conversation(
            rows.first().ok_or(DbError::SchemaNotReady)?,
            storage,
        )?))
    })();
    match result {
        Ok(ready @ ConversationCreation::Ready(_)) => match tx.commit() {
            Ok(()) => Ok(ready),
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

/// 为私聊会话相关响应统一附加 `Cache-Control: private, no-store`，防止私密会话数据被缓存。
fn private(response: impl IntoResponse) -> Response {
    let mut response = response.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// Axum HTTP 处理器：分页获取当前登录用户的私聊会话列表。
pub(crate) async fn list(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    private(list_inner(&state, &headers, uri.query().unwrap_or_default()).await)
}

/// 会话列表业务内核：校验登录态、解析分页与可选 `conversation_id` 过滤器并组装分页元信息。
async fn list_inner(
    state: &NativeState,
    headers: &HeaderMap,
    raw_query: &str,
) -> Result<Json<Value>, ApiError> {
    let viewer = crate::posts::bookmark::interaction_actor(state, headers).await?;
    let page = session_pagination(raw_query);
    let conversation = conversation_filter(raw_query)?;
    let (data, total) = state
        .repository
        .list_direct_conversations(viewer, conversation, page, &state.storage_urls)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    Ok(Json(json!({"code":200,"message":"success","data":data,
        "meta":{"page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64}})))
}

/// 解析查询串中可选的 `conversation_id` 过滤参数：未传返回 `0`（不限），重复传参或非规范 ID 返回 400。
fn conversation_filter(raw_query: &str) -> Result<u64, ApiError> {
    let url = reqwest::Url::parse(&format!("http://localhost/?{raw_query}")).expect("fixed URL");
    let mut ids = url.query_pairs().filter(|(key, _)| key == "conversation_id");
    match (ids.next(), ids.next()) {
        (None, _) => Ok(0),
        (Some((_, value)), None) => conversation_id(&value),
        _ => Err(ApiError::bad_request("conversation_id 参数错误")),
    }
}

#[test]
fn direct_conversation_filter_accepts_exactly_one_canonical_id() {
    assert_eq!(conversation_filter("page=2").unwrap(), 0);
    assert_eq!(conversation_filter("conversation_id=%37").unwrap(), 7);
    for query in ["conversation_id", "conversation_id=07", "conversation_id=7&conversation_id=7",
        "conversation_id=9007199254740992"] {
        assert!(conversation_filter(query).is_err());
    }
}

/// Axum HTTP 处理器：发起或获取与指定用户的私聊会话。
pub(crate) async fn create(State(state): State<NativeState>, request: Request<Body>) -> Response {
    private(create_inner(&state, request).await)
}

/// 创建会话业务内核：解析 `target_user_id`（兼容安全整数与规范数字字符串），拒绝自建会话，
/// 并将会话状态与接收者拒绝原因映射为对应 HTTP 响应。
async fn create_inner(
    state: &NativeState,
    request: Request<Body>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let (parts, body) = request.into_parts();
    let viewer = crate::posts::bookmark::interaction_actor(state, &parts.headers).await?;
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let input = request_body(&parts.headers, &bytes)?;
    // 兼容前端传入 JSON 整数或十进制字符串形式的 `target_user_id`，均须落在正安全整数范围内。
    let target = match &input["target_user_id"] {
        Value::Number(number) => number
            .as_f64()
            .filter(|n| {
                *n >= 1.0
                    && *n <= crate::notification_websocket::MAX_SOCKET_ID as f64
                    && n.fract() == 0.0
            })
            .map(|n| n as u64),
        Value::String(raw) => conversation_id(raw).ok(),
        _ => None,
    }
    .ok_or_else(|| ApiError::bad_request("target_user_id 参数错误"))?;
    if viewer == target {
        return Err(ApiError::bad_request("不能给自己发送私信"));
    }
    match state
        .repository
        .create_direct_conversation(viewer, target, &state.storage_urls)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
    {
        ConversationCreation::Ready(data) => Ok(Json(V2Response::ok_with_message(
            data,
            "direct conversation ready",
        ))),
        ConversationCreation::Deleted => Err(ApiError::conflict("私聊会话已删除")),
        ConversationCreation::Denied(RecipientDenial::Missing) => {
            Err(ApiError::not_found("用户不存在"))
        }
        ConversationCreation::Denied(RecipientDenial::Blocked) => {
            Err(ApiError::forbidden("无法向该用户发送私信"))
        }
        ConversationCreation::Denied(RecipientDenial::Strangers) => {
            Err(ApiError::forbidden("对方不接收陌生人私信"))
        }
    }
}
