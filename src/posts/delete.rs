// 帖子逻辑删除接口与存储执行模块。
// 负责处理 `DELETE /api/v2/posts/{id}` 的身份校验、路径 ID 解析与软删除落库，
// 通过先查作者再带条件更新的方式精确区分“帖子不存在（404）”与“非作者无权删除（422）”。
// 上游由 Axum 路由调用 `remove`，下游经 `NativeState.repository` 委托至 `remove_from_store`。

/// 帖子软删除操作的结果状态。
#[derive(Debug, PartialEq, Eq)]
pub enum PostDelete {
    /// 目标帖子不存在或已被删除（含并发软删除场景）。
    Missing,
    /// 当前登录用户不是该帖子作者，无权删除。
    NotOwner,
    /// 软删除标记已成功更新。
    Deleted,
}

use crate::{
    auth::{
        session_repository::SessionExecutor,
        sessions::{NativeState, SessionStoreError},
    },
    db::{oracle::BindMap, value::DbValue},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{OriginalUri, State},
    http::{header, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};

/// 处理 `DELETE /api/v2/posts/{id}`：校验登录态与路径 ID 后执行软删除，并禁止响应缓存。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result = async {
        // 先校验登录态，再从原始未解码路径提取帖子 ID 保持与转发路由一致的校验规则。
        let actor = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let raw = uri.path().strip_prefix("/api/v2/posts/").unwrap_or("");
        let id = crate::posts::create_request::parse_repost_id(raw)?;
        match state
            .repository
            .delete_post(actor, id)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            PostDelete::Missing => Err(ApiError::not_found("帖子不存在")),
            PostDelete::NotOwner => Err(ApiError::unprocessable("只能删除自己的帖子")),
            PostDelete::Deleted => Ok(Json(V2Response::null("post deleted")).into_response()),
        }
    }
    .await;
    // 无论成功或失败均注入 private, no-store，避免写操作响应被中间层缓存。
    let mut response = result.into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

/// 在数据库中执行帖子软删除：先查作者校验归属，再以 `author_id` + `is_deleted=0` 原子条件更新。
pub(crate) async fn remove_from_store<E: SessionExecutor>(
    executor: &E,
    actor: u64,
    id: u64,
) -> Result<PostDelete, SessionStoreError> {
    let actor = i64::try_from(actor).map_err(|_| SessionStoreError)?;
    let id = i64::try_from(id).map_err(|_| SessionStoreError)?;
    // 第一步先读取未删除帖子的作者 ID，用于准确区分不存在与非本人操作。
    let rows = executor
        .query(
            "SELECT author_id FROM n_posts WHERE post_id=:post_id AND is_deleted=0",
            BindMap::from([("post_id".into(), DbValue::I64(id))]),
        )
        .await?;
    let Some(row) = rows.first() else {
        return Ok(PostDelete::Missing);
    };
    let owner = row
        .get("AUTHOR_ID")
        .and_then(DbValue::as_i64)
        .ok_or(SessionStoreError)?;
    if owner != actor {
        return Ok(PostDelete::NotOwner);
    }
    // 第二步带归属与未删除条件执行软删除；影响行数为 0 说明期间已被并发删除。
    let changed=executor.execute("UPDATE n_posts SET is_deleted=1 WHERE post_id=:post_id AND author_id=:user_id AND is_deleted=0",BindMap::from([("post_id".into(),DbValue::I64(id)),("user_id".into(),DbValue::I64(actor))])).await?;
    match changed {
        0 => Ok(PostDelete::Missing),
        1 => Ok(PostDelete::Deleted),
        _ => Err(SessionStoreError),
    }
}
