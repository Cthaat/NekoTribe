// 频道历史消息分页查询、单条消息序列化及媒体/表情回应批量装配模块。
// 核心流程：在事务内先锁频道访问权限，按倒序截取目标分页后再按时间正序输出，支持关键词/发送者/时间搜索，
// 批量回填媒体附件与表情回应；浏览无搜索条件的第一页时自动单调推进当前用户的频道已读游标。
// 同时导出 `BY_ID`、`message_json`、`append_details` 供发送消息、编辑/回应与话题读取模块复用。

use crate::{
    auth::{
        session_list::{session_pagination, SessionPage},
        session_repository::{
            media_json, nullable_text, profile_date, public_profile_json, row_number, row_text,
        },
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    chat_channel_status::lock_channel_access,
    chat_message_search::{Scope, Search},
    chat_visibility::Visibility,
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::{normalize_author, query},
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use std::collections::HashMap;

/// 频道历史分页结果类型别名：`None` 表示无权访问频道，否则返回 `(消息 JSON 列表, 命中总数)`。
pub type History = Option<(Vec<Value>, u64)>;

/// 已提交事务的历史查询返回值：除分页结果外，还标记本次是否实际推进了已读游标以便上层决定是否触发未读通知。
pub(crate) struct CommittedHistory {
    pub page: (Vec<Value>, u64),
    pub cursor_advanced: bool,
}

/// 浏览首页时使用的单调已读推进 `MERGE`：仅当目标 `message_id` 严格大于既有游标时更新，
/// 使 `rows_affected > 0` 可准确区分“游标推进”与“重复浏览最新页”。
const ADVANCE_READ: &str = "MERGE INTO n_chat_channel_reads r USING
(SELECT :channel_id AS channel_id,:user_id AS user_id,:message_id AS message_id FROM dual) src
ON (r.channel_id=src.channel_id AND r.user_id=src.user_id)
WHEN MATCHED THEN UPDATE SET r.last_read_message_id=src.message_id,r.last_read_at=CURRENT_TIMESTAMP
WHERE NVL(r.last_read_message_id,0)<src.message_id
WHEN NOT MATCHED THEN INSERT (channel_id,user_id,last_read_message_id,last_read_at)
VALUES (src.channel_id,src.user_id,src.message_id,CURRENT_TIMESTAMP)";

/// 当首页重刷未推进已读游标时，仅刷新 `last_read_at` 以保持阅读活跃时间戳最新。
const TOUCH_READ: &str = "UPDATE n_chat_channel_reads SET last_read_at=CURRENT_TIMESTAMP
WHERE channel_id=:channel_id AND user_id=:user_id";

/// 频道消息总数统计模板：`{search}` 由 `Search::predicates` 动态替换，`/* child:m */` 供 `Visibility::query` 改写。
const COUNT: &str = "SELECT COUNT(*) AS total FROM n_chat_messages m
JOIN v_user_profile_public u ON u.user_id=m.author_id
WHERE m.channel_id=:channel_id AND m.is_deleted=0/* child:m */{search}";

/// 频道历史分页主查询模板：内层按最新倒序编号分页，外层按时间正序输出以符合聊天时间线阅读顺序；
/// 内含 `/* thread fields */`、`/* quote */`、`/* child:m */` 占位注释供 `Visibility::query` 改写话题字段与可见性。
const PAGE: &str = "WITH message_page AS (
  SELECT m.message_id,m.channel_id,m.group_id,m.author_id AS user_id,m.message_type,m.content,
m.is_pinned,m.is_deleted,m.created_at,m.updated_at,m.edited_at,m.deleted_at/* thread fields */,
u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,
u.followers_count,u.following_count,u.posts_count,u.likes_count,
fn_get_user_relationship(:viewer_id,u.user_id) AS relation,
rm.message_id AS reply_id,rm.content AS reply_content,COALESCE(ru.display_name,ru.username) AS reply_author_name,
  ROW_NUMBER() OVER (ORDER BY m.created_at DESC,m.message_id DESC) AS rn
  FROM n_chat_messages m
  JOIN v_user_profile_public u ON u.user_id=m.author_id
  LEFT JOIN n_chat_messages rm ON rm.message_id=m.reply_to_message_id AND rm.channel_id=m.channel_id AND rm.is_deleted=0/* quote */
  LEFT JOIN n_users ru ON ru.user_id=rm.author_id
  WHERE m.channel_id=:channel_id AND m.is_deleted=0/* child:m */{search}
)
SELECT mp.*, totals.total FROM ({count}) totals
LEFT JOIN message_page mp ON mp.rn BETWEEN :start_row AND :end_row
ORDER BY mp.created_at ASC,mp.message_id ASC";

/// 按 `channel_id` 与 `message_id` 回查单条完整可见消息的共用 SQL（供发消息与消息变更后复用）。
pub(crate) const BY_ID: &str = "SELECT m.message_id,m.channel_id,m.group_id,m.author_id AS user_id,m.message_type,m.content,
m.is_pinned,m.is_deleted,m.created_at,m.updated_at,m.edited_at,m.deleted_at/* thread fields */,
u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,
u.followers_count,u.following_count,u.posts_count,u.likes_count,
fn_get_user_relationship(:viewer_id,u.user_id) AS relation,
rm.message_id AS reply_id,rm.content AS reply_content,COALESCE(ru.display_name,ru.username) AS reply_author_name
  FROM n_chat_messages m
  JOIN v_user_profile_public u ON u.user_id=m.author_id
  LEFT JOIN n_chat_messages rm ON rm.message_id=m.reply_to_message_id AND rm.channel_id=m.channel_id AND rm.is_deleted=0/* quote */
  LEFT JOIN n_users ru ON ru.user_id=rm.author_id
WHERE m.channel_id=:channel_id AND m.message_id=:message_id AND m.is_deleted=0/* child:m */";

/// 查询调用者在当前频道是否具备管理权限 `can_manage`（在持有群组/成员锁后调用）。
const ACCESS: &str = "SELECT CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage
FROM n_chat_channels c JOIN n_groups g ON g.group_id=c.group_id
JOIN n_group_members gm ON gm.group_id=c.group_id AND gm.user_id=:user_id
WHERE c.channel_id=:channel_id AND c.is_deleted=0 AND g.is_active=1 AND g.is_deleted=0
AND gm.status IN ('active','muted') AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))";

