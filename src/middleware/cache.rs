// API 响应缓存控制中间件。
// 挂载于兼容代理路由栈中，为所有非 `OPTIONS` 的 `/api/v2` 及子路径响应强制设置
// `Cache-Control: private, no-store`，防止浏览器或共享代理缓存携带用户态数据的接口返回。

use axum::{
    body::Body,
    http::{header, HeaderValue, Method, Request},
    middleware::Next,
    response::Response,
};

/// 对 `/api/v2` 接口的非预检响应注入 `Cache-Control: private, no-store` 响应头。
/// 放行 `OPTIONS` 预检与非 `/api/v2` 静态/存储路径，以免破坏 CORS 预检或媒体资源的缓存策略。
pub async fn api_no_store(request: Request<Body>, next: Next) -> Response {
    let path = request.uri().path();
    // 精确匹配 `/api/v2` 或 `/api/v2/` 前缀，避免误伤如 `/api/v20` 等无关前缀。
    let api = request.method() != Method::OPTIONS && (path == "/api/v2" || path.starts_with("/api/v2/"));
    let mut response = next.run(request).await;
    if api {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
    }
    response
}
