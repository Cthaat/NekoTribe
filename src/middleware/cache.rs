use axum::{
    body::Body,
    http::{header, HeaderValue, Method, Request},
    middleware::Next,
    response::Response,
};

pub async fn api_no_store(request: Request<Body>, next: Next) -> Response {
    let path = request.uri().path();
    let api =
        request.method() != Method::OPTIONS && (path == "/api/v2" || path.starts_with("/api/v2/"));
    let may_cache = matches!(*request.method(), Method::GET | Method::HEAD)
        && !request.headers().contains_key(header::AUTHORIZATION)
        && !request.headers().contains_key(header::COOKIE)
        && !path.starts_with("/api/v2/auth/")
        && !path.starts_with("/api/v2/account/")
        && !path.starts_with("/api/v2/chat/")
        && path != "/api/v2/users/me"
        && !path.starts_with("/api/v2/users/me/");
    let mut response = next.run(request).await;
    let public = may_cache
        && !response.headers().contains_key(header::SET_COOKIE)
        && response
            .headers()
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|value| {
                value
                    .split(',')
                    .any(|part| part.trim().eq_ignore_ascii_case("public"))
            });
    if api && !public {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{middleware, routing::get, Router};
    use tower::ServiceExt;

    #[tokio::test]
    async fn only_public_anonymous_responses_keep_explicit_public_caching() {
        let handler = || async { ([(header::CACHE_CONTROL, "public, max-age=60")], "ok") };
        let app = Router::new()
            .route("/api/v2/public/og-meta", get(handler))
            .route("/api/v2/users/me", get(handler))
            .route("/api/v2/auth/sessions", get(handler))
            .route("/api/v2/posts", get(|| async { "uncached" }))
            .layer(middleware::from_fn(api_no_store));
        for (path, credential, expected) in [
            ("public/og-meta", None, "public, max-age=60"),
            ("public/og-meta", Some("authorization"), "private, no-store"),
            ("public/og-meta", Some("cookie"), "private, no-store"),
            ("auth/sessions", None, "private, no-store"),
            ("users/me", None, "private, no-store"),
            ("posts", None, "private, no-store"),
        ] {
            let mut request = Request::get(format!("/api/v2/{path}"));
            if let Some(name) = credential {
                request = request.header(name, "fixture");
            }
            let response = app
                .clone()
                .oneshot(request.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.headers()[header::CACHE_CONTROL], expected);
        }
    }
}
