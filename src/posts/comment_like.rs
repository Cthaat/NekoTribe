// 帖子评论点赞与取消点赞 HTTP 接口处理模块。
// 核心流程：校验查看者登录态与评论 ID -> 调用仓储层原子切换点赞状态 -> 若为首次点赞则生成、水合并按推送偏好广播通知 -> 返回统一 JSON 响应并附带 `private, no-store` 防缓存头。
// 关键不变量：幂等重复点赞与取消点赞不生成通知；实时事件推送失败仅打日志降级，不阻断主请求成功。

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
use serde_json::{json, Map, Value};

/// 处理评论点赞请求，委托 `respond` 以 `liked = true` 执行状态写入与通知流程。
pub(crate) async fn add(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    respond(state, raw, headers, true).await
}

/// 处理取消评论点赞请求，委托 `respond` 以 `liked = false` 移除点赞记录。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    respond(state, raw, headers, false).await
}

/// 统一执行评论点赞状态变更，并为成功与错误响应均强制添加 `Cache-Control: private, no-store`。
async fn respond(state: NativeState, raw: String, headers: HeaderMap, liked: bool) -> Response {
    let mut response = run(state, raw, headers, liked).await.into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response
}
/// 核心点赞业务流程：完成身份与目标校验、数据库状态更新、可选点赞通知推送及响应组装。
async fn run(
    state: NativeState,
    raw: String,
    headers: HeaderMap,
    liked: bool,
) -> Result<Response, ApiError> {
    // 校验访问令牌并解析规范正整数评论 ID。
    let (viewer, id) = super::bookmark::interaction_identity(&state, &raw, &headers).await?;
    // 持久化点赞或取消点赞状态；返回 `None` 表示评论不存在或对当前查看者不可见。
    let outcome = state
        .repository
        .set_comment_like(viewer, id, liked)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .ok_or_else(|| ApiError::not_found("评论不存在"))?;
    // 仅在本次实际插入新点赞记录时触发通知，避免重复点赞或取消点赞产生噪声通知。
    if outcome.inserted {
        if let Some(stored) = state
            .repository
            .prepare_comment_like_notification(viewer, id)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            if let Some(mut notification) = state
                .repository
                .read_notification(stored.recipient, stored.id)
                .await
                .map_err(|_| ApiError::server_error("服务器内部错误"))?
            {
                // 补全通知中的操作者资料与头像 URL 等展示字段。
                crate::notifications::hydrate_notification(
                    &state,
                    stored.recipient,
                    &mut notification,
                )
                .await?;
                // 收件人开启实时推送时广播事件；发布器未配置或发送失败仅降级记录日志。
                if stored.push_enabled {
                    let mut data = Map::new();
                    data.insert("notification".into(), notification);
                    data.insert("notification_type".into(), Value::String("like".into()));
                    let sent = match &state.notification_publisher {
                        Some(p) => p
                            .publish(stored.recipient, "notification_created", &data)
                            .await
                            .is_ok(),
                        None => false,
                    };
                    if !sent {
                        eprintln!("notification delivery unavailable");
                    }
                }
            }
        }
    }
    Ok(Json(V2Response::ok(
        json!({"comment_id":id,"is_liked":liked,"likes_count":outcome.count}),
    ))
    .into_response())
}
