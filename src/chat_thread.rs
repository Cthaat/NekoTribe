// 聊天频道话题详情读取与核心可见性 CTE 定义模块。
//
// 职责：
// 1. 注册并实现 `GET /api/v2/chat/channels/{channel_id}/messages/{message_id}/thread` 接口，
//    在只读 Oracle 事务快照下返回话题根消息、可见回复总数以及基于微秒时间戳复合游标的回复分页；
// 2. 导出 `CHANNEL_ACCESS`、`CHANNEL_SCOPE` 等基础可见性 CTE 以及入群偏移/目录校验工具，
//    供 `chat_visibility`、`chat_message_send` 等上游模块共享同一套话题与拉黑/入群界限判定规则。

use crate::{
    auth::{
        readiness, session_repository::row_number, sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    chat_message_history::{append_details, message_json},
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::{normalize_author, query},
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use chrono::{DateTime, Datelike};
use serde_json::{json, Value};
use std::sync::Arc;

/// 前端 JS 安全正整数上限（`2^53 - 1`）。
const MAX_ID: i64 = 9_007_199_254_740_991;
/// 允许加载的独立话题 schema catalog SHA-256 白名单。
const CATALOG_SHA256: &str = "d9903011e1fe379bd0745c8f6b5feececdff2b90aa2895dad6df62839fe9a368";
/// 允许加载的统一 B22 schema catalog SHA-256 白名单。
const UNIFIED_CATALOG_SHA256: &str =
    "afe77163ff3829ca1a4f625df472b600cb29f49c35a0a9d8d94e27a9917afd5b";

/// 经过启动期校验的话题读取运行配置。
pub(crate) struct Settings {
    /// 用于每次快照查询前核验 Oracle 话题表结构与迁移校验和的 catalog 元数据。
    catalog: Value,
    /// `n_chat_messages` 写入时间戳所对应的固定 UTC 偏移（单位：分钟）。
    message_offset: i64,
    /// `n_group_members.joined_at` 写入时间戳所对应的固定 UTC 偏移（单位：分钟）。
    membership_offset: i64,
}

impl Settings {
    /// 先执行数据库话题 schema 就绪检查，通过后返回消息表与成员表之间的时区偏移差（分钟）。
    pub(crate) fn verified_delta(&self, db: &oracle::Connection) -> Result<i64, DbError> {
        readiness::check_chat_threads(db, &self.catalog)?;
        Ok(self.message_offset - self.membership_offset)
    }
}

/// 从环境变量组装并校验话题读取配置；任一前置证明或偏移格式缺失即返回 `None`（接口将降级为 50301）。
pub(crate) fn settings() -> Option<Settings> {
    if !effective_join_verified() {
        return None;
    }
    Some(Settings {
        catalog: load_catalog()?,
        message_offset: offset_minutes(
            &std::env::var("NEKOTRIBE_B22_CHANNEL_MESSAGE_UTC_OFFSET").ok()?,
        )?,
        membership_offset: offset_minutes(
            &std::env::var("NEKOTRIBE_B22_CHANNEL_MEMBERSHIP_UTC_OFFSET").ok()?,
        )?,
    })
}

/// 加载并校验话题 schema catalog（优先外部配置路径并比对 SHA-256 白名单，默认回退内嵌契约）。
pub(crate) fn load_catalog() -> Option<Value> {
    readiness::load_b22_catalog(
        "NEKOTRIBE_B22_THREAD_CATALOG",
        &[CATALOG_SHA256, UNIFIED_CATALOG_SHA256],
        include_str!("../contracts/requirements/chat-threads-schema-catalog.json"),
    )
}

/// 判断部署环境是否显式声明已核验 `joined_at` 作为有效入群可见性时间基准。
pub(crate) fn effective_join_verified() -> bool {
    std::env::var("NEKOTRIBE_B22_CHANNEL_JOIN_BASIS").as_deref()
        == Ok("verified-effective-joined-at")
}

// A fixed write offset is accepted only for an independently verified source.
/// 解析形如 `+08:00` / `-05:30` 的固定 UTC 偏移字符串为有符号分钟数，合法范围为 `-14:00..=+14:00`。
pub(crate) fn offset_minutes(raw: &str) -> Option<i64> {
    let b = raw.as_bytes();
    if b.len() != 6
        || !matches!(b[0], b'+' | b'-')
        || b[3] != b':'
        || ![b[1], b[2], b[4], b[5]].iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    let hour = raw[1..3].parse::<i64>().ok()?;
    let minute = raw[4..].parse::<i64>().ok()?;
    if hour > 14 || minute > 59 || (hour == 14 && minute != 0) {
        return None;
    }
    Some((hour * 60 + minute) * if b[0] == b'-' { -1 } else { 1 })
}

/// 构造话题详情路由；当 `NEKOTRIBE_B22_THREAD_READ=0` 时返回空路由以关闭该端点。
pub(crate) fn router() -> Router<NativeState> {
    if std::env::var("NEKOTRIBE_B22_THREAD_READ").as_deref() == Ok("0") {
        return Router::new();
    }
    Router::new().route(
        "/api/v2/chat/channels/{channel_id}/messages/{message_id}/thread",
        get(read).layer(Extension(settings().map(Arc::new))),
    )
}

/// 构造路径或分页参数非法的 400 错误。
fn invalid() -> ApiError {
    ApiError::bad_request("话题路径或分页参数错误")
}

/// 构造话题能力未就绪或配置缺失时的 503 业务错误（错误码 50301）。
fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "话题暂不可用")
}

