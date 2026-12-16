// 帖子评论删除模块：处理 `DELETE /api/v2/comments/{id}`。
// 校验登录态与路径评论 ID 后委托仓库执行归属验证与删除，将结果映射为 404/422/200 并禁止缓存。
use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};

/// 评论删除仓库执行结果：区分评论不存在、非评论作者无权删除与删除成功。
#[derive(Debug, PartialEq, Eq)]
pub enum CommentDelete {
    Missing,
    NotOwner,
    Deleted,
}

/// HTTP 处理器入口：执行评论删除，并强制设置 `Cache-Control: private, no-store`。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    let mut response = remove_inner(state, raw, headers).await.into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response
}
/// 评论删除核心流程：解析调用者身份与规范评论 ID，按仓库删除结果映射对应业务状态码。
async fn remove_inner(
    state: NativeState,
    raw: String,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (user, id) = crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
    match state
        .repository
        .delete_post_comment(user, id)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
    {
        CommentDelete::Missing => Err(ApiError::not_found("评论不存在")),
        CommentDelete::NotOwner => Err(ApiError::unprocessable("只能删除自己的评论")),
        CommentDelete::Deleted => Ok(Json(V2Response::null("comment deleted")).into_response()),
    }
}
