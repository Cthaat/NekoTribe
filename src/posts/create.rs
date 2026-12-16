// 普通发帖与转发帖子的 HTTP 入口处理模块。
// 核心流程：鉴权操作者 -> 解析可选转发目标 ID 与请求体（限 1 MiB） -> 调用 `create_post_atomic` 执行原子发帖事务并映射业务拒绝原因 -> 派发发帖互动与提及通知 -> 回读并水合完整帖子后返回。
// 关键不变量：所有响应统一强制设置 `Cache-Control: private, no-store`；仅在原子落库成功后再触发通知与详情回读。

use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
    posts::{
        bookmark::interaction_actor,
        create_notification::notify_created,
        create_request::{parse_create_body, parse_repost_id},
        create_transaction::PostCreation,
        detail::hydrate_post,
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{OriginalUri, State},
    http::{header, HeaderValue, Request},
    response::{IntoResponse, Response},
    Json,
};

/// 原创发帖（含回复、引用、投票、Markdown 长文）HTTP 处理器。
pub(crate) async fn create(State(state): State<NativeState>, request: Request<Body>) -> Response {
    private_response(create_inner(&state, None, request).await)
}

/// 转发帖子 HTTP 处理器，从原始路由 `/api/v2/posts/{id}/retweets` 提取被转发原帖 ID 后复用发帖主流程。
pub(crate) async fn retweet(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    request: Request<Body>,
) -> Response {
    // 直接从 `OriginalUri` 剥离固定路由前后缀，保留原始片段交由 `parse_repost_id` 严格校验。
    let raw = uri
        .path()
        .strip_prefix("/api/v2/posts/")
        .and_then(|s| s.strip_suffix("/retweets"))
        .unwrap_or("");
    private_response(create_inner(&state, Some(raw), request).await)
}

/// 将业务结果转换为响应并统一写入 `Cache-Control: private, no-store`，防止写操作响应被中间层缓存。
fn private_response(result: Result<Response, ApiError>) -> Response {
    let mut response = result.into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

/// 发帖与转发共用的内部核心编排：鉴权、入参解析、原子落库、结果映射、通知触发与帖子详情水合。
async fn create_inner(
    state: &NativeState,
    raw: Option<&str>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    // 校验发帖人会话身份并解析可选的转发原帖 ID。
    let actor = interaction_actor(state, &parts.headers).await?;
    let repost = raw.map(parse_repost_id).transpose()?;
    // 限制请求体最大为 1 MiB，避免恶意超大载荷消耗内存。
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let content_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default();
    let input = parse_create_body(&bytes, content_type, repost)?;
    // 执行数据库原子创建，并将各类领域拒绝状态映射为对应 HTTP 错误码与提示文案。
    let post_id = match state
        .repository
        .create_post_atomic(actor, &input)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
    {
        PostCreation::Created(id) => id,
        PostCreation::ReferenceUnavailable => return Err(ApiError::not_found("帖子不存在")),
        PostCreation::MediaUnavailable => return Err(ApiError::bad_request("媒体不存在或不可用")),
        PostCreation::ContentEmpty => return Err(ApiError::bad_request("content 不能为空")),
        PostCreation::Invalid => return Err(ApiError::server_error("服务器内部错误")),
        PostCreation::PublishForbidden => return Err(ApiError::forbidden(crate::moderation::publish_policy::message())),
        PostCreation::PollUnavailable => return Err(crate::posts::poll_http::unavailable()),
        PostCreation::PollCutoff => return Err(ApiError::bad_request("投票截止时间必须晚于当前时间")),
        PostCreation::MarkdownUnavailable => return Err(crate::posts::markdown::unavailable()),
    };
    // 落库成功后派发回复/转发/引用/@提及通知，再以当前操作者视角回读并水合完整帖子数据。
    notify_created(state, actor, post_id, &input).await?;
    let post = state
        .repository
        .read_visible_post(Some(actor), post_id)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .ok_or_else(|| ApiError::not_found("帖子不存在"))?;
    let post = hydrate_post(state, Some(actor), post).await?;
    let message = if input.repost_of_post_id.is_some() {
        "retweet created"
    } else {
        "post created"
    };
    Ok(Json(V2Response::ok_with_message(post, message)).into_response())
}
