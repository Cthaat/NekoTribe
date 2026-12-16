// 群组知识文档管理接口的 HTTP 路由注册、参数解析与只读处理器模块。
// 提供集合列表（GET）与单篇详情（GET）处理，并将创建/更新/删除路由委托给 `group_docs_write::mutate`；
// 同时向写模块共享路径键解析、ID 校验与存储失败码到 HTTP 错误响应的统一映射。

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

/// 群组知识文档集合路径模板。
pub(crate) const COLLECTION: &str = "/api/v2/groups/{id}/knowledge-docs";
/// 单篇群组知识文档路径模板。
pub(crate) const ITEM: &str = "/api/v2/groups/{id}/knowledge-docs/{doc_id}";

/// 按 `NEKOTRIBE_B23_KNOWLEDGE_DOCS` 特性开关注册群组知识文档的读写路由。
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

/// 构造群组知识文档接口统一的 400 参数错误。
pub(super) fn invalid() -> ApiError {
    ApiError::bad_request("Invalid group document request")
}

/// 将存储层 `Failure` 映射为对应 HTTP 状态码并附带路由路径上下文。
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

/// 严格校验并解析正整数 ID（1~15 位无前导零纯数字）。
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

/// 从原始 URI 路径解析 `(group_id, Option<doc_id>)`，集合路径返回 `None`，单篇路径返回 `Some(doc_id)`。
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

/// 解析文档列表游标分页参数（`limit` 默认 20、上限 50，`before_id` 可选），拒绝任何未知或重复键。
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

/// 处理 `GET /api/v2/groups/{id}/knowledge-docs`：校验路径、分页与 JWT 后按群主权限返回文档元数据列表。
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
    // 列表响应已自行封装 `code`/`message`/`data`/`meta`，直接序列化为 JSON。
    match store::list(&pool, session, group, page).await {
        Ok(data) => Json(data).into_response(),
        Err(error) => response(COLLECTION, error),
    }
}

/// 处理 `GET /api/v2/groups/{id}/knowledge-docs/{doc_id}`：禁止额外查询串，在只读事务内返回文档详情及正文。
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
    // 详情查询不接受任何 query 参数，防止误传或参数走私。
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
