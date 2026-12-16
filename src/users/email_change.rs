// 用户邮箱变更（Email Change）HTTP 处理模块。
// 承接已登录用户提交新邮箱与邮件验证码的换绑请求：完成会话校验、邮箱格式与占用预检、
// OTP 尝试频次限制与 bcrypt 验证码比对，最终委派 `email_change_transaction` 原子核销并落库。

use crate::{
    auth::{
        login::request_body,
        otp::required,
        otp_attempt_limit::{require_otp_attempt, OtpAttemptLimit},
        sessions::{access_token, NativeState},
        TokenKind,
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

/// 邮箱换绑成功后返回的新邮箱与 UTC 验证时间戳。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct EmailChangeData {
    pub email: String,
    pub email_verified_at: String,
}
/// 邮箱换绑原子事务的结果枚举，供 HTTP 层映射为明确状态码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EmailChange {
    /// 验证码核销与邮箱更新均已提交。
    Committed(EmailChangeData),
    /// 验证码在提交窗口内已过期或被并发消耗。
    Expired,
    /// 目标用户记录不存在。
    UserMissing,
    /// 并发更新触发邮箱唯一约束冲突。
    Conflict,
}

/// 邮箱换绑接口处理器（`POST /api/v2/users/me/email`）。
/// 按顺序执行：访问令牌校验与会话续活 -> 必填参数与邮箱格式校验 -> 邮箱占用快速预检 ->
/// 查询 `change_email` OTP 哈希并扣减尝试配额 -> 阻塞线程池校验 bcrypt -> 原子事务核销并更新邮箱。
pub(crate) async fn change_email(
    State(state): State<NativeState>,
    limiter: Option<Extension<OtpAttemptLimit>>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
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
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = request_body(&parts.headers, &bytes)?;
    let email = required(&body, "new_email")?;
    let id = required(&body, "verification_id")?;
    let code = required(&body, "code")?;
    crate::auth::input::require_new_email(&email)?;
    // 事前快速检测邮箱是否被他人占用；并发抢占情况仍由下方原子事务的唯一约束兜底
    if state
        .repository
        .email_in_use(claims.user_id, &email)
        .await
        .map_err(|_| server_error())?
    {
        return Err(ApiError::conflict("邮箱已被使用"));
    }
    // 查找对应邮箱的未过期 `change_email` OTP 哈希，再扣减该验证批次的尝试次数防止暴力枚举
    let hash = state
        .repository
        .otp_lookup(&email, "change_email", &id)
        .await
        .map_err(|_| server_error())?
        .ok_or_else(|| ApiError::bad_request("验证码不存在或已过期"))?;
    require_otp_attempt(limiter, &id).await?;
    // bcrypt 校验属 CPU 密集操作，卸载至 Tokio 阻塞线程池避免拖慢异步事件循环
    let compare_hash = hash.clone();
    let valid =
        tokio::task::spawn_blocking(move || bcrypt::verify(code, &compare_hash).unwrap_or(false))
            .await
            .map_err(|_| server_error())?;
    if !valid {
        return Err(ApiError::unauthorized("验证码错误"));
    }
    // 原子核销验证码并更新邮箱，成功后通知当前用户资料/未读事件刷新
    match state
        .repository
        .change_email_atomic(claims.user_id, &email, &id, &hash)
        .await
        .map_err(|_| server_error())?
    {
        EmailChange::Committed(data) => {
            crate::unread_events::owner_changed(claims.user_id);
            Ok(Json(V2Response::ok(data)).into_response())
        }
        EmailChange::Expired => Err(ApiError::bad_request("验证码不存在或已过期")),
        EmailChange::UserMissing => Err(ApiError::not_found("用户不存在")),
        EmailChange::Conflict => Err(ApiError::conflict("邮箱已被使用")),
    }
}
/// 构造统一的 500 内部服务错误。
fn server_error() -> ApiError {
    ApiError::server_error("服务器内部错误")
}
