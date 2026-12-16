// 邮箱 OTP 密码重置 HTTP 处理模块。
// 核心流程：解析并校验请求参数与新密码策略 -> 查询有效的 `password_reset` OTP 哈希 ->
// 执行验证码尝试次数限流 -> 在阻塞线程池校验验证码与计算新密码 bcrypt 哈希 ->
// 调用 `reset_password_atomic` 在单事务内原子消费验证码、更新密码并吊销旧会话/设备。
use crate::{
    auth::{
        login::request_body,
        otp::required,
        otp_attempt_limit::{require_otp_attempt, OtpAttemptLimit},
        password_reset_transaction::{RESET_COMMITTED, RESET_EXPIRED, RESET_USER_MISSING},
        sessions::NativeState,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Extension, State},
    http::Request,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::Value;

/// 构造统一的 500 服务器内部错误响应。
fn server_error() -> ApiError {
    ApiError::server_error("服务器内部错误")
}

/// 处理密码重置请求：串联输入校验、OTP 防爆破核验、密码重新哈希与原子事务落库。
pub(crate) async fn password_reset(
    State(state): State<NativeState>,
    limiter: Option<Extension<OtpAttemptLimit>>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    // 限制请求体最大 1 MiB，防止超大载荷耗尽内存。
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = request_body(&parts.headers, &bytes)?;
    let email = required(&body, "email")?;
    let id = required(&body, "verification_id")?;
    let code = required(&body, "code")?;
    let password = required(&body, "new_password")?;
    // 在访问数据库与执行昂贵的 bcrypt 计算前先校验新密码格式/强度规则。
    crate::auth::input::require_new_password(&password)?;
    let hash = state
        .repository
        .otp_lookup(&email, "password_reset", &id)
        .await
        .map_err(|_| server_error())?
        .ok_or_else(|| ApiError::bad_request("验证码不存在或已过期"))?;
    // 仅在存在有效 OTP 记录后扣减该 verification_id 的尝试次数配额，防止暴力猜测。
    require_otp_attempt(limiter, &id).await?;
    // bcrypt 校验与哈希属 CPU 密集操作，卸载到 blocking 线程池避免阻塞异步事件循环。
    let compare_hash = hash.clone();
    let valid =
        tokio::task::spawn_blocking(move || bcrypt::verify(code, &compare_hash).unwrap_or(false))
            .await
            .map_err(|_| server_error())?;
    if !valid {
        return Err(ApiError::unauthorized("验证码错误"));
    }
    let new_hash = tokio::task::spawn_blocking(move || bcrypt::hash(password, 10))
        .await
        .map_err(|_| server_error())?
        .map_err(|_| server_error())?;
    // 通过 CAS 核对原始 OTP 哈希并在同一事务内完成消费 OTP、改密及吊销历史会话/设备。
    let updated = state
        .repository
        .reset_password_atomic(&email, &id, &hash, &new_hash)
        .await
        .map_err(|_| server_error())?;
    match updated {
        RESET_COMMITTED => {}
        RESET_EXPIRED => return Err(ApiError::bad_request("验证码不存在或已过期")),
        RESET_USER_MISSING => return Err(ApiError::not_found("用户不存在")),
        _ => return Err(server_error()),
    }
    Ok(Json(V2Response::ok_with_message(
        Value::Null,
        "password reset success",
    ))
    .into_response())
}
