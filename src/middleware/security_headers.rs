use axum::{
    body::Body,
    extract::State,
    http::{header::HeaderName, HeaderValue, Request},
    middleware::Next,
    response::Response,
};

use crate::config::env::AppConfig;

pub async fn security_headers(
    State(config): State<AppConfig>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let path = request.uri().path();
    let api = path == "/api/v2" || path.starts_with("/api/v2/");
    let callback = path == "/api/v2/auth/oauth/github/callback";
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    if api {
        // Also cover responses short-circuited by CORS before the route layers.
        headers
            .entry(axum::http::header::CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("private, no-store"));
    }

    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    // A rejected OAuth callback may never reach the handler setting no-referrer.
    let policy = if callback
        || headers
            .get("referrer-policy")
            .is_some_and(|v| v == "no-referrer")
    {
        "no-referrer"
    } else {
        "same-origin"
    };
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static(policy),
    );
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );

    if config.auth.cookie_secure {
        headers.insert(
            HeaderName::from_static("strict-transport-security"),
            HeaderValue::from_static("max-age=31536000; includeSubDomains"),
        );
    }

    response
}
