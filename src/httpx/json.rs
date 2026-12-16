// JSON 成功响应构造助手。
// 将任意可序列化业务载荷封装为标准 `V2Response::ok` 信封并返回 Axum `Json` 响应，
// 供接口处理器以最小样板输出 HTTP 200 + `{"code": 200, "message": "success", "data": ...}`。

use axum::{response::IntoResponse, Json};
use serde::Serialize;

use crate::httpx::response::V2Response;

/// 将业务数据 `data` 包装进默认成功信封 `V2Response::ok` 并转为 Axum JSON 响应。
pub fn ok<T>(data: T) -> impl IntoResponse
where
    T: Serialize,
{
    Json(V2Response::ok(data))
}
