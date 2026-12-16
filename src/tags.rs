// 话题/标签（Tags）V2 HTTP 读接口模块。
// 职责：提供单个话题统计分析接口（`tag_analytics`）以及标签分页列表与热门标签榜接口（`list_tags`）。
// 核心流程：提取并验签 Access Token、刷新会话活跃状态后委托仓储查询，统一返回 V2 信封并附加 `private, no-store`。
// 关键不变量：热门标签路径 `/api/v2/tags/trending` 忽略搜索词，普通列表将非空关键词包裹为 `%keyword%` 模糊查询。

use crate::{
    auth::{
        session_list::SessionPage,
        sessions::{access_token, NativeState},
        TokenKind,
    },
    httpx::errors::ApiError,
    posts::list::parse_post_list_query,
};
use axum::{
    extract::{OriginalUri, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

/// 标签分页查询参数：封装分页窗口、已包裹 `%` 的模糊搜索串及是否为热门榜单模式。
#[derive(Debug, Clone, PartialEq)]
pub struct TagListQuery {
    pub page: SessionPage,
    pub q: Option<String>,
    pub trending: bool,
}

/// 单个话题统计分析入口，统一为成功和错误响应附加 `Cache-Control: private, no-store`。
pub(crate) async fn tag_analytics(
    State(state): State<NativeState>,
    Path(name): Path<String>,
    headers: HeaderMap,
) -> Response {
    let mut response = tag_analytics_inner(state, name, headers)
        .await
        .into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response
}

/// 话题统计分析核心逻辑：鉴权与会话保活后校验非空话题名，按当前查看者上下文查询话题统计。
async fn tag_analytics_inner(
    state: NativeState,
    name: String,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let token = access_token(&headers);
    if token.is_empty() {
        return Err(ApiError::unauthorized("请先登录"));
    }
    let claims = state
        .codec
        .verify(&token, TokenKind::Access, (state.clock)())
        .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
    if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    if name.is_empty() {
        return Err(ApiError::bad_request("name 参数错误"));
    }
    let result = state
        .repository
        .read_tag_analytics(claims.user_id, &name)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .ok_or_else(|| ApiError::not_found("话题不存在"))?;
    Ok(Json(json!({"code":200,"message":"success","data":result,"meta":null})).into_response())
}

/// 标签列表与热门标签共用处理器：鉴权后复用帖子列表查询解析器，根据请求路径切换热门榜或关键词过滤模式。
pub(crate) async fn list_tags(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let token = access_token(&headers);
    if token.is_empty() {
        return Err(ApiError::unauthorized("请先登录"));
    }
    let claims = state
        .codec
        .verify(&token, TokenKind::Access, (state.clock)())
        .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
    if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    let values = parse_post_list_query(uri.query().unwrap_or_default());
    // 热门标签路由固定按热度排序，不启用关键词模糊匹配。
    let trending = uri.path() == "/api/v2/tags/trending";
    let q = if !trending && !values.search.is_empty() {
        Some(format!("%{}%", values.search))
    } else {
        None
    };
    let query = TagListQuery {
        page: values.page,
        q,
        trending,
    };
    let (items, total) = state
        .repository
        .list_tags(&query)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    let mut response=Json(json!({"code":200,"message":"success","data":items,"meta":{"page":query.page.page,"page_size":query.page.page_size,"total":total,"has_next":query.page.end<total as f64}})).into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}
