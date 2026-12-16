// 个人帖子草稿箱 HTTP 路由与请求分发模块。
// 覆盖草稿列表查询、新建、编辑、删除、定时发布、取消定时及立即发布全套 REST 端点。
// 上游接入主路由，下游将解析后的 `Operation` 交给 `draft_store` 执行事务；
// 若草稿立即发布成功并产生 `Notice`，在响应前经 `draft_worker::notify` 投递发帖通知。
// 关键不变量：全部接口要求已登录用户身份，且统一设置 `Cache-Control: private, no-store`。

use super::{
    bookmark::interaction_actor,
    create_notification::NotificationContext,
    draft_input::{parse_id, parse_payload, parse_query, parse_schedule},
    draft_store::{contract, Operation, Outcome},
};
use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderValue, Method, Request},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};

/// 构建 `/api/v2/users/me/drafts` 子路由，涵盖集合、单条草稿、定时调度及发布动作。
pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route("/api/v2/users/me/drafts", get(collection).post(collection))
        .route("/api/v2/users/me/drafts/{id}", put(item).delete(item))
        .route(
            "/api/v2/users/me/drafts/{id}/schedule",
            put(item).delete(item),
        )
        .route("/api/v2/users/me/drafts/{id}/publish", post(item))
}

/// 处理无路径 ID 的草稿集合端点（`GET` 列表 / `POST` 新建）。
async fn collection(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    request: Request<Body>,
) -> Response {
    respond(state, uri, None, request).await
}

/// 处理带草稿 ID 的资源端点（编辑、删除、定时/取消定时、立即发布）。
async fn item(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    Path(id): Path<String>,
    request: Request<Body>,
) -> Response {
    respond(state, uri, Some(&id), request).await
}

/// 草稿接口统一执行入口：完成鉴权、参数解析、操作路由、仓储执行、通知触发与无缓存响应封装。
async fn respond(
    state: NativeState,
    uri: axum::http::Uri,
    id: Option<&str>,
    request: Request<Body>,
) -> Response {
    let result = async {
        let (parts, body) = request.into_parts();
        // 所有草稿操作均限定于当前已认证用户自身，且按需延迟读取受契约上限约束的请求体。
        let owner = interaction_actor(&state, &parts.headers).await?;
        let id = id.map(|value| parse_id(value, "id")).transpose()?;
        let read_body = async move {
            to_bytes(body, contract().max_payload_bytes)
                .await
                .map_err(|_| ApiError::bad_request("请求体参数错误"))
        };
        // 按 HTTP 方法、草稿 ID 及子路径后缀分发为具体的 `draft_store::Operation`。
        let (operation, message) = match (parts.method, id) {
            (Method::GET, None) => (
                Operation::List(parse_query(uri.query().unwrap_or_default())?),
                "success",
            ),
            (Method::POST, None) => (
                Operation::Create(parse_payload(&read_body.await?)?),
                "draft saved",
            ),
            (Method::PUT, Some(id)) if uri.path().ends_with("/schedule") => (
                Operation::Schedule(id, parse_schedule(&read_body.await?)?),
                "draft scheduled",
            ),
            (Method::PUT, Some(id)) => (
                Operation::Edit(id, parse_payload(&read_body.await?)?),
                "draft saved",
            ),
            (Method::DELETE, Some(id)) if uri.path().ends_with("/schedule") => {
                (Operation::Unschedule(id), "draft unscheduled")
            }
            (Method::DELETE, Some(id)) => (Operation::Remove(id), "draft deleted"),
            (Method::POST, Some(id)) => (Operation::Publish(id), "draft published"),
            _ => return Err(ApiError::route_not_found()),
        };
        let outcome = state
            .repository
            .post_draft(owner, operation, &state.storage_urls)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        match outcome {
            Outcome::Saved(value, notice) => {
                // 仅当发布操作生成通知载荷时触发下游通知，通知失败不影响已提交的发布结果。
                if let Some(notice) = notice {
                    super::draft_worker::notify(&NotificationContext::from(&state), notice).await;
                }
                Ok(Json(V2Response::ok_with_message(value, message)))
            }
            Outcome::Rejected(error) => Err(error),
        }
    }
    .await;
    // 统一禁用草稿响应缓存，保护私人草稿数据安全。
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