/// 校验无前导零的正整数路径/分页标识，且不超过 `MAX_ID`。
pub(crate) fn id(raw: &str) -> Result<i64, ApiError> {
    if raw.starts_with('0') || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid());
    }
    raw.parse::<i64>()
        .ok()
        .filter(|n| (1..=MAX_ID).contains(n))
        .ok_or_else(invalid)
}

/// 话题回复分页参数。
struct Page {
    /// 本页最大条数（范围 `1..=50`，默认 20）。
    limit: i64,
    /// 可选的复合倒序游标 `(before_at, before_id)`，表示查询严格早于该位置的更旧回复。
    before: Option<(String, i64)>,
}

/// 校验规范的 27 字节 UTC 微秒时间戳（`YYYY-MM-DDTHH:MM:SS.ffffffZ`），同时排除非法日期与闰秒。
pub(crate) fn valid_time(raw: &str) -> bool {
    let b = raw.as_bytes();
    if b.len() != 27
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'.'
        || b[26] != b'Z'
        || !b
            .iter()
            .enumerate()
            .all(|(i, c)| [4, 7, 10, 13, 16, 19, 26].contains(&i) || c.is_ascii_digit())
    {
        return false;
    }
    DateTime::parse_from_rfc3339(raw)
        .is_ok_and(|t| t.year() >= 1 && t.timestamp_subsec_nanos() < 1_000_000_000)
}

impl Page {
    /// 严格解析查询参数：仅允许 `limit`、`before_at`、`before_id` 且不允许重复键或未知参数，
    /// 其中 `before_at` 与 `before_id` 必须成对出现或同时省略。
    fn parse(query: &str) -> Result<Self, ApiError> {
        let (mut limit, mut before_at, mut before_id) = (None, None, None);
        for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
            match key.as_ref() {
                "limit" if limit.is_none() => {
                    let n = id(&value)?;
                    if n > 50 {
                        return Err(invalid());
                    }
                    limit = Some(n);
                }
                "before_at" if before_at.is_none() && valid_time(&value) => {
                    before_at = Some(value.into_owned())
                }
                "before_id" if before_id.is_none() => before_id = Some(id(&value)?),
                _ => return Err(invalid()),
            }
        }
        // 复合游标必须完整成对传递，防止半截游标破坏分页确定性。
        if before_at.is_some() != before_id.is_some() {
            return Err(invalid());
        }
        Ok(Self {
            limit: limit.unwrap_or(20),
            before: before_at.zip(before_id),
        })
    }
}

// 定义频道访问权限 CTE，供 `CHANNEL_ACCESS` 与 `CHANNEL_SCOPE` 复用：
// 要求群组活跃未删、查看者为活跃用户且成员状态为 `active`/`muted`、且私有频道仅管理角色可进。
macro_rules! channel_access_sql {
    () => { r#"
WITH channel_access AS (
    SELECT c.channel_id,c.group_id,gm.joined_at,
      CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage
    FROM n_chat_channels c
    JOIN n_groups g ON g.group_id=c.group_id AND g.is_active=1 AND g.is_deleted=0
    JOIN n_group_members gm ON gm.group_id=c.group_id AND gm.user_id=:viewer_id
    JOIN n_users viewer ON viewer.user_id=gm.user_id AND viewer.is_active=1 AND viewer.status='active'
    WHERE (:channel_id IS NULL OR c.channel_id=:channel_id) AND c.is_deleted=0 AND gm.status IN ('active','muted')
      AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))
)"# };
}

