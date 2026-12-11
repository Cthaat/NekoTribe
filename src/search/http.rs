use super::{
    history,
    protocol::{invalid, query_text, Binding, CursorKey, Params, TYPES},
    sources,
    trends::Trends,
};
use crate::{
    auth::{
        sessions::{access_token, CorsPolicy, SessionRepository},
        TokenCodec, TokenKind,
    },
    db::pool::OraclePool,
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode, Uri},
    middleware,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::Arc;

#[derive(Clone)]
struct Service {
    key: CursorKey,
    db: OraclePool,
    trends: Trends,
    codec: Arc<TokenCodec>,
    repository: Arc<dyn SessionRepository>,
}
struct Failure(ApiError);
impl From<ApiError> for Failure {
    fn from(error: ApiError) -> Self {
        Self(error)
    }
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let mut response = self.0.status().into_response();
        response.extensions_mut().insert(self.0);
        response
    }
}
async fn error_transport(request: axum::extract::Request, next: middleware::Next) -> Response {
    let path = request.uri().path().to_owned();
    let mut response = next.run(request).await;
    let Some(error) = response.extensions_mut().remove::<ApiError>() else {
        return response;
    };
    let status = error.status();
    let message = error.to_string();
    (
        status,
        Json(json!({"error":true,"url":path,"statusCode":status.as_u16(),
        "statusMessage":message,"message":message,"data":error.body()})),
    )
        .into_response()
}
fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "搜索服务暂不可用")
}
fn response(data: Value, meta: Value) -> Response {
    Json(json!({"code":200,"message":"success","data":data,"meta":meta})).into_response()
}
pub(crate) fn router(
    key: Option<CursorKey>,
    db: OraclePool,
    redis: redis::Client,
    keys: &crate::config::env::SigningKeys,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
) -> Result<Router, crate::auth::sessions::SessionStoreError> {
    let Some(key) = key else {
        return Ok(Router::new());
    };
    let codec = Arc::new(
        keys.codec()
            .map_err(|_| crate::auth::sessions::SessionStoreError)?,
    );
    Ok(Router::new()
        .route("/api/v2/search", get(search).head(method_not_allowed))
        .route(
            "/api/v2/search/suggestions",
            get(suggestions).head(method_not_allowed),
        )
        .route(
            "/api/v2/search/trending",
            get(trending).head(method_not_allowed),
        )
        .route(
            "/api/v2/users/me/search-history",
            get(list_history)
                .delete(delete_history)
                .head(method_not_allowed),
        )
        .route_layer(middleware::from_fn(error_transport))
        .route_layer(middleware::from_fn(crate::middleware::rate_limit::admit))
        .layer(middleware::from_fn(crate::middleware::cache::api_no_store))
        .layer(middleware::from_fn_with_state(
            cors,
            crate::auth::sessions::cors_middleware,
        ))
        .with_state(Service {
            key,
            db,
            trends: Trends::new(redis),
            codec,
            repository,
        }))
}
async fn method_not_allowed() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}

impl Service {
    async fn viewer(&self, headers: &HeaderMap) -> Result<Option<i64>, ApiError> {
        let unauthorized = || ApiError::unauthorized("请先登录");
        let token = access_token(headers);
        let cookie = headers.get_all("cookie").iter().any(|h| {
            h.to_str().map_or(true, |s| {
                s.split(';').any(|c| {
                    c.trim()
                        .split('=')
                        .next()
                        .is_some_and(|n| n.trim() == "access_token")
                })
            })
        });
        if token.is_empty() {
            if cookie || headers.contains_key("authorization") {
                return Err(unauthorized());
            }
            return Ok(None);
        }
        let mut cookie_headers = HeaderMap::new();
        for value in headers.get_all("cookie") {
            cookie_headers.append("cookie", value.clone());
        }
        if access_token(&cookie_headers).is_empty()
            && !headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split_whitespace().next())
                .is_some_and(|s| s.eq_ignore_ascii_case("bearer"))
        {
            return Err(unauthorized());
        }
        let claims = self
            .codec
            .verify(
                &token,
                TokenKind::Access,
                chrono::Utc::now().timestamp() as u64,
            )
            .map_err(|_| unauthorized())?;
        let owner = i64::try_from(claims.user_id).map_err(|_| unauthorized())?;
        if self
            .repository
            .touch(&claims)
            .await
            .map_err(|_| unavailable())?
            == 1
        {
            return Ok(Some(owner));
        }
        // The shared touch statement also rejects suspended accounts. Only a live,
        // correctly bound session can distinguish that case from an invalid token.
        let forbidden=self.db.run_blocking(move |c|{
            let blocked:i64=c.query_row_as("SELECT COUNT(*) FROM n_auth_sessions s JOIN n_users u ON u.user_id=s.user_id
              WHERE s.user_id=:1 AND s.session_id=:2 AND s.access_jti=:3 AND s.revoked_at IS NULL
              AND s.access_token_expires_at>CURRENT_TIMESTAMP AND (u.status<>'active' OR u.is_active<>1)",
              &[&owner,&claims.session_id,&claims.jti])?;
            Ok(blocked==1)
        }).await.map_err(|_|unavailable())?;
        Err(if forbidden {
            ApiError::forbidden("账号不可用")
        } else {
            unauthorized()
        })
    }
    async fn owner(&self, headers: &HeaderMap) -> Result<i64, ApiError> {
        self.viewer(headers)
            .await?
            .ok_or_else(|| ApiError::unauthorized("请先登录"))
    }
}

