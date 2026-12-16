// 帖子收藏、取消点赞交互处理器及通用交互态鉴权/ID 校验模块。
// 收藏操作按 B2.1 收藏夹特性开关分流：开启时走 `bookmark_membership::ordinary` 以保障与收藏夹映射一致，
// 关闭时走旧仓库接口；同时对外导出 `interaction_actor` 与 `interaction_identity` 供各类交互接口复用。
use crate::{
    auth::{
        sessions::{access_token, NativeState},
        TokenKind,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{Extension, OriginalUri, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

/// HTTP 处理器：收藏帖子（`POST /api/v2/posts/{id}/bookmark`）。
pub(crate) async fn save(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    OriginalUri(uri): OriginalUri,
    pool: Option<Extension<crate::db::pool::OraclePool>>,
    headers: HeaderMap,
) -> Response {
    route_bookmark(state, raw, uri, pool.map(|ext| ext.0), headers, true).await
}

/// HTTP 处理器：取消收藏帖子（`DELETE /api/v2/posts/{id}/bookmark`）。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    OriginalUri(uri): OriginalUri,
    pool: Option<Extension<crate::db::pool::OraclePool>>,
    headers: HeaderMap,
) -> Response {
    route_bookmark(state, raw, uri, pool.map(|ext| ext.0), headers, false).await
}
/// 按 B2.1 收藏夹开关分流普通收藏/取消收藏请求：启用时走事务级收藏夹感知路径，否则走旧仓库路径。
async fn route_bookmark(
    state: NativeState,
    raw: String,
    uri: axum::http::Uri,
    pool: Option<crate::db::pool::OraclePool>,
    headers: HeaderMap,
    save: bool,
) -> Response {
    if super::bookmark_collections::enabled() {
        super::bookmark_membership::ordinary(state, pool, uri, raw, headers, save).await
    } else {
        set_bookmark(state, raw, headers, save)
            .await
            .into_response()
    }
}
/// 旧版收藏状态切换实现（未开启 B2.1 时使用）：鉴权并更新收藏表，帖子不可见时返回 404。
async fn set_bookmark(
    state: NativeState,
    raw: String,
    headers: HeaderMap,
    saved: bool,
) -> Result<Response, ApiError> {
    let (viewer, id) = interaction_identity(&state, &raw, &headers).await?;
    let visible = state
        .repository
        .set_post_bookmark(viewer, id, saved)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    if !visible {
        return Err(ApiError::not_found("帖子不存在"));
    }
    let mut response = Json(V2Response::ok(
        json!({"post_id": id, "is_bookmarked": saved}),
    ))
    .into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}

/// HTTP 处理器：取消帖子点赞（`DELETE /api/v2/posts/{id}/like`），返回最新点赞数并禁止缓存。
pub(crate) async fn remove_like(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (viewer, id) = interaction_identity(&state, &raw, &headers).await?;
    let count = state
        .repository
        .remove_post_like(viewer, id)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .ok_or_else(|| ApiError::not_found("帖子不存在"))?;
    let mut response = Json(V2Response::ok(
        json!({"post_id":id,"is_liked":false,"likes_count":count}),
    ))
    .into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}

/// 校验当前请求登录态并将路径参数严格解析为无前导零、在 JS 安全整数范围内的正整数资源 ID。
pub(crate) async fn interaction_identity(
    state: &NativeState,
    raw: &str,
    headers: &HeaderMap,
) -> Result<(u64, u64), ApiError> {
    let user = interaction_actor(state, headers).await?;
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::bad_request("id 参数错误"));
    }
    let id = raw
        .parse::<u64>()
        .ok()
        .filter(|id| *id > 0 && *id <= 9_007_199_254_740_991)
        .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
    Ok((user, id))
}

/// 通用交互鉴权函数：提取并校验 Access Token 签名/有效期，再通过 `repository.touch` 核验并刷新活跃会话。
pub(crate) async fn interaction_actor(
    state: &NativeState,
    headers: &HeaderMap,
) -> Result<u64, ApiError> {
    let token = access_token(headers);
    if token.is_empty() {
        return Err(ApiError::unauthorized("请先登录"));
    }
    let claims = state
        .codec
        .verify(&token, TokenKind::Access, (state.clock)())
        .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
    // touch 仅当数据库存在未吊销、未过期的对应会话时返回 1，否则视为凭证失效返回 401。
    if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    Ok(claims.user_id)
}
