// HTTP 请求观测指标与脱敏访问日志中间件。
// 提供两种日志模式：`observe_request` 面向原生路由（上报 Prometheus HTTP 指标并使用路由模板降低日志基数与泄露风险）；
// `log_request_response` 面向兼容代理路由（记录进出日志并对敏感路径段与查询参数执行脱敏）。
// 依赖外层 `request_id` 中间件提前写入 `RequestId` 扩展，确保完成日志可按请求 ID 关联链路。

use std::time::Instant;

use axum::{body::Body, extract::MatchedPath, http::Request, middleware::Next, response::Response};

use crate::httpx::request::redact_query_pairs;

/// 原生路由观测中间件：采集请求耗时与状态码指标，并输出带 `request_id` 和路由模板的结构化完成日志。
/// 自动跳过指标抓取端点自身，避免监控轮询污染业务 HTTP 统计与日志噪声。
pub async fn observe_request(request: Request<Body>, next: Next) -> Response {
    // 监控抓取路径直接透传，不计入业务 HTTP 指标也不刷屏日志。
    if request.uri().path() == crate::observability::contract().metrics_path {
        return next.run(request).await;
    }
    let start = Instant::now();
    let method = request.method().clone();
    // 使用 Axum 匹配到的低基数路由模板（如 `/api/v2/posts/{id}`），天然避免路径中的敏感 ID/凭证泄露。
    let path = request.extensions().get::<MatchedPath>().cloned();
    let id = request
        .extensions()
        .get::<super::request_id::RequestId>()
        .cloned();
    let response = next.run(request).await;
    let elapsed = start.elapsed();
    // 上报全局 HTTP 请求计数、状态分布与耗时直方图指标。
    crate::observability::metrics().http(&method, response.status(), elapsed);
    tracing::info!(
        event = "http.complete",
        request_id = id.as_ref().map(|id| id.0.as_str()),
        %method,
        path = path.as_ref().map_or("[unmatched]", MatchedPath::as_str),
        status = response.status().as_u16(),
        duration_ms = elapsed.as_millis() as u64,
        "HTTP request completed"
    );
    response
}

/// 兼容代理模式访问日志中间件：在请求进入和响应返回时各打印一条日志，
/// 并屏蔽群组邀请码、Passkey 凭证 ID 以及敏感查询参数，防止凭据落盘。
pub async fn log_request_response(request: Request<Body>, next: Next) -> Response {
    let start = Instant::now();
    let method = request.method().clone();
    let uri = request.uri().clone();
    let sanitized_query = uri
        .query()
        .map(|query| sanitize_query(uri.path(), query))
        .unwrap_or_default();
    // 对包含一次性邀请码或 Passkey 凭证标识的路径段统一替换为占位符，避免明文凭据进入日志。
    let path = if uri.path().starts_with("/api/v2/groups/invite-codes/") {
        "/api/v2/groups/invite-codes/[invite]"
    } else if uri.path().starts_with("/api/v2/users/me/passkeys/") {
        "/api/v2/users/me/passkeys/[credential]"
    } else {
        uri.path()
    };

    tracing::info!(
        %method,
        %path,
        query = %sanitized_query,
        "http request"
    );

    let response = next.run(request).await;
    tracing::info!(
        %method,
        %path,
        status = response.status().as_u16(),
        duration_ms = start.elapsed().as_millis(),
        "http response"
    );
    response
}

/// 根据请求路径与原始查询串生成脱敏后的日志字符串。
/// 高敏感端点（链接预览 URL、GitHub OAuth 回调、Passkey 接口）整段折叠为 `[redacted]`；
/// 其余路由按键值对逐项检测并遮蔽敏感键的值。
fn sanitize_query(path: &str, query: &str) -> String {
    // 这些端点的查询参数整体包含外部隐私链接、OAuth 授权码/状态或 WebAuthn 凭据，直接整段遮蔽。
    if path.trim_end_matches('/') == "/api/v2/links/preview"
        || path.trim_end_matches('/') == "/api/v2/auth/oauth/github/callback"
        || path.starts_with("/api/v2/auth/passkeys/")
        || path.starts_with("/api/v2/users/me/passkeys")
    {
        return "[redacted]".into();
    }
    let pairs = query.split('&').filter_map(|pair| {
        let mut parts = pair.splitn(2, '=');
        let key = parts.next()?;
        let value = parts.next().unwrap_or_default();
        Some((key, value))
    });

    redact_query_pairs(pairs)
        .into_iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("&")
}

#[cfg(test)]
mod tests {
    use super::sanitize_query;

    #[test]
    fn sanitize_query_keeps_public_values_and_redacts_sensitive_values() {
        assert_eq!(
            sanitize_query("/api/v2/posts", "page=2&password=secret&access_token=token"),
            "page=2&password=[redacted]&access_token=[redacted]"
        );
    }

    #[test]
    fn link_preview_query_is_redacted_as_a_whole() {
        assert_eq!(
            sanitize_query("/api/v2/links/preview", "url=fixture&unknown=fixture"),
            "[redacted]"
        );
    }

    #[test]
    fn github_oauth_callback_query_is_redacted_as_a_whole() {
        assert_eq!(
            sanitize_query(
                "/api/v2/auth/oauth/github/callback",
                "state=fixture&code=fixture&error_description=fixture",
            ),
            "[redacted]"
        );
    }
}