fn binding<'a>(
    resource: &'a str,
    viewer: Option<i64>,
    term: &'a str,
    kind: &'a str,
    limit: usize,
) -> Binding<'a> {
    Binding {
        resource,
        viewer: viewer.map_or_else(|| "guest".into(), |id| id.to_string()),
        term,
        kind,
        limit,
    }
}

async fn search(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let viewer = s.viewer(&headers).await?;
    let p = Params::parse(uri.query(), &["q", "limit", "type", "cursor"])?;
    let display = query_text(p.get("q").ok_or_else(invalid)?)?;
    let limit = p.limit()?;
    let kind = p.get("type").unwrap_or("all");
    if kind != "all" && !TYPES.contains(&kind) {
        return Err(invalid().into());
    }
    let term = display.to_ascii_lowercase();
    let b = binding("search", viewer, &term, kind, limit);
    let after = p.get("cursor").map(|c| b.consume(&s.key, c)).transpose()?;
    let first = after.is_none();
    let selected = kind.to_owned();
    let query = term.clone();
    let page =
        s.db.run_blocking(move |c| {
            let page = sources::search(c, viewer, &query, &selected, limit, after.as_ref())?;
            if let Some(owner) = viewer.filter(|_| first) {
                c.rollback()?; // End the read-only snapshot before the history write.
                history::record(c, owner, &query, &display)?;
            }
            Ok(page)
        })
        .await
        .map_err(|_| unavailable())?;
    let next = page.last.as_ref().map(|last| b.issue(&s.key, last));
    if let Some(source) = page.source.filter(|_| first) {
        s.trends.record(&term, source).await;
    }
    Ok(response(
        page.data,
        json!({"limit":limit,"next_cursor":next}),
    ))
}

async fn suggestions(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let viewer = s.viewer(&headers).await?;
    let p = Params::parse(uri.query(), &["q", "limit"])?;
    let term = query_text(p.get("q").ok_or_else(invalid)?)?.to_ascii_lowercase();
    let limit = p.limit()?;
    let data =
        s.db.run_blocking(move |c| sources::suggest(c, viewer, &term, limit))
            .await
            .map_err(|_| unavailable())?;
    Ok(response(data, Value::Null))
}
async fn trending(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let viewer = s.viewer(&headers).await?;
    let p = Params::parse(uri.query(), &["window", "limit"])?;
    let week = match p.get("window").unwrap_or("24h") {
        "7d" => true,
        "24h" => false,
        _ => return Err(invalid().into()),
    };
    let limit = p.limit()?;
    let events = s.trends.read(week).await.map_err(|_| unavailable())?;
    let data = if events.is_empty() {
        json!([])
    } else {
        s.db.run_blocking(move |c| sources::recheck(c, viewer, events, limit))
            .await
            .map_err(|_| unavailable())?
    };
    Ok(response(data, Value::Null))
}
async fn list_history(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let owner = s.owner(&headers).await?;
    let p = Params::parse(uri.query(), &["limit", "cursor"])?;
    let limit = p.limit()?;
    let b = binding("history", Some(owner), "", "all", limit);
    let after = p.get("cursor").map(|c| b.consume(&s.key, c)).transpose()?;
    let (items, last) =
        s.db.run_blocking(move |c| history::page(c, owner, after, limit))
            .await
            .map_err(|_| unavailable())?;
    Ok(response(
        json!(items),
        json!({"limit":limit,"next_cursor":last.map(|v|b.issue(&s.key,&v))}),
    ))
}
pub(super) fn selector(uri: &Uri) -> Result<Option<String>, ApiError> {
    let p = Params::parse(uri.query(), &["q", "clear"])?;
    match (p.get("q"), p.get("clear")) {
        (Some(q), None) => Ok(Some(query_text(q)?.to_ascii_lowercase())),
        (None, Some("true")) => Ok(None),
        _ => Err(invalid()),
    }
}
async fn delete_history(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let owner = s.owner(&headers).await?;
    let term = selector(&uri)?;
    let deleted =
        s.db.run_blocking(move |c| history::remove(c, owner, term))
            .await
            .map_err(|_| unavailable())?;
    Ok(response(json!({"deleted":deleted}), Value::Null))
}