/// 仅包含频道访问鉴权 CTE 的 SQL 片段。
pub(crate) const CHANNEL_ACCESS: &str = channel_access_sql!();
/// 完整消息可见性 CTE 链：
/// - `channel_access`：校验查看者对目标频道（或全部频道）的成员访问权限；
/// - `eligible_messages`：叠加按 `:membership_delta` 对齐后的入群时间界限、作者公开资料存在性与双向拉黑过滤（含软删行，供墓碑查验）；
/// - `visible_messages`：排除软删除消息；
/// - `readable`：要求消息要么是顶层消息，要么其 `thread_root_id` 指向同频道同群组内一条可见的顶层根消息（防止暴露孤儿/已删根的话题回复）。
pub(crate) const CHANNEL_SCOPE: &str = concat!(channel_access_sql!(), r#", eligible_messages AS (
    SELECT m.message_id,m.channel_id,m.group_id,m.author_id,m.message_type,m.content,
      m.is_pinned,m.is_deleted,m.reply_to_message_id,m.thread_root_id,m.created_at,
      m.updated_at,m.edited_at,m.deleted_at,a.can_manage
    FROM n_chat_messages m
    JOIN channel_access a ON a.channel_id=m.channel_id AND a.group_id=m.group_id
    WHERE m.created_at>=a.joined_at+NUMTODSINTERVAL(:membership_delta,'MINUTE')
      AND EXISTS (SELECT 1 FROM v_user_profile_public u WHERE u.user_id=m.author_id)
      AND NOT EXISTS (
        SELECT 1 FROM n_user_blocks b
        WHERE (b.user_id=:viewer_id AND b.target_user_id=m.author_id)
           OR (b.user_id=m.author_id AND b.target_user_id=:viewer_id)
      )
), visible_messages AS (
    SELECT * FROM eligible_messages WHERE is_deleted=0
), readable AS (
    SELECT m.* FROM visible_messages m
    WHERE m.thread_root_id IS NULL OR EXISTS (
        SELECT 1 FROM visible_messages r
        WHERE r.message_id=m.thread_root_id AND r.thread_root_id IS NULL
          AND r.channel_id=m.channel_id AND r.group_id=m.group_id
    )
)
"#);

