// 帖子局部编辑 HTTP 入口处理模块。
// 核心流程：校验登录操作者与路径帖子 ID -> 限制并读取 1 MiB 以内的更新请求体 -> 解析局部更新载荷 -> 调用 `update_post_atomic` 执行原子事务更新并将领域拒绝枚举映射为 HTTP 错误 -> 以作者视角回读并水合最新帖子详情 -> 返回响应并统一附加 `Cache-Control: private, no-store`。
// 关键不变量：所有成功与失败响应均强制禁止缓存；作者校验失败返回 422，风控限制返回 403，Markdown 与编辑历史架构未就绪返回 50301。

use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
    posts::{
        bookmark::interaction_actor, create_request::parse_repost_id, detail::hydrate_post,
        update_request::parse_update_body, update_transaction::PostUpdate,
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{OriginalUri, State},
    http::{header, HeaderValue, Request},
    response::{IntoResponse, Response},
    Json,
};

/// 帖子局部编辑 HTTP 处理器（`PATCH/PUT /api/v2/posts/{id}`），负责鉴权、参数解析、原子更新、详情水合及防缓存头写入。
pub(crate) async fn edit(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    request: Request<Body>,
) -> Response {
    let result = async {
        let (parts, body) = request.into_parts();
        // 校验登录身份，并从原始路径剥离 `/api/v2/posts/` 前缀解析规范正整数帖子 ID。
        let actor = interaction_actor(&state, &parts.headers).await?;
        let id = parse_repost_id(
            uri.path()
                .strip_prefix("/api/v2/posts/")
                .unwrap_or_default(),
        )?;
        // 限制请求体最大为 1 MiB 防止大载荷滥用。
        let bytes = to_bytes(body, 1024 * 1024)
            .await
            .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
        let content_type = parts
            .headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let input = parse_update_body(&bytes, content_type)?;
        // 执行数据库原子更新，并将 `PostUpdate` 的各类业务拒绝状态映射为精确的 HTTP 错误。
        match state
            .repository
            .update_post_atomic(actor, id, &input)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            PostUpdate::Updated => {}
            PostUpdate::Missing => return Err(ApiError::not_found("帖子不存在")),
            PostUpdate::NotOwner => return Err(ApiError::unprocessable("只能修改自己的帖子")),
            PostUpdate::MediaUnavailable => {
                return Err(ApiError::bad_request("附件不存在或无权使用"))
            }
            PostUpdate::ContentEmpty => return Err(ApiError::bad_request("content 不能为空")),
            PostUpdate::Invalid => return Err(ApiError::server_error("服务器内部错误")),
            PostUpdate::PublishForbidden => return Err(ApiError::forbidden(crate::moderation::publish_policy::message())),
            PostUpdate::MarkdownUnavailable => return Err(crate::posts::markdown::unavailable()),
            PostUpdate::RevisionsUnavailable => return Err(super::post_revisions::unavailable()),
            PostUpdate::MarkdownNotAllowed => return Err(crate::posts::markdown::not_allowed()),
        }
        // 更新提交后以作者视角重新读取并水合最新帖子对象返回前端。
        let post = state
            .repository
            .read_visible_post(Some(actor), id)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
            .ok_or_else(|| ApiError::not_found("帖子不存在"))?;
        let post = hydrate_post(&state, Some(actor), post).await?;
        Ok(Json(V2Response::ok_with_message(post, "post updated")).into_response())
    }
    .await;
    // 对成功与错误响应均强制添加 `private, no-store`，避免写操作结果被缓存。
    let mut response = result.into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}
