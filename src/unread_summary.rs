use crate::{
    ai::conversation_http::ModerationSettings,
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
    std::env::var("NEKOTRIBE_B12_UNREAD_SUMMARY").as_deref() == Ok("1")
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

pub(crate) fn admin_list(accounts: &str) -> String {
    let names: Vec<_> = accounts
        .split(',')
        .map(crate::auth::login::js_trim)
        .filter(|name| !name.is_empty())
        .map(str::to_lowercase)
        .collect();
    json!(names).to_string()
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
        let accounts = settings.map(|Extension(s)| s.accounts).unwrap_or_default();
        state
            .repository
            .unread_summary(claims.user_id, admin_list(&accounts))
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
