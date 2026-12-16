// API v2 统一错误类型与 HTTP 响应适配层。
// 将 HTTP 状态码、五位业务错误码（如 40001/40101/40404/50001）与面向前端的消息绑定为 `ApiError`，
// 并通过 `IntoResponse` 输出结构一致的 `V2NullResponse` JSON 信封（`data: null, meta: null`）。

use axum::{http::StatusCode, response::IntoResponse, Json};

use crate::httpx::response::{V2NullResponse, V2Response};

/// 业务与框架层通用的 API v2 错误结构体，可直接作为 Axum handler 的 `Err` 返回值。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct ApiError {
    /// 对应的 HTTP 响应状态码。
    status: StatusCode,
    /// API v2 业务错误码（通常为 HTTP 状态码前缀 + 两位细分序号，如 40001）。
    code: i32,
    /// 返回给客户端展示或诊断的错误描述文本。
    message: String,
}

impl ApiError {
    /// 使用自定义 HTTP 状态码、业务错误码与消息构造 `ApiError`。
    pub fn new(status: StatusCode, code: i32, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    /// 构造 400 请求参数/格式错误（业务码 40001）。
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, 40001, message)
    }

    /// 构造 401 未认证或会话失效错误（业务码 40101）。
    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, 40101, message)
    }

    /// 构造 403 权限不足或策略拒绝错误（业务码 40301）。
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, 40301, message)
    }

    /// 构造 404 业务资源不存在错误（业务码 40401）。
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, 40401, message)
    }

    /// 构造 409 资源状态冲突或唯一性约束冲突错误（业务码 40901）。
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, 40901, message)
    }

    /// 构造 422 语义校验失败错误（业务码 42201）。
    pub fn unprocessable(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, 42201, message)
    }

    /// 构造 500 服务器内部错误（业务码 50001）。
    pub fn server_error(message: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, 50001, message)
    }

    /// 构造 404 API 路由未命中错误（业务码 40404，与业务资源缺失 40401 区分）。
    pub fn route_not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, 40404, "API route not found")
    }

    /// 获取该错误对应的 HTTP 状态码。
    pub fn status(&self) -> StatusCode {
        self.status
    }

    /// 生成标准的 API v2 空数据错误响应体，供 Axum 响应或外层错误包装（如限流响应）复用。
    pub fn body(&self) -> V2NullResponse {
        V2Response {
            code: self.code,
            message: self.message.clone(),
            data: None,
            meta: None,
        }
    }
}

// 将 `ApiError` 直接转换为 `(StatusCode, Json<V2NullResponse>)`，保持所有接口错误输出格式统一。
impl IntoResponse for ApiError {
    fn into_response(self) -> axum::response::Response {
        (self.status, Json(self.body())).into_response()
    }
}
