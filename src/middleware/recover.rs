// 异常恢复与服务器内部错误兜底响应构造模块。
// 在捕获未预期失败或无法细化错误类型的边界处调用，向客户端输出脱敏后的标准 API v2 500 信封，
// 避免内部堆栈或实现细节直接暴露给外部调用方。

use axum::{http::StatusCode, response::IntoResponse, Json};

use crate::httpx::response::V2Response;

/// 构造统一的 HTTP 500（业务码 50001）脱敏错误响应。
pub fn server_error_response() -> axum::response::Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(V2Response {
            code: 50001,
            message: "服务器内部错误".to_string(),
            data: None::<()>,
            meta: None,
        }),
    )
        .into_response()
}
