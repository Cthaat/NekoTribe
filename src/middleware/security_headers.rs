// 浏览器安全响应头加固中间件。
// 为原生路由与兼容代理路由的所有 HTTP 响应统一注入防 MIME 嗅探、防点击劫持、引用来源限制及硬件权限禁用头，
// 并在生产 HTTPS 环境（由 `config.auth.cookie_secure` 指示）下额外附加 HSTS 头。

use axum::{
    body::Body,
    extract::State,
    http::{header::HeaderName, HeaderValue, Request},
    middleware::Next,
    response::Response,
};

use crate::config::env::AppConfig;

/// 在下游处理器生成响应后统一注入安全响应头。
/// `referrer-policy` 采用缺省填充以允许个别接口自行收紧策略；其余安全头一律强制覆写。
pub async fn security_headers(
    State(config): State<AppConfig>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();

    // 禁止浏览器绕过 Content-Type 进行 MIME 类型嗅探，防范脚本伪装执行。
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    // 禁止被任何站点的 iframe/frame 嵌套，防御点击劫持。
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    // 仅在下游未显式设置 Referrer-Policy 时填充默认 `same-origin`，保留细粒度路由自定义空间。
    headers
        .entry(HeaderName::from_static("referrer-policy"))
        .or_insert(HeaderValue::from_static("same-origin"));
    // 默认收紧摄像头、麦克风与地理位置等敏感浏览器能力权限。
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );

    // 仅在启用安全 Cookie（代表生产 HTTPS 部署）时下发 1 年期 HSTS，避免污染本地明文 HTTP 开发环境。
    if config.auth.cookie_secure {
        headers.insert(
            HeaderName::from_static("strict-transport-security"),
            HeaderValue::from_static("max-age=31536000; includeSubDomains"),
        );
    }

    response
}
