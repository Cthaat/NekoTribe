// WebRTC 通话记录分页查询接口模块（`GET /api/v2/calls/history`）。
// 职责：提供 B22 通话历史 schema catalog 加载、游标分页参数严格解析以及基于 Oracle 只读事务的通话历史查询。
// 约束：仅返回近 90 天内、双方账号均活跃、私聊会话未删除且无双向拉黑关系的记录，所有响应均设置 `Cache-Control: private, no-store`。

use super::protocol::uuid;
use crate::{
    auth::{readiness, sessions::NativeState},
    chat_thread::{id, valid_time},
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    httpx::errors::ApiError,
    notification_websocket::MAX_SOCKET_ID,
};
use axum::{
    extract::{OriginalUri, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use serde_json::{json, Value};
use std::sync::Arc;

/// 允许的独立版通话历史 schema catalog 摘要（SHA-256）。
const CATALOG: &str = "b9a43300d428f7003a8458862e1ff643d6e764b807681eeff2bf11ce200e243d";
/// 允许的统一版 schema catalog 摘要（SHA-256）。
const UNIFIED_CATALOG: &str = "2a144d183c64f6e540688dc775fc33dab21902ca7715966ba9e76c7669f1f214";

/// 加载并校验 B22 通话历史 schema catalog（优先环境变量指定路径，否则回退内嵌契约 JSON）。
/// 同时供 `durable::preflight`、`durable::start` 与本模块路由复用。
pub(crate) fn load_catalog() -> Option<Value> {
    readiness::load_b22_catalog(
        "NEKOTRIBE_B22_CALL_CATALOG",
        &[CATALOG, UNIFIED_CATALOG],
        include_str!("../../contracts/requirements/call-history-schema-catalog.json"),
    )
}

/// 构建通话历史查询子路由；当 `NEKOTRIBE_B22_CALL_HISTORY=0` 时返回空路由以关闭接口。
pub(crate) fn router() -> Router<NativeState> {
    if std::env::var("NEKOTRIBE_B22_CALL_HISTORY").as_deref() == Ok("0") {
        return Router::new();
    }
    Router::new().route(
        "/api/v2/calls/history",
        get(read).layer(Extension(load_catalog().map(Arc::new))),
    )
}

/// 通话历史键集分页参数：`limit` 控制单页上限，`before` 为成对出现的 `(before_at, before_call_id)` 游标。
struct Page {
    limit: i64,
    before: Option<(String, String)>,
}

/// 构造统一的分页参数错误（400）。
fn invalid() -> ApiError {
    ApiError::bad_request("通话记录分页参数错误")
}

/// 构造统一的服务暂不可用错误（50301），用于隐藏底层数据库或 schema 异常细节。
fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "通话记录暂不可用")
}

impl Page {
    /// 严格解析查询字符串：仅接受不重复的 `limit`/`before_at`/`before_call_id`，
    /// 限制 `limit <= 50` 且强制 `before_at` 与 `before_call_id` 必须成对出现或同时省略。
    fn parse(raw: &str) -> Result<Self, ApiError> {
        let (mut limit, mut at, mut call_id) = (None, None, None);
        for (key, value) in url::form_urlencoded::parse(raw.as_bytes()) {
            match key.as_ref() {
                "limit" if limit.is_none() => {
                    limit = Some(id(&value).map_err(|_| invalid())?);
                }
                "before_at" if at.is_none() && valid_time(&value) => at = Some(value.into_owned()),
                "before_call_id" if call_id.is_none() && uuid(&value) => {
                    call_id = Some(value.into_owned());
                }
                _ => return Err(invalid()),
            }
        }
        let limit = limit.unwrap_or(20);
        // 拒绝超上限请求，并禁止仅传时间戳或仅传 call_id 的残缺游标。
        if limit > 50 || at.is_some() != call_id.is_some() {
            return Err(invalid());
        }
        Ok(Self {
            limit,
            before: at.zip(call_id),
        })
    }
}

