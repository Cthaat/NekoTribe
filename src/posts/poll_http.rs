// 普通帖与群组帖投票功能的 HTTP 路由及处理器模块。
// 核心流程：`router` 注册普通帖和群组帖的读取投票与提交选票四条路由 -> `respond` 统一依据路由与请求方法决定鉴权策略、解析路径目标与选票 JSON -> 调用仓储 `post_poll` 并将领域 `Outcome` 映射为精确的 HTTP 状态码与错误提示 -> 为所有响应写入 `Cache-Control: private, no-store`。
// 关键不变量：普通帖读投票允许匿名访问，但群组路由、投票写入及显式携带访问令牌时必须通过鉴权；群组与普通帖缺失分别返回区分化的 404 提示文案。

use crate::{
    auth::sessions::{access_token, NativeState},
    group_content::{parse_content_id, parse_post_id},
    httpx::{errors::ApiError, response::V2Response},
    posts::{
        bookmark::interaction_actor,
        polls::{parse_ballot, Operation, Outcome, Target},
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use std::collections::HashMap;

/// 注册普通帖与群组帖的投票查询（GET）及投票提交（POST）路由。
pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route("/api/v2/posts/{id}/poll", get(read))
        .route("/api/v2/posts/{id}/poll/vote", post(vote))
        .route("/api/v2/groups/{id}/posts/{post_id}/poll", get(read))
        .route("/api/v2/groups/{id}/posts/{post_id}/poll/vote", post(vote))
}

/// 构造投票特性底层表结构未就绪时的 50301 服务不可用错误。
pub(crate) fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        50301,
        "服务暂不可用，请稍后重试。",
    )
}

/// 查询投票详情及当前用户已选状态 HTTP 入口。
async fn read(
    State(state): State<NativeState>,
    Path(params): Path<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    respond(state, params, headers, None).await
}

/// 提交投票选票 HTTP 入口。
async fn vote(
    State(state): State<NativeState>,
    Path(params): Path<HashMap<String, String>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    respond(state, params, headers, Some(body)).await
}

/// 统一处理投票读取与投票提交：执行条件鉴权、路径目标解析、选票解析、仓储分派与领域错误映射。
async fn respond(
    state: NativeState,
    params: HashMap<String, String>,
    headers: HeaderMap,
    body: Option<Body>,
) -> Response {
    let result = async {
        // 路由携带 `post_id` 表示群组帖投票，否则为普通帖投票。
        let grouped = params.get("post_id");
        let voting = body.is_some();
        // 群组路由、提交选票或请求显式携带 Token 时强制鉴权；普通帖匿名读投票允许 `viewer = None`。
        let viewer = if grouped.is_some() || voting || !access_token(&headers).is_empty() {
            Some(interaction_actor(&state, &headers).await?)
        } else {
            None
        };
        let id = parse_content_id(params.get("id").map_or("", String::as_str), "id")? as i64;
        let target = match grouped {
            Some(raw) => Target::Group {
                group_id: id,
                post_id: parse_post_id(raw)? as i64,
            },
            None => Target::Regular(id),
        };
        // 写操作限制请求体不超过 1 MiB 并解析选票选项 ID 列表；读操作直接构造 `Operation::Read`。
        let operation = if let Some(body) = body {
            let bytes = to_bytes(body, 1 << 20)
                .await
                .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
            Operation::Vote(parse_ballot(&bytes)?)
        } else {
            Operation::Read
        };
        let outcome = state
            .repository
            .post_poll(viewer, target, operation)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        // 将投票领域结果枚举映射为对应 HTTP 状态码与业务提示信息。
        let poll = match outcome {
            Outcome::Found(poll) => poll,
            Outcome::MissingPost if grouped.is_some() => {
                return Err(ApiError::not_found("群组帖子不存在"))
            }
            Outcome::MissingPost => return Err(ApiError::not_found("帖子不存在")),
            Outcome::MissingGroup => return Err(ApiError::not_found("群组不存在")),
            Outcome::MissingPoll => return Err(ApiError::not_found("投票不存在")),
            Outcome::Forbidden => return Err(ApiError::forbidden("无权参与群组投票")),
            Outcome::Closed => return Err(ApiError::conflict("投票已截止")),
            Outcome::Duplicate => return Err(ApiError::conflict("已提交选票")),
            Outcome::InvalidChoice => return Err(ApiError::bad_request("投票选项与原帖不匹配")),
            Outcome::Unavailable => return Err(unavailable()),
        };
        let message = if voting { "vote recorded" } else { "success" };
        Ok::<_, ApiError>(Json(V2Response::ok_with_message(poll, message)))
    }
    .await;
    // 投票数据包含实时计数及用户个人投票态，强制禁止中间层缓存。
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
