use axum::{
    body::Body,
    http::{header::HeaderName, HeaderMap, HeaderValue, Request},
    middleware::Next,
    response::Response,
};
use std::{future::Future, sync::OnceLock};
use uuid::Uuid;

const REQUEST_ID_HEADER: HeaderName = HeaderName::from_static("x-request-id");
const TRACEPARENT: HeaderName = HeaderName::from_static("traceparent");

#[derive(Clone)]
pub(crate) struct RequestId {
    pub request_id: String,
    pub trace_id: String,
    pub span_id: String,
}

fn single_header(headers: &HeaderMap, name: HeaderName) -> Option<&str> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn parse_parent(raw: &str) -> Option<(&str, &str)> {
    if raw.len() != 55 {
        return None;
    }
    let mut parts = raw.split('-');
    let (version, trace, span, flags) =
        (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    let hex = |s: &str, len: usize| {
        s.len() == len
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    };
    if version != "00"
        || !hex(trace, 32)
        || !hex(span, 16)
        || !hex(flags, 2)
        || trace == "00000000000000000000000000000000"
        || span == "0000000000000000"
    {
        return None;
    }
    Some((trace, flags))
}

fn trace_context(parent: Option<&str>) -> (String, String, HeaderValue) {
    let (trace_id, flags) = match parent.and_then(parse_parent) {
        Some((trace, flags)) => (trace.to_owned(), flags),
        None => (Uuid::new_v4().simple().to_string(), "00"),
    };
    let span_id = hex::encode(&Uuid::new_v4().as_bytes()[..8]);
    let value = format!("00-{trace_id}-{span_id}-{flags}");
    (
        trace_id,
        span_id,
        HeaderValue::from_str(&value).expect("validated trace context"),
    )
}

tokio::task_local! { static CURRENT: Option<RequestId>; }

pub(crate) fn current() -> Option<RequestId> {
    CURRENT.try_with(Clone::clone).ok().flatten()
}

pub(crate) async fn scope<T>(id: Option<RequestId>, future: impl Future<Output = T>) -> T {
    CURRENT.scope(id, future).await
}

pub async fn request_id(mut request: Request<Body>, next: Next) -> Response {
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| {
        regex::Regex::new(&crate::observability::contract().request_id_pattern)
            .expect("synchronized request ID pattern")
    });
    let request_id = match single_header(request.headers(), REQUEST_ID_HEADER) {
        Some(value) if pattern.is_match(value) => value.to_owned(),
        _ => Uuid::new_v4().to_string(),
    };
    let header = HeaderValue::from_str(&request_id).expect("validated request ID");
    let (trace_id, span_id, traceparent) =
        trace_context(single_header(request.headers(), TRACEPARENT));
    let id = RequestId {
        request_id,
        trace_id,
        span_id,
    };
    request
        .headers_mut()
        .insert(TRACEPARENT, traceparent.clone());
    request
        .headers_mut()
        .insert(REQUEST_ID_HEADER, header.clone());
    request.extensions_mut().insert(id.clone());
    let mut response = scope(Some(id), next.run(request)).await;
    response.headers_mut().insert(REQUEST_ID_HEADER, header);
    response.headers_mut().insert(TRACEPARENT, traceparent);
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{middleware, routing::get, Router};
    use tower::ServiceExt;

    const TRACE: &str = "0123456789abcdef0123456789abcdef";
    const PARENT: &str = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";

    #[tokio::test]
    async fn child_context_reaches_request_headers_extensions_scope_and_response() {
        let app = Router::new()
            .route(
                "/",
                get(|request: Request<Body>| async move {
                    let ids = request.extensions().get::<RequestId>().unwrap();
                    assert_eq!(current().unwrap().trace_id, ids.trace_id);
                    assert_eq!(
                        request.headers()["x-request-id"].to_str().unwrap(),
                        ids.request_id
                    );
                    let parent = request.headers()["traceparent"].to_str().unwrap();
                    assert_eq!(parse_parent(parent).unwrap().0, ids.trace_id);
                    parent.to_owned()
                }),
            )
            .layer(middleware::from_fn(request_id));
        for count in 0..=2 {
            let mut builder = Request::get("/").header("x-request-id", "client:42");
            for _ in 0..count {
                builder = builder.header("traceparent", PARENT);
            }
            let response = app
                .clone()
                .oneshot(builder.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.headers()["x-request-id"], "client:42");
            let child = response.headers()["traceparent"]
                .to_str()
                .unwrap()
                .to_owned();
            let (trace, flags) = parse_parent(&child).unwrap();
            assert_ne!(child, PARENT);
            if count == 1 {
                assert_eq!((trace, flags), (TRACE, "01"));
            } else {
                assert_ne!(trace, TRACE);
                assert_eq!(flags, "00");
            }
            let body = axum::body::to_bytes(response.into_body(), 64)
                .await
                .unwrap();
            assert_eq!(body.as_ref(), child.as_bytes());
            assert!(current().is_none());
        }
    }

    #[test]
    fn malformed_or_injected_context_generates_a_fresh_trace() {
        for raw in [
            PARENT.replacen("00-", "01-", 1),
            PARENT.replacen("00-", "ff-", 1),
            PARENT.replace(TRACE, &"0".repeat(32)),
            PARENT.replace("-0123456789abcdef-", "-0000000000000000-"),
            PARENT.replace("-01", "-xz"),
            PARENT.to_ascii_uppercase(),
            PARENT[..54].to_owned(),
            format!("{PARENT}-extra"),
            format!("{PARENT}\r\nx-injected: bad"),
            format!("{}\n", &PARENT[..54]),
            format!("{}é", &PARENT[..53]),
        ] {
            assert!(parse_parent(&raw).is_none());
            let (trace, _, value) = trace_context(Some(&raw));
            assert_ne!(trace, TRACE);
            assert_eq!(
                parse_parent(value.to_str().unwrap()),
                Some((trace.as_str(), "00"))
            );
        }
        let mut headers = HeaderMap::new();
        headers.insert(TRACEPARENT, HeaderValue::from_bytes(b"\xff").unwrap());
        assert!(single_header(&headers, TRACEPARENT).is_none());
    }
}
