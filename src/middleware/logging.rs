use std::time::Instant;

use axum::{body::Body, extract::MatchedPath, http::Request, middleware::Next, response::Response};

// The compatibility proxy must also log only matched templates, never raw paths or query data.
pub use self::observe_request as log_request_response;

pub async fn observe_request(request: Request<Body>, next: Next) -> Response {
    if request.uri().path() == crate::observability::contract().metrics_path {
        return next.run(request).await;
    }
    let start = Instant::now();
    let method = request.method().clone();
    let path = request.extensions().get::<MatchedPath>().cloned();
    let id = request
        .extensions()
        .get::<super::request_id::RequestId>()
        .cloned();
    let response = next.run(request).await;
    let elapsed = start.elapsed();
    crate::observability::metrics().http(&method, response.status(), elapsed);
    tracing::info!(
        event = "http.complete",
        request_id = id.as_ref().map(|id| id.request_id.as_str()),
        trace_id = id.as_ref().map(|id| id.trace_id.as_str()),
        span_id = id.as_ref().map(|id| id.span_id.as_str()),
        %method,
        path = path.as_ref().map_or("[unmatched]", MatchedPath::as_str),
        status = response.status().as_u16(),
        duration_ms = elapsed.as_millis() as u64,
        "HTTP request completed"
    );
    response
}
