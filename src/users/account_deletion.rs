// 账号注销 HTTP 处理器：负责当前登录用户的注销鉴权、二次确认与密码校验、
// 随机不可逆密码覆写、原子注销事务调用、下游未读/在线状态同步及登录 Cookie 清理。
// 依赖 `account_deletion_transaction` 完成数据库侧的软删除与用户记录脱敏。

use crate::{
    auth::{
        login::request_body,
        otp::required,
        sessions::{access_token, NativeState},
        TokenKind,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{header::SET_COOKIE, HeaderValue, Request},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

/// 处理当前登录用户的账号注销请求。
///
/// 流程：校验 Access Token 及会话活跃度 -> 核对注销确认词（用户名或 `"DELETE"`）与原密码 ->
/// 生成随机密码哈希以乐观锁方式原子注销账号 -> 通知关联私聊对端及在线状态广播 ->
/// 清除浏览器端 `access_token` / `refresh_token` Cookie 并禁止响应缓存。
pub(crate) async fn delete(
    State(state): State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let fail = || ApiError::server_error("服务器内部错误");
    let (parts, body) = request.into_parts();
    // 从请求头/Cookie 提取 Access Token，验签并刷新会话心跳，确保已吊销会话无法执行注销
    let token = access_token(&parts.headers);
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
    // 读取并解析 JSON 请求体（上限 1 MiB）
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = request_body(&parts.headers, &bytes)?;
    let me = state
        .repository
        .login_profile(claims.user_id)
        .await
        .map_err(|_| fail())?
        .ok_or_else(|| ApiError::not_found("用户不存在"))?;
    let password = required(&body, "password")?;
    let confirmation = required(&body, "confirmation")?;
    // 防误操作校验：确认文案必须精确匹配当前用户名，或忽略大小写等于 "DELETE"
    if me["username"].as_str() != Some(&confirmation) && confirmation.to_uppercase() != "DELETE" {
        return Err(ApiError::bad_request("确认内容不匹配"));
    }
    let account = state
        .repository
        .account_credential(claims.user_id)
        .await
        .map_err(|_| fail())?
        .ok_or_else(|| ApiError::not_found("用户不存在"))?;
    // 仅允许处于活跃状态的正常账号发起注销
    if !account.active || account.status != "active" {
        return Err(ApiError::forbidden("账号不可用"));
    }
    let old_hash = account.password_hash;
    let compared = old_hash.clone();
    // bcrypt 校验属于 CPU 密集型计算，放入阻塞线程池避免卡住 Tokio 工作线程
    if !tokio::task::spawn_blocking(move || bcrypt::verify(password, &compared).unwrap_or(false))
        .await
        .map_err(|_| fail())?
    {
        return Err(ApiError::unauthorized("密码错误"));
    }
    // 生成 32 字节高熵随机密码并计算新哈希，用于注销时替换原密码哈希以彻底作废旧凭据
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|_| fail())?;
    let secret = hex::encode(random);
    let hash = tokio::task::spawn_blocking(move || bcrypt::hash(secret, 10))
        .await
        .map_err(|_| fail())?
        .map_err(|_| fail())?;
    // 以 old_hash 作为乐观锁条件执行原子注销；若返回 false 说明并发期间密码或账号状态已变化
    if !state
        .repository
        .delete_account_atomic(claims.user_id, &old_hash, &hash)
        .await
        .map_err(|_| fail())?
    {
        return Err(ApiError::conflict("账号已变更，请重新验证"));
    }
    // 注销已提交：通知与该用户有直连会话的对端刷新未读状态，并尽力推送最新在线状态
    crate::unread_events::audience_changed(crate::unread_events::Audience::DirectPeers(
        claims.user_id,
    ));
    if let Ok(presence) = state.repository.user_presence(claims.user_id).await {
        if let (Some(data), Some(publisher)) =
            (presence.as_object(), state.notification_publisher.as_ref())
        {
            // 在线状态广播属于尽力而为的副作用，失败仅打日志，不影响已完成的注销结果
            if publisher.publish_presence(data).await.is_err() {
                eprintln!("presence delivery unavailable");
            }
        }
    }
    let mut response = Json(V2Response::ok(
        json!({"deleted":true,"user_id":claims.user_id}),
    ))
    .into_response();
    // 下发立即过期的 Cookie 清理客户端登录态，并禁止任何中间层缓存响应
    for cookie in [
        "access_token=; Max-Age=0; Path=/",
        "refresh_token=; Max-Age=0; Path=/",
    ] {
        response
            .headers_mut()
            .append(SET_COOKIE, HeaderValue::from_static(cookie));
    }
    response.headers_mut().insert(
        "cache-control",
        HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}
