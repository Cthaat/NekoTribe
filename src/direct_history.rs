// 私聊历史消息分页查询与跨模块通用工具模块。
//
// 职责：
// 1. 实现私聊会话历史消息的分页查询、多维度搜索过滤（复用 `chat_message_search`）、
//    扩展元数据富化（媒体/回复/表情反应）以及第 1 页非搜索访问时的自动已读位点推进；
// 2. 导出 `query`、`map_message`、`conversation_id`、`normalize_author` 等公共底层函数，
//    供群组聊天与私聊其他子模块（发送、删除、话题、可见性等）共享。

use crate::{
    auth::{
        session_list::{SessionPage, session_pagination},
        session_repository::{
            nullable_text, profile_date, public_profile_json, row_number, row_text,
        },
        sessions::NativeState,
    },
    chat_message_search::{Scope, Search},
    db::{
        oracle::{BindMap, DbError, bind_refs, bind_values},
        row::{DbRow, oracle_row_to_db_row},
        tx::OracleTx,
        value::DbValue,
    },
    direct_read::{self, ReadAdvance},
    httpx::errors::ApiError,
};
use axum::{
    Json,
    extract::{OriginalUri, Path, State},
    http::{HeaderMap, HeaderValue, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

/// 私聊历史单页查询结果。
pub struct HistoryPage {
    /// 按时间正序（旧到新）排列的当前页消息 JSON 列表。
    pub messages: Vec<Value>,
    /// 符合当前搜索过滤条件的未删除消息总数。
    pub total: u64,
    /// 若本次查询推进了查看者的已读位点，则携带待发布的已读推进通知载荷。
    pub advance: Option<ReadAdvance>,
}

/// 私聊历史查询事务结果：`None` 表示会话不存在或当前用户无权访问。
pub type DirectHistory = Option<HistoryPage>;
/// 统计会话内符合搜索条件（`{search}` 占位符）且作者资料可见的未删消息总数。
const COUNT: &str = "SELECT COUNT(*) AS total FROM n_direct_messages dm
JOIN v_user_profile_public u ON u.user_id=dm.sender_id
WHERE dm.conversation_id=:conversation_id AND dm.is_deleted=0{search}";
/// 分页查询 SQL：内层按 `(created_at DESC, message_id DESC)` 计算行号切取第 N 页最新消息，
/// 外层再反转为 `(created_at ASC, message_id ASC)` 顺序输出，便于聊天窗口自上而下展示。
const PAGE: &str = "SELECT * FROM (
    SELECT dm.message_id,dm.conversation_id,dm.sender_id AS user_id,dm.content,dm.is_deleted,
        dm.created_at,dm.updated_at,dm.edited_at,dm.deleted_at,
        u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,
        u.followers_count,u.following_count,u.posts_count,u.likes_count,
        fn_get_user_relationship(:viewer_id,u.user_id) AS relation,
        ROW_NUMBER() OVER (ORDER BY dm.created_at DESC,dm.message_id DESC) AS rn
    FROM n_direct_messages dm JOIN v_user_profile_public u ON u.user_id=dm.sender_id
    WHERE dm.conversation_id=:conversation_id AND dm.is_deleted=0{search}
) WHERE rn BETWEEN :start_row AND :end_row ORDER BY created_at ASC,message_id ASC";

/// 通用 Oracle 命名参数查询封装：绑定 `BindMap` 并把游标结果集收集为 `Vec<DbRow>`。
pub(crate) fn query(
    connection: &oracle::Connection,
    sql: &str,
    binds: BindMap,
) -> Result<Vec<DbRow>, DbError> {
    let values = bind_values(binds);
    let refs = bind_refs(&values);
    connection
        .query_named(sql, &refs)?
        .map(|row| oracle_row_to_db_row(&row?))
        .collect()
}

/// 将单条私聊消息行映射为 API JSON，解析可见正文、作者资料与当前查看者的 `can_delete` 权限标记。
pub(crate) fn map_message(row: &DbRow, viewer: i64) -> Value {
    let date = |column| nullable_text(row, column).map(|value| profile_date(&value));
    let content = row_text(row, "CONTENT");
    json!({
        "message_id": row_number(row, "MESSAGE_ID"),
        "conversation_id": row_number(row, "CONVERSATION_ID"),
        "content": crate::direct_extras::visible_content(&content),
        "author": public_profile_json(row),
        "is_deleted": row_number(row, "IS_DELETED") == 1,
        "can_delete": row_number(row, "USER_ID") == viewer,
        "created_at": date("CREATED_AT").unwrap_or_default(),
        "updated_at": date("UPDATED_AT").unwrap_or_default(),
        "edited_at": date("EDITED_AT"),
        "deleted_at": date("DELETED_AT"),
    })
}

/// 在单个 Oracle 事务内执行私聊历史分页查询、可选扩展元数据富化与首页自动已读推进。
///
/// 关键逻辑：
/// - 先通过 `locked_recipient` 校验会话成员身份并锁定会话行，既防止越权读取也序列化并发已读更新；
/// - 仅当 `mark_read == true`、未启用任何搜索过滤且处于第 1 页时，以本页末条（最新）消息 ID 推进已读游标，
///   防止搜索或翻阅旧页误把未读新消息标记为已读。
pub(crate) fn execute(
    connection: &oracle::Connection,
    viewer: u64,
    conversation: u64,
    page: SessionPage,
    mark_read: bool,
    search: &Search,
) -> Result<DirectHistory, DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let conversation = i64::try_from(conversation).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(connection);
    let result = (|| {
        // 验证查看者是该未删会话成员并加锁；无权或会话不存在直接返回 `Ok(None)` 触发 403。
        let Some(recipient) = crate::direct_send::locked_recipient(&tx, viewer, conversation)?
        else {
            return Ok(None);
        };
        // 拼装统一的搜索谓词与参数绑定，同时用于 COUNT 与分页查询以保证口径一致。
        let mut binds = BindMap::from([("conversation_id".into(), DbValue::I64(conversation))]);
        let predicates = search.predicates(Scope::Direct, &mut binds);
        let count = query(
            connection,
            &COUNT.replace("{search}", &predicates),
            binds.clone(),
        )?;
        let total = count
            .first()
            .map(|row| row_number(row, "TOTAL"))
            .and_then(|n| u64::try_from(n).ok())
            .ok_or(DbError::SchemaNotReady)?;
        binds.extend([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("start_row".into(), DbValue::F64(page.start)),
            ("end_row".into(), DbValue::F64(page.end)),
        ]);
        let rows = query(connection, &PAGE.replace("{search}", &predicates), binds)?;
        let mut messages: Vec<_> = rows.iter().map(|row| map_message(row, viewer)).collect();
        // 当数据库已安装私聊扩展表（附件/回复/表情反应）时批量补齐消息附加字段。
        if !messages.is_empty() && crate::direct_extras::metadata_ready(connection, true)? {
            crate::direct_extras::enrich(&tx, viewer, &mut messages)?;
        }
        let mut advance = None;
        // 仅在非搜索模式的第 1 页且显式/默认允许 `mark_read` 时，以本页正序末尾（最新）消息推进已读位点。
        if mark_read && search.is_empty() && page.page == 1.0 {
            if let Some(last) = rows.last() {
                let message = u64::try_from(row_number(last, "MESSAGE_ID"))
                    .map_err(|_| DbError::SchemaNotReady)?;
                if direct_read::advance(&tx, viewer, conversation, message)? {
                    advance = Some(ReadAdvance { recipient, message });
                }
            }
        }
        Ok(Some(HistoryPage {
            messages,
            total,
            advance,
        }))
    })();
    match result {
        Ok(Some(history)) => match tx.commit() {
            Ok(()) => Ok(Some(history)),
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

/// Axum HTTP 处理器：分页拉取指定私聊会话的历史消息，响应强制 `Cache-Control: private, no-store`。
pub(crate) async fn list(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let mut response = list_inner(&state, &raw, uri.query().unwrap_or_default(), &headers)
        .await
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 私聊历史查询业务内核：校验登录态与路径/搜索/已读参数，事务提交后发布已读回执，并统一规范化作者头像 URL。
async fn list_inner(
    state: &NativeState,
    raw: &str,
    query: &str,
    headers: &HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let user = crate::posts::bookmark::interaction_actor(state, headers).await?;
    let conversation = conversation_id(raw)?;
    let page = session_pagination(query);
    let internal_error = || ApiError::server_error("服务器内部错误");
    let search = Search::parse(query)?;
    // 搜索模式下即使传入 `mark_read=true` 也不推进已读，避免搜索旧消息造成未读数错误清零。
    let mark_read = mark_read_option(query)? && search.is_empty();
    let HistoryPage {
        mut messages,
        total,
        advance,
    } = state
        .repository
        .list_direct_history(user, conversation, page, mark_read, search)
        .await
        .map_err(|_| internal_error())?
        .ok_or_else(|| ApiError::forbidden("无权访问该私聊会话"))?;
    // 若事务推进了已读位点，异步通知未读计数模块与对端已读回执。
    direct_read::publish(state, user, conversation, advance).await;
    for message in &mut messages {
        normalize_author(message, &state.storage_urls).map_err(|_| internal_error())?;
    }
    Ok(Json(json!({
        "code": 200, "message": "success", "data": messages,
        "meta": {"page": page.page, "page_size": page.page_size, "total": total, "has_next": page.end < total as f64}
    })))
}

/// 解析 `mark_read` 查询参数：缺省为 `true`（兼容旧客户端默认打开即已读），仅接受单个 `true`/`false`。
fn mark_read_option(query: &str) -> Result<bool, ApiError> {
    let invalid = || ApiError::bad_request("mark_read 参数错误");
    let uri = reqwest::Url::parse(&format!("http://localhost/?{query}")).map_err(|_| invalid())?;
    let mut options = uri.query_pairs().filter(|(key, _)| key == "mark_read");
    let value = match options.next().as_ref().map(|(_, value)| value.as_ref()) {
        None | Some("true") => true,
        Some("false") => false,
        _ => return Err(invalid()),
    };
    if options.next().is_some() {
        return Err(invalid());
    }
    Ok(value)
}

/// 严格校验规范的正整数会话/消息 ID：禁止前导零、非 ASCII 数字或超出 `MAX_SOCKET_ID`。
pub(crate) fn conversation_id(raw: &str) -> Result<u64, ApiError> {
    raw.parse::<u64>()
        .ok()
        .filter(|id| {
            *id > 0
                && *id <= crate::notification_websocket::MAX_SOCKET_ID
                && !raw.starts_with('0')
                && raw.bytes().all(|b| b.is_ascii_digit())
        })
        .ok_or_else(|| ApiError::bad_request("conversation_id 参数错误"))
}

/// 依据 `StorageUrlPolicy` 就地规范化消息 JSON 内 `author.avatar_url` 字段。
pub(crate) fn normalize_author(
    message: &mut Value,
    storage: &crate::auth::storage_urls::StorageUrlPolicy,
) -> Result<(), DbError> {
    let author = message["author"]
        .as_object_mut()
        .ok_or(DbError::SchemaNotReady)?;
    let avatar = author
        .get("avatar_url")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let normalized = storage
        .normalize_avatar(avatar)
        .map_err(|_| DbError::SchemaNotReady)?;
    author.insert("avatar_url".into(), normalized.into());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::mark_read_option;

    #[test]
    fn legacy_history_marks_unless_explicitly_disabled() {
        assert!(mark_read_option("page=1").unwrap());
        assert!(mark_read_option("mark_read=true").unwrap());
        assert!(!mark_read_option("mark_read=false&page=1").unwrap());
        assert!(mark_read_option("mark_read=invalid").is_err());
        assert!(mark_read_option("mark_read=false&mark_read=true").is_err());
    }
}
