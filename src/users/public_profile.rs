// 公开用户资料（Public Profile）查询模块。
// 提供已登录用户按用户 ID 读取目标用户公开资料的接口（`GET /api/v2/users/{id}`），
// 负责访问令牌与会话续活校验、安全正整数 ID 检验、头像地址规范化以及私有防缓存响应头设置。

use crate::{
    auth::{
        sessions::{access_token, NativeState},
        TokenKind,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::Value;

/// 查询指定用户的公开资料处理器（`GET /api/v2/users/{id}`）。
/// 要求有效登录会话，拒绝前导零或超出 JS 安全整数范围（`1..=2^53-1`）的 ID；
/// 仓储层会结合 `claims.user_id` 计算关注/屏蔽关系与资料可见性，返回前规范化 `avatar_url` 并禁用缓存。
pub(crate) async fn get_public(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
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
    // 严格校验路径 ID 为无前导零纯数字且处于 JS 安全正整数范围内
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|c| c.is_ascii_digit()) {
        return Err(ApiError::bad_request("id 参数错误"));
    }
    let target = raw
        .parse::<u64>()
        .ok()
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
    let mut profile = state
        .repository
        .public_profile(claims.user_id, target)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .ok_or_else(|| ApiError::not_found("用户不存在"))?;
    // 按对象存储 URL 策略归一化头像路径，兼容相对存储键与外部地址
    let avatar = profile
        .get("avatar_url")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let avatar = state
        .storage_urls
        .normalize_avatar(avatar)
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    profile
        .as_object_mut()
        .ok_or_else(|| ApiError::server_error("服务器内部错误"))?
        .insert("avatar_url".into(), Value::String(avatar));
    let mut response = Json(V2Response::ok(profile)).into_response();
    // 公开资料内含面向当前查看者的关系字段（如关注态），禁止共享代理缓存
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}
