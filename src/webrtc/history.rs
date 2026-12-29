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

const CATALOG: &str = "b9a43300d428f7003a8458862e1ff643d6e764b807681eeff2bf11ce200e243d";
const UNIFIED_CATALOG: &str = "6d1bb40d0910e3abc0d3cf47fa0d2e21a01baf3f46043f77d5af098ee06f987c";
const D1_CATALOG: &str = "61d2602b7c4cfcbb2eab942943191bd4ec88bddf6a67d28d2e7fc750322aeb2a";
const M5_CATALOG: &str = "5770950e9db79abe461aa06118ad639fd355f9b1223932e09757646185f2f5c4";

pub(crate) fn load_catalog() -> Option<Value> {
    readiness::load_b22_catalog(
        "NEKOTRIBE_B22_CALL_CATALOG",
        &[CATALOG, UNIFIED_CATALOG, D1_CATALOG, M5_CATALOG],
        include_str!("../../contracts/requirements/call-history-schema-catalog.json"),
    )
}

pub(crate) fn router() -> Router<NativeState> {
    if std::env::var("NEKOTRIBE_B22_CALL_HISTORY").as_deref() == Ok("0") {
        return Router::new();
    }
    Router::new().route(
        "/api/v2/calls/history",
        get(read).layer(Extension(load_catalog().map(Arc::new))),
    )
}

struct Page {
    limit: i64,
    before: Option<(String, String)>,
}

fn invalid() -> ApiError {
    ApiError::bad_request("通话记录分页参数错误")
}

fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "通话记录暂不可用")
}

impl Page {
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

fn text(row: &DbRow, key: &str) -> Result<String, DbError> {
    row.get(key)
        .and_then(DbValue::as_str)
        .map(str::to_owned)
        .ok_or(DbError::SchemaNotReady)
}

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

fn history(
    db: &oracle::Connection,
    catalog: &Value,
    viewer: i64,
    page: Page,
) -> Result<Value, DbError> {
    db.execute("SET TRANSACTION READ ONLY", &[])?;
    let tx = OracleTx::new(db);
    let result: Result<Value, DbError> = (|| {
        readiness::check_b22_catalog(db, catalog)?;
        let (at, id) = page
            .before
            .map_or((DbValue::Null, DbValue::Null), |(at, id)| {
                (DbValue::String(at), DbValue::String(id))
            });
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
    let rollback = tx.rollback();
    let response = result?;
    rollback?;
    Ok(response)
}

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