/// 将 `readable` CTE 投影为消息标准字段：按 `:offset_minute` 把本地时间转换为 UTC 微秒串，
/// 并仅当被引用消息同样在 `readable` 内时才输出引用摘要（避免泄露不可见引用内容）。
const PROJECTION: &str = r#"
SELECT m.message_id,m.channel_id,m.group_id,m.author_id AS user_id,m.message_type,m.content,
  m.is_pinned,m.is_deleted,m.thread_root_id,m.can_manage,
  TO_CHAR(m.created_at-NUMTODSINTERVAL(:offset_minute,'MINUTE'), 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS created_at,
  TO_CHAR(m.updated_at-NUMTODSINTERVAL(:offset_minute,'MINUTE'), 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS updated_at,
  TO_CHAR(m.edited_at-NUMTODSINTERVAL(:offset_minute,'MINUTE'), 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS edited_at,
  TO_CHAR(m.deleted_at-NUMTODSINTERVAL(:offset_minute,'MINUTE'), 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS deleted_at,
  u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,
  u.followers_count,u.following_count,u.posts_count,u.likes_count,
  fn_get_user_relationship(:viewer_id,u.user_id) AS relation,
  rm.message_id AS reply_id,rm.content AS reply_content,
  COALESCE(ru.display_name,ru.username) AS reply_author_name
FROM readable m
JOIN v_user_profile_public u ON u.user_id=m.author_id
LEFT JOIN readable rm ON rm.message_id=m.reply_to_message_id AND rm.channel_id=m.channel_id AND rm.group_id=m.group_id
LEFT JOIN n_users ru ON ru.user_id=rm.author_id
"#;
/// 定位目标话题根消息（必须为顶层消息且属于 `readable`）。
const ROOT: &str = " WHERE m.message_id=:root AND m.thread_root_id IS NULL";
/// 统计当前查看者视角下该话题的可见回复总数。
const COUNT: &str = " SELECT COUNT(*) AS total FROM readable WHERE thread_root_id=:root";
/// 按 `(created_at DESC, message_id DESC)` 拉取话题回复页，游标时间需加回 `:offset_minute` 以对齐库内本地时间戳。
const REPLIES: &str = r#"
WHERE m.thread_root_id=:root
 AND (:before_id IS NULL
      OR m.created_at < TO_TIMESTAMP(:before_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"')
          + NUMTODSINTERVAL(:offset_minute,'MINUTE')
      OR (m.created_at = TO_TIMESTAMP(:before_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"')
          + NUMTODSINTERVAL(:offset_minute,'MINUTE') AND m.message_id < :before_id))
ORDER BY m.created_at DESC,m.message_id DESC FETCH FIRST :cap ROWS ONLY
"#;

/// 将话题查询结果行映射为响应 JSON：严格核验四个时间字段的 UTC 微秒格式，并补齐话题根与回复计数字段。
fn project(
    row: &DbRow,
    viewer: i64,
    count: i64,
    storage: &StorageUrlPolicy,
) -> Result<Value, DbError> {
    let mut message = message_json(row, viewer, row_number(row, "CAN_MANAGE") == 1)?;
    normalize_author(&mut message, storage)?;
    // 逐项校验输出时间戳，防止库内时区偏移或列格式异常导致损坏的游标流向前端。
    for (wire, column) in [
        ("created_at", "CREATED_AT"),
        ("updated_at", "UPDATED_AT"),
        ("edited_at", "EDITED_AT"),
        ("deleted_at", "DELETED_AT"),
    ] {
        let timestamp = row.get(column).and_then(DbValue::as_str);
        if timestamp.is_some_and(|value| !valid_time(value))
            || (matches!(wire, "created_at" | "updated_at") && timestamp.is_none())
        {
            return Err(DbError::SchemaNotReady);
        }
        message[wire] = json!(timestamp);
    }
    message["thread_root_id"] = json!(row.get("THREAD_ROOT_ID").and_then(DbValue::as_i64));
    message["thread_reply_count"] = json!(count);
    Ok(message)
}

/// 在单个只读 Oracle 事务快照中读取话题根、可见回复总数及指定游标页回复。
///
/// 使用 `SET TRANSACTION READ ONLY` 保证根消息、计数、回复列表和附件/表情详情来自同一一致性视图；
/// 若话题根不存在或对查看者不可见则返回 `Ok(None)`（由上层映射为 404）。
fn read_snapshot(
    db: &oracle::Connection,
    settings: &Settings,
    viewer: i64,
    channel: i64,
    root: i64,
    page: Page,
    storage: &StorageUrlPolicy,
) -> Result<Option<Value>, DbError> {
    db.execute("SET TRANSACTION READ ONLY", &[])?;
    let tx = OracleTx::new(db);
    let result = (|| {
        // 每次快照先校验话题 schema 就绪，防止表结构回退或漂移时返回不一致数据。
        readiness::check_chat_threads(db, &settings.catalog)?;
        let binds = BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("channel_id".into(), DbValue::I64(channel)),
            ("root".into(), DbValue::I64(root)),
            (
                "membership_delta".into(),
                DbValue::I64(settings.message_offset - settings.membership_offset),
            ),
        ]);
        let mut projection_binds = binds.clone();
        projection_binds.insert(
            "offset_minute".into(),
            DbValue::I64(settings.message_offset),
        );
        // 第一步：查话题根消息；查不到直接返回 `None` 避免泄露权限/删除状态差异。
        let roots = query(
            db,
            &format!("{CHANNEL_SCOPE}{PROJECTION}{ROOT}"),
            projection_binds.clone(),
        )?;
        if roots.is_empty() {
            return Ok(None);
        }
        if roots.len() != 1 {
            return Err(DbError::SchemaNotReady);
        }
        // 第二步：统计当前查看者可见的回复总数，挂载到根消息的 `thread_reply_count`。
        let count = query(db, &format!("{CHANNEL_SCOPE}{COUNT}"), binds)?
            .first()
            .and_then(|row| row.get("TOTAL"))
            .and_then(DbValue::as_i64)
            .filter(|n| (0..=MAX_ID).contains(n))
            .ok_or(DbError::SchemaNotReady)?;
        // 第三步：多查 1 条（`limit + 1`）以无额外 COUNT 地精确判定 `has_next`。
        let (before_at, before_id) = page
            .before
            .map_or((DbValue::Null, DbValue::Null), |(at, id)| {
                (DbValue::String(at), DbValue::I64(id))
            });
        projection_binds.extend([
            ("before_at".into(), before_at),
            ("before_id".into(), before_id),
            ("cap".into(), DbValue::I64(page.limit + 1)),
        ]);
        let mut rows = query(
            db,
            &format!("{CHANNEL_SCOPE}{PROJECTION}{REPLIES}"),
            projection_binds,
        )?;
        let has_next = rows.len() as i64 > page.limit;
        rows.truncate(page.limit as usize);
        // 若存在下一页，取截断后末行的 `(created_at, message_id)` 作为下一页复合游标。
        let next_before = if has_next {
            let last = rows.last().ok_or(DbError::SchemaNotReady)?;
            let at = last
                .get("CREATED_AT")
                .and_then(DbValue::as_str)
                .filter(|at| valid_time(at))
                .ok_or(DbError::SchemaNotReady)?;
            let id = row_number(last, "MESSAGE_ID");
            if !(1..=MAX_ID).contains(&id) {
                return Err(DbError::SchemaNotReady);
            }
            json!({ "before_at": at, "before_id": id })
        } else {
            Value::Null
        };

        let mut root_message = [project(&roots[0], viewer, count, storage)?];
        let mut replies = rows
            .iter()
            .map(|row| project(row, viewer, 0, storage))
            .collect::<Result<Vec<_>, _>>()?;
        // 批量补充根消息与回复页的媒体附件、表情反应等扩展字段。
        append_details(db, viewer, &roots, &mut root_message, storage)?;
        if !rows.is_empty() {
            append_details(db, viewer, &rows, &mut replies, storage)?;
        }
        let [root_message] = root_message;
        Ok(Some(json!({
            "code": 200, "message": "success", "data": {"root": root_message, "replies": replies},
            "meta": {"has_next": has_next, "next_before": next_before}
        })))
    })();
    // 无论查询成功或失败均先结束只读事务，避免残留事务污染连接池复用。
    let rollback = tx.rollback();
    let response = result?;
    rollback?;
    Ok(response)
}

/// Axum HTTP 处理器：读取指定频道某条话题根消息及其分页回复，响应强制 `private, no-store`。
async fn read(
    State(state): State<NativeState>,
    Extension(settings): Extension<Option<Arc<Settings>>>,
    pool: Option<Extension<OraclePool>>,
    OriginalUri(uri): OriginalUri,
    Path((channel, root)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let viewer = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let viewer = i64::try_from(viewer).map_err(|_| unavailable())?;
        let (channel, root) = (id(&channel)?, id(&root)?);
        let page = Page::parse(uri.query().unwrap_or_default())?;
        // 缺少核验配置或 Oracle 连接池时统一返回 50301 降级错误。
        let settings = settings.ok_or_else(unavailable)?;
        let Extension(pool) = pool.ok_or_else(unavailable)?;
        let storage = state.storage_urls.clone();
        let result = pool
            .run_blocking(move |db| {
                read_snapshot(db, &settings, viewer, channel, root, page, &storage)
            })
            .await
            .map_err(|_| unavailable())?;
        result
            .map(Json)
            .ok_or_else(|| ApiError::not_found("话题不存在"))
    }
    .await;
    let mut response = result.into_response();
    response.headers_mut().insert(
        CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_cursor_as_a_whole_with_microsecond_precision() {
        let parsed =
            Page::parse("limit=2&before_at=2026-11-29T08%3A23%3A42.123456Z&before_id=8").unwrap();
        assert_eq!(parsed.limit, 2);
        assert_eq!(
            parsed.before,
            Some(("2026-11-29T08:23:42.123456Z".into(), 8))
        );
        for query in [
            "before_id=8",
            "limit=1&limit=2",
            "limit=51",
            "mark_read=1",
            "before_at=2026-11-29T08:23:42.123Z&before_id=8",
            "before_at=2026-02-29T08:23:42.123456Z&before_id=8",
            "before_at=2026-11-29T08:23:42.123456Z&before_id=9007199254740992",
        ] {
            assert!(Page::parse(query).is_err());
        }
    }
}