/// 批量查询整页消息关联的媒体附件 SQL 模板（`%s` 运行期替换为绑定参数列表），按消息内附件位置有序。
const MEDIA: &str = "SELECT a.message_id,ma.media_id,ma.media_type,ma.file_name,ma.public_url,ma.file_size,ma.mime_type,
ma.width,ma.height,ma.duration,ma.thumbnail_url,ma.alt_text,ma.description,ma.status,ma.created_at
FROM n_chat_message_media a JOIN n_media_assets ma ON ma.media_id=a.media_id
WHERE a.message_id IN (%s) ORDER BY a.message_id,a.position,a.chat_message_media_id";

/// 批量聚合整页消息的表情回应统计与当前用户表态标记 `reacted_by_me` 的 SQL 模板。
const REACTIONS: &str = "SELECT message_id,emoji,COUNT(*) AS reaction_count,
MAX(CASE WHEN user_id=:viewer_id THEN 1 ELSE 0 END) AS reacted_by_me
FROM n_chat_message_reactions WHERE message_id IN (%s)
GROUP BY message_id,emoji ORDER BY message_id,reaction_count DESC,emoji ASC";

/// 将单条消息查询行转换为基础 JSON 结构（`media` 与 `reactions` 预置为空数组等待批量回填）。
/// 仅当 `REPLY_ID` 非空时组装 `reply_to`，避免不可见或已删引用泄露残留正文；按话题列是否存在附加话题元字段。
pub(crate) fn message_json(row: &DbRow, viewer: i64, manage: bool) -> Result<Value, DbError> {
    let kind = row_text(row, "MESSAGE_TYPE");
    if !matches!(kind.as_str(), "text" | "system") {
        return Err(DbError::SchemaNotReady);
    }
    let date = |key| nullable_text(row, key).map(|value| profile_date(&value));
    let reply = row.get("REPLY_ID").and_then(DbValue::as_i64).map(|id| json!({
        "message_id": id, "content": row_text(row, "REPLY_CONTENT"), "author_name": row_text(row, "REPLY_AUTHOR_NAME")
    }));
    let mut message = json!({
        "message_id":row_number(row,"MESSAGE_ID"), "channel_id":row_number(row,"CHANNEL_ID"),
        "group_id":row_number(row,"GROUP_ID"), "message_type":kind, "content":row_text(row,"CONTENT"),
        "author":public_profile_json(row), "reply_to":reply, "media":[], "reactions":[],
        "is_pinned":row_number(row,"IS_PINNED")==1, "is_deleted":row_number(row,"IS_DELETED")==1,
        "can_delete":manage || row_number(row,"USER_ID")==viewer, "can_pin":manage,
        "created_at":date("CREATED_AT").unwrap_or_default(), "updated_at":date("UPDATED_AT").unwrap_or_default(),
        "edited_at":date("EDITED_AT"), "deleted_at":date("DELETED_AT"),
    });
    // 仅当 `Visibility::query` 注入并查询出话题字段时才输出话题元数据，保持向后兼容。
    if row.contains_key("THREAD_ROOT_ID") {
        message["thread_root_id"] = json!(row.get("THREAD_ROOT_ID").and_then(DbValue::as_i64));
        message["thread_reply_count"] = json!(row_number(row, "THREAD_REPLY_COUNT"));
    }
    Ok(message)
}

