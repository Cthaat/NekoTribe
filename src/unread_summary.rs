use crate::{
    ai::{conversation_http::ModerationSettings, conversation_store::ModerationPolicy},
    auth::{
        session_repository::SessionExecutor,
        sessions::{access_token, NativeState, SessionStoreError},
        TokenKind,
    },
    db::{oracle::BindMap, value::DbValue},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use serde_json::{json, Value};

pub(crate) const PATH: &str = "/api/v2/sync/unread-summary";
pub(crate) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B12_UNREAD_SUMMARY").as_deref() != Ok("0")
}

pub(crate) fn router() -> Router<NativeState> {
    if enabled() {
        Router::new().route(
            PATH,
            get(read).head(|| async { StatusCode::METHOD_NOT_ALLOWED }),
        )
    } else {
        Router::new()
    }
}

// Each enabled instance opens the same atomically replaced platform policy file on every read.
// A successfully read empty list revokes all moderator counts. No stale environment fallback.
pub(crate) async fn current_admins(
    ceiling: &ModerationPolicy,
) -> Result<String, SessionStoreError> {
    let path =
        std::env::var_os("NEKOTRIBE_B12_MODERATION_ACCOUNTS_FILE").ok_or(SessionStoreError)?;
    let read = async {
        use tokio::io::AsyncReadExt;
        const MAX: u64 = 64 * 1024;
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|_| SessionStoreError)?;
        if !file
            .metadata()
            .await
            .map_err(|_| SessionStoreError)?
            .is_file()
        {
            return Err(SessionStoreError);
        }
        let mut list = String::new();
        file.take(MAX + 1)
            .read_to_string(&mut list)
            .await
            .map_err(|_| SessionStoreError)?;
        if list.len() > MAX as usize || list.contains('\0') {
            return Err(SessionStoreError);
        }
        admin_list(&list, ceiling)
    };
    tokio::time::timeout(std::time::Duration::from_secs(1), read)
        .await
        .map_err(|_| SessionStoreError)?
}

fn admin_list(accounts: &str, ceiling: &ModerationPolicy) -> Result<String, SessionStoreError> {
    let names: Vec<_> = accounts
        .split(',')
        .map(crate::auth::login::js_trim)
        .filter(|name| !name.is_empty())
        .map(str::to_lowercase)
        .collect();
    if names.iter().any(|name| !ceiling.explicitly_lists(name)) {
        return Err(SessionStoreError);
    }
    Ok(json!(names).to_string())
}

// A single Oracle statement has one consistent SCN for all sources, including authorization.
// No result cache or read-through write: the next request observes each independently committed row.
pub(crate) async fn snapshot<E: SessionExecutor>(
    executor: &E,
    viewer: u64,
    accounts: String,
) -> Result<Option<Value>, SessionStoreError> {
    let binds = BindMap::from([
        (
            "viewer".into(),
            DbValue::I64(i64::try_from(viewer).map_err(|_| SessionStoreError)?),
        ),
        ("admins".into(), DbValue::String(accounts)),
    ]);
    let rows = executor
        .query(include_str!("unread_summary.sql"), binds)
        .await?;
    let row = match rows.as_slice() {
        [] => return Ok(None),
        [row] => row,
        _ => return Err(SessionStoreError),
    };
    let mut data = serde_json::Map::new();
    for key in [
        "notifications_unread",
        "dm_unread",
        "channel_unread",
        "mentions_unread",
        "group_invites_pending",
        "moderation_pending",
    ] {
        let value = row
            .get(&key.to_ascii_uppercase())
            .and_then(DbValue::as_i64)
            .and_then(|n| u64::try_from(n).ok())
            .ok_or(SessionStoreError)?;
        data.insert(key.into(), value.into());
    }
    let timestamp = row
        .get("UPDATED_AT")
        .and_then(DbValue::as_str)
        .ok_or(SessionStoreError)?;
    data.insert("updated_at".into(), timestamp.into());
    Ok(Some(Value::Object(data)))
}

fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "摘要暂不可用")
}

async fn read(
    State(state): State<NativeState>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    let (parts, body) = request.into_parts();
    let result = async {
        let token = access_token(&parts.headers);
        let claims = state
            .codec
            .verify(&token, TokenKind::Access, (state.clock)())
            .map_err(|_| ApiError::unauthorized("请先登录"))?;
        if state
            .repository
            .touch(&claims)
            .await
            .map_err(|_| unavailable())?
            != 1
        {
            return Err(ApiError::unauthorized("会话无效"));
        }
        if parts.uri.query().is_some_and(|q| !q.is_empty()) || to_bytes(body, 0).await.is_err() {
            return Err(ApiError::bad_request("不接受查询参数或请求体"));
        }
        let ceiling = settings.ok_or_else(unavailable)?.0.policy();
        let accounts = current_admins(&ceiling).await.map_err(|_| unavailable())?;
        state
            .repository
            .unread_summary(claims.user_id, accounts)
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(|| ApiError::forbidden("账号已被限制"))
    }
    .await;
    match result {
        Ok(data) => Json(V2Response::ok(data)).into_response(),
        Err(error) => {
            let status = error.status();
            let message = error.to_string();
            (
                status,
                Json(json!({"error":true,"url":PATH,"statusCode":status.as_u16(),
                "statusMessage":message,"message":message,"data":error.body()})),
            )
                .into_response()
        }
    }
}
