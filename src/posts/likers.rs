// 帖子点赞用户列表查询接口与 SQL 契约加载模块。
// 核心流程：校验登录用户与帖子 ID -> 解析标准分页参数 -> 从仓储查询点赞用户与总数 -> 通过 `storage_urls.normalize_avatar` 规范化每位用户头像 URL -> 输出分页 JSON 并强制写入 `Cache-Control: private, no-store`。
// 关键不变量：列表 SQL 语句由 `contracts/requirements/post-likers.json` 编译期嵌入并单次初始化缓存；帖子不可见或不存在时返回 404。

use crate::{
    auth::{session_list::session_pagination, sessions::NativeState},
    httpx::errors::ApiError,
    posts::bookmark::interaction_identity,
};
use axum::{
    extract::{OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use std::sync::OnceLock;

/// 懒加载并返回 `post-likers.json` 契约中定义的点赞用户分页查询 SQL。
pub(crate) fn statement() -> &'static str {
    #[derive(serde::Deserialize)]
    struct Statements {
        list: String,
    }
    static SQL: OnceLock<Statements> = OnceLock::new();
    &SQL.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/post-likers.json"
        ))
        .expect("valid post likers SQL contract")
    })
    .list
}

/// 帖子点赞用户列表 HTTP 处理器，返回规范化头像后的分页用户列表，并统一添加防缓存响应头。
pub(crate) async fn list(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result: Result<Json<Value>, ApiError> = async {
        // 校验查看者登录态并解析目标帖子 ID 与分页参数。
        let (viewer, id) = interaction_identity(&state, &raw, &headers).await?;
        let page = session_pagination(uri.query().unwrap_or_default());
        let internal_error = || ApiError::server_error("服务器内部错误");
        // 读取点赞用户列表；仓储返回 `None` 说明帖子不存在或对当前查看者不可见。
        let (mut users, total) = state
            .repository
            .list_post_likers(viewer, id, page)
            .await
            .map_err(|_| internal_error())?
            .ok_or_else(|| ApiError::not_found("帖子不存在"))?;
        // 逐项规范化用户头像路径为完整的外部访问 URL。
        for user in &mut users {
            let avatar = user["avatar_url"].as_str().unwrap_or_default();
            user["avatar_url"] = state
                .storage_urls
                .normalize_avatar(avatar)
                .map_err(|_| internal_error())?
                .into();
        }
        Ok(Json(json!({"code": 200, "message": "success", "data": users, "meta": {
            "page": page.page, "page_size": page.page_size, "total": total, "has_next": page.end < total as f64
        }})))
    }
    .await;
    // 无论成功或失败均强制添加 `private, no-store`，避免包含登录态的列表被代理缓存。
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