// The same conversation read policy as global direct-message search,
// plus exact pair binding for each history record.
/// 通话历史分页查询 SQL：
/// - 在单条查询的 `bounds` CTE 中固定 `snapshot_utc`，统一限定 90 天可见窗口与游标上界；
/// - 联表核验私聊会话未删除、双方用户均活跃、`(caller_id, callee_id)` 与会话配对完全吻合且无双向拉黑；
/// - 按 `(ended_at DESC, BINARY call_id DESC)` 稳定排序并多取一行（`:cap = limit + 1`）判断是否存在下一页。
const PAGE: &str = r#"
WITH bounds AS (
    SELECT SYS_EXTRACT_UTC(SYSTIMESTAMP) AS snapshot_utc,
           TO_TIMESTAMP(:before_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS before_utc
    FROM dual
)
SELECT h.call_id,h.conversation_id,
       CASE WHEN h.caller_id=:viewer_id THEN h.callee_id ELSE h.caller_id END AS peer_id,
       CASE WHEN h.caller_id=:viewer_id THEN 'outgoing' ELSE 'incoming' END AS direction,
       h.mode,h.outcome,
       TO_CHAR(h.invited_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS invited_at,
       TO_CHAR(h.answered_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS answered_at,
       TO_CHAR(h.ended_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS ended_at
FROM n_call_history h
JOIN n_direct_conversations c ON c.conversation_id=h.conversation_id AND c.is_deleted=0
  AND c.user_low_id=LEAST(h.caller_id,h.callee_id)
  AND c.user_high_id=GREATEST(h.caller_id,h.callee_id)
JOIN n_users lo ON lo.user_id=c.user_low_id AND lo.is_active=1 AND lo.status='active'
JOIN n_users hi ON hi.user_id=c.user_high_id AND hi.is_active=1 AND hi.status='active'
CROSS JOIN bounds t
WHERE :viewer_id IN (h.caller_id,h.callee_id)
  AND NOT EXISTS (
    SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id=c.user_low_id AND b.target_user_id=c.user_high_id)
       OR (b.user_id=c.user_high_id AND b.target_user_id=c.user_low_id)
  )
  AND h.ended_at>t.snapshot_utc-INTERVAL '90' DAY AND h.ended_at<=t.snapshot_utc
  AND (t.before_utc IS NULL OR h.ended_at<t.before_utc OR
    (h.ended_at=t.before_utc AND NLSSORT(h.call_id,'NLS_SORT=BINARY')
                               < NLSSORT(:before_id,'NLS_SORT=BINARY')))
ORDER BY h.ended_at DESC,NLSSORT(h.call_id,'NLS_SORT=BINARY') DESC
FETCH FIRST :cap ROWS ONLY
"#;

/// 从查询结果行读取必需的字符串列，缺失或类型不符时映射为 `SchemaNotReady`。
fn text(row: &DbRow, key: &str) -> Result<String, DbError> {
    row.get(key)
        .and_then(DbValue::as_str)
        .map(str::to_owned)
        .ok_or(DbError::SchemaNotReady)
}

/// 将单条数据库通话历史记录投影为接口响应对象，并对枚举、UUID、时间戳和数值 ID 做白名单防御校验。
fn project(row: &DbRow) -> Result<Value, DbError> {
    let id = |key| {
        row.get(key)
            .and_then(DbValue::as_i64)
            .filter(|id| (1..=MAX_SOCKET_ID as i64).contains(id))
            .ok_or(DbError::SchemaNotReady)
    };
    let call_id = text(row, "CALL_ID")?;
    let direction = text(row, "DIRECTION")?;
    let mode = text(row, "MODE")?;
    let outcome = text(row, "OUTCOME")?;
    let invited = text(row, "INVITED_AT")?;
    let answered = row.get("ANSWERED_AT").and_then(DbValue::as_str);
    let ended = text(row, "ENDED_AT")?;
    // 防御性校验数据库返回字段严格符合对外契约，避免脏数据泄露到客户端。
    if !uuid(&call_id)
        || !matches!(direction.as_str(), "incoming" | "outgoing")
        || !matches!(mode.as_str(), "voice" | "video")
        || !matches!(
            outcome.as_str(),
            "completed" | "declined" | "canceled" | "missed" | "disconnected"
        )
        || !valid_time(&invited)
        || !valid_time(&ended)
        || answered.is_some_and(|value| !valid_time(value))
    {
        return Err(DbError::SchemaNotReady);
    }
    Ok(json!({
        "call_id": call_id, "conversation_id": id("CONVERSATION_ID")?, "peer_id": id("PEER_ID")?,
        "direction": direction, "mode": mode, "outcome": outcome,
        "invited_at": invited, "answered_at": answered, "ended_at": ended
    }))
}

/// 在 Oracle 只读快照事务中校验表结构并执行分页查询，构造包含 `has_next` 与 `next_before` 的响应体。
fn history(
    db: &oracle::Connection,
    catalog: &Value,
    viewer: i64,
    page: Page,
) -> Result<Value, DbError> {
    // 显式开启只读事务，确保 catalog 检查与分页查询共享一致快照且禁止意外写入。
    db.execute("SET TRANSACTION READ ONLY", &[])?;
    let tx = OracleTx::new(db);
    let result: Result<Value, DbError> = (|| {
        readiness::check_b22_catalog(db, catalog)?;
        let (at, id) = page
            .before
            .map_or((DbValue::Null, DbValue::Null), |(at, id)| {
                (DbValue::String(at), DbValue::String(id))
            });
        // 多查询 1 条记录（limit + 1）以准确判断是否存在下一页而无需额外 COUNT 查询。
        let mut rows = query(
            db,
            PAGE,
            BindMap::from([
                ("before_at".into(), at),
                ("before_id".into(), id),
                ("viewer_id".into(), DbValue::I64(viewer)),
                ("cap".into(), DbValue::I64(page.limit + 1)),
            ]),
        )?;
        let has_next = rows.len() > page.limit as usize;
        rows.truncate(page.limit as usize);
        let data = rows.iter().map(project).collect::<Result<Vec<_>, _>>()?;
        let next = if has_next {
            let last = data.last().ok_or(DbError::SchemaNotReady)?;
            json!({"before_at": last["ended_at"], "before_call_id": last["call_id"]})
        } else {
            Value::Null
        };
        Ok(json!({"code": 200, "message": "success", "data": data,
            "meta": {"has_next": has_next, "next_before": next}}))
    })();
    // 无论查询成功或失败都结束只读事务，避免归还连接池后残留只读事务上下文。
    let rollback = tx.rollback();
    let response = result?;
    rollback?;
    Ok(response)
}

/// Axum HTTP 处理器：鉴权当前用户、解析游标分页并在阻塞线程池中读取 Oracle 通话历史。
/// 成功或错误响应统一附加 `Cache-Control: private, no-store`，防止敏感通话记录被缓存。
async fn read(
    State(state): State<NativeState>,
    Extension(catalog): Extension<Option<Arc<Value>>>,
    pool: Option<Extension<OraclePool>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let viewer = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let viewer = i64::try_from(viewer).map_err(|_| unavailable())?;
        let page = Page::parse(uri.query().unwrap_or_default())?;
        let catalog = catalog.ok_or_else(unavailable)?;
        let Extension(pool) = pool.ok_or_else(unavailable)?;
        pool.run_blocking(move |db| history(db, &catalog, viewer, page))
            .await
            .map(Json)
            .map_err(|_| unavailable())
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