/// 为当前页所有消息一次性批量加载 `media` 附件（含 URL 规范化）与 `reactions` 表情回应聚合，避免 N+1 查询。
pub(crate) fn append_details(
    conn: &oracle::Connection,
    viewer: i64,
    rows: &[DbRow],
    messages: &mut [Value],
    storage: &StorageUrlPolicy,
) -> Result<(), DbError> {
    let mut binds = BindMap::new();
    let mut keys = Vec::new();
    let mut indexes = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        let id = row_number(row, "MESSAGE_ID");
        let key = format!("message_{index}");
        binds.insert(key.clone(), DbValue::I64(id));
        keys.push(format!(":{key}"));
        indexes.insert(id, index);
    }
    let keys = keys.join(",");
    // 启用媒体预览特性时查询 `ma.*` 以携带预览扩展列，否则按基础固定列集合投影。
    let media_sql=if crate::media::preview::enabled() {
        format!("SELECT a.message_id,ma.* FROM {}", MEDIA.split_once("FROM ").expect("media query").1)
    } else { MEDIA.to_owned() };
    for row in query(conn, &media_sql.replace("%s", &keys), binds.clone())? {
        let index = *indexes
            .get(&row_number(&row, "MESSAGE_ID"))
            .ok_or(DbError::SchemaNotReady)?;
        let mut media = media_json(&row);
        crate::media::normalize_attachment_urls(storage, &mut media)
            .map_err(|_| DbError::SchemaNotReady)?;
        messages[index]["media"]
            .as_array_mut()
            .ok_or(DbError::SchemaNotReady)?
            .push(media);
    }
    binds.insert("viewer_id".into(), DbValue::I64(viewer));
    for row in query(conn, &REACTIONS.replace("%s", &keys), binds)? {
        let index = *indexes
            .get(&row_number(&row, "MESSAGE_ID"))
            .ok_or(DbError::SchemaNotReady)?;
        messages[index]["reactions"]
            .as_array_mut()
            .ok_or(DbError::SchemaNotReady)?
            .push(json!({
                "emoji":row_text(&row,"EMOJI"), "count":row_number(&row,"REACTION_COUNT"),
                "reacted_by_me":row_number(&row,"REACTED_BY_ME")==1,
            }));
    }
    Ok(())
}

