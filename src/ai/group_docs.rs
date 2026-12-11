use axum::{
    body::Body,
    extract::{OriginalUri, State},
    http::Request,
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};

use super::{
    candidate_session,
    group_docs_store::{self as store, Failure, Page},
    translation::{http_error_at, unavailable},
};
use crate::{
    auth::sessions::{access_token, NativeState},
    db::pool::OraclePool,
    httpx::{errors::ApiError, response::V2Response},
};

pub(crate) const COLLECTION: &str = "/api/v2/groups/{id}/knowledge-docs";
pub(crate) const ITEM: &str = "/api/v2/groups/{id}/knowledge-docs/{doc_id}";

pub(crate) fn router() -> Router<NativeState> {
    if std::env::var("NEKOTRIBE_B23_KNOWLEDGE_DOCS").as_deref() == Ok("0") {
        return Router::new();
    }
    Router::new()
        .route(COLLECTION, get(list).post(super::group_docs_write::mutate))
        .route(
            ITEM,
            get(detail)
                .patch(super::group_docs_write::mutate)
                .delete(super::group_docs_write::mutate),
        )
}

pub(super) fn invalid() -> ApiError {
    ApiError::bad_request("Invalid group document request")
}

pub(super) fn response(path: &'static str, failure: Failure) -> Response {
    let error = match failure {
        Failure::Session => candidate_session::denied(),
        Failure::Hidden => ApiError::not_found("Group or document not found"),
        Failure::Forbidden => ApiError::forbidden("Current group owner required"),
        Failure::Conflict => ApiError::conflict("Document revision changed"),
        Failure::Unavailable => unavailable(),
    };
    http_error_at(path, error)
}

pub(super) fn id(raw: &str) -> Option<i64> {
    if raw.is_empty()
        || raw.len() > 15
        || raw.starts_with('0')
        || !raw.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    raw.parse().ok()
}

pub(super) fn keys(path: &str) -> Option<(i64, Option<i64>)> {
    let (group, tail) = path
        .strip_prefix("/api/v2/groups/")?
        .split_once("/knowledge-docs")?;
    let doc = if tail.is_empty() {
        None
    } else {
        Some(id(tail.strip_prefix('/')?)?)
    };
    Some((id(group)?, doc))
}

fn page(query: Option<&str>) -> Option<Page> {
    let (mut limit, mut before) = (None, None);
    for (key, value) in url::form_urlencoded::parse(query.unwrap_or_default().as_bytes()) {
        match key.as_ref() {
            "limit" if limit.is_none() => limit = Some(id(&value).filter(|limit| *limit <= 50)?),
            "before_id" if before.is_none() => before = Some(id(&value)?),
            _ => return None,
        }
    }
    Some(Page {
        before,
        limit: limit.unwrap_or(20),
    })
}

async fn list(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    pool: Option<Extension<OraclePool>>,
    request: Request<Body>,
) -> Response {
    let token = access_token(request.headers());
    let Some((group, None)) = keys(uri.path()) else {
        return http_error_at(COLLECTION, invalid());
    };
    let Some(page) = page(uri.query()) else {
        return http_error_at(COLLECTION, invalid());
    };
    let session = match candidate_session::claims(&state, &token) {
        Ok(session) => session,
        Err(error) => return http_error_at(COLLECTION, error),
    };
    let Some(Extension(pool)) = pool else {
        return response(COLLECTION, Failure::Unavailable);
    };
    match store::list(&pool, session, group, page).await {
        Ok(data) => Json(data).into_response(),
        Err(error) => response(COLLECTION, error),
    }
}

async fn detail(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    pool: Option<Extension<OraclePool>>,
    request: Request<Body>,
) -> Response {
    let token = access_token(request.headers());
    let Some((group, Some(doc))) = keys(uri.path()) else {
        return http_error_at(ITEM, invalid());
    };
    if uri.query().is_some_and(|query| !query.is_empty()) {
        return http_error_at(ITEM, invalid());
    }
    let session = match candidate_session::claims(&state, &token) {
        Ok(session) => session,
        Err(error) => return http_error_at(ITEM, error),
    };
    let Some(Extension(pool)) = pool else {
        return response(ITEM, Failure::Unavailable);
    };
    match store::read(&pool, session, group, move |db| {
        store::read_detail(db, group, doc)
    })
    .await
    {
        Ok(data) => Json(V2Response::ok(data)).into_response(),
        Err(error) => response(ITEM, error),
    }
}