/// 在事务内执行频道历史消息分页查询，并在无搜索过滤且访问第一页时自动更新用户已读游标。
/// 返回 `Ok(None)` 表示无权访问该频道；仅在返回 `Ok(Some(_))` 时提交事务（保存已读推进），其余分支显式回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    channel: u64,
    page: SessionPage,
    search: &Search,
    storage: &StorageUrlPolicy,
) -> Result<Option<CommittedHistory>, DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let channel = i64::try_from(channel).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let result = (|| {
        // 先获取群组与成员锁并验证频道访问权限，保证历史读取与随后的已读推进处于一致快照下。
        if !lock_channel_access(conn, viewer, channel)? {
            return Ok(None);
        }
        let actor = || {
            BindMap::from([
                ("channel_id".into(), DbValue::I64(channel)),
                ("user_id".into(), DbValue::I64(viewer)),
            ])
        };
        let access = query(conn, ACCESS, actor())?;
        let Some(access) = access.first() else {
            return Ok(None);
        };
        let manage = row_number(access, "CAN_MANAGE") == 1;
        let mut binds = BindMap::from([("channel_id".into(), DbValue::I64(channel))]);
        let predicates = search.predicates(Scope::Channel, &mut binds);
        let visibility = Visibility::load(conn)?;
        binds.extend([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("start_row".into(), DbValue::F64(page.start)),
            ("end_row".into(), DbValue::F64(page.end)),
        ]);
        let sql = PAGE.replace("{count}", COUNT).replace("{search}", &predicates);
        let mut rows = visibility.query(conn, &sql, binds, viewer, Some(channel))?;
        let total = rows
            .first()
            .and_then(|row| row.get("TOTAL"))
            .and_then(DbValue::as_i64)
            .and_then(|n| u64::try_from(n).ok())
            .ok_or(DbError::SchemaNotReady)?;
        // 剔除 `LEFT JOIN` 在空页或无消息频道中产生的占位空行。
        rows.retain(|row| row_number(row, "MESSAGE_ID") > 0);
        let mut messages = rows
            .iter()
            .map(|row| {
                let mut message = message_json(row, viewer, manage)?;
                normalize_author(&mut message, storage)?;
                Ok::<_, DbError>(message)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut cursor_advanced = false;
        if let Some(last) = rows.last() {
            append_details(conn, viewer, &rows, &mut messages, storage)?;
            // 仅在无搜索条件且处于第一页（最新一页）时自动推进已读游标；因外层正序排列，`rows.last()` 即本页最新消息。
            if search.is_empty() && page.page == 1.0 {
                let mut binds = actor();
                binds.insert(
                    "message_id".into(),
                    DbValue::I64(row_number(last, "MESSAGE_ID")),
                );
                cursor_advanced = tx.execute(ADVANCE_READ, binds)?.rows_affected > 0;
                if !cursor_advanced {
                    // Repeat reads still refresh the activity timestamp.
                    tx.execute(TOUCH_READ, actor())?;
                }
            }
        }
        Ok(Some(CommittedHistory {
            page: (messages, total),
            cursor_advanced,
        }))
    })();
    match result {
        Ok(Some(page)) => match tx.commit() {
            Ok(()) => Ok(Some(page)),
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

/// 分页查询聊天频道历史消息（支持频道内搜索）的 Axum 路由处理器；无权访问返回 403 并禁止缓存。
pub(crate) async fn list(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let (viewer, channel) = crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let raw_query = uri.query().unwrap_or_default();
        let page = session_pagination(raw_query);
        let search = Search::parse(raw_query)?;
        let (messages,total) = state.repository.list_chat_messages(viewer,channel,page,search,&state.storage_urls).await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
            .ok_or_else(|| ApiError::forbidden("无权访问该聊天频道"))?;
        Ok::<_,ApiError>(Json(json!({
            "code":200,"message":"success","data":messages,
            "meta":{"page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end<total as f64}
        })))
    }.await;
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
    fn history_message_keeps_empty_collections_and_hides_unavailable_replies() {
        let row = DbRow::from([
            ("MESSAGE_TYPE".into(), DbValue::String("text".into())),
            ("USER_ID".into(), DbValue::I64(42)),
            ("REPLY_CONTENT".into(), DbValue::String("stale".into())),
        ]);
        let message = message_json(&row, 42, false).unwrap();
        assert_eq!(message["reply_to"], Value::Null);
        assert_eq!(message["media"], json!([]));
        assert_eq!(message["reactions"], json!([]));
        assert_eq!(message["can_delete"], true);
        assert_eq!(message["can_pin"], false);
    }
}
