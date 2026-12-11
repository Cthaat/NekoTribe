use std::collections::HashMap;

use axum::{
    extract::Query,
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware as axum_middleware,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::auth::sessions::{cors_middleware, CorsPolicy};
use crate::httpx::{errors::ApiError, response::V2Response};

pub const CONTRACT_EPOCH: &str = "b32v1";
pub const PUBLIC_CACHE_CONTROL: &str = "public, max-age=60, stale-while-revalidate=300";
pub const PRIVATE_CACHE_CONTROL: &str = "private, no-store";
pub const VARY_VALUE: &str = "Authorization, Cookie, Accept-Encoding";

// Fields strictly ordered alphabetically:
// description, id, image, siteName, title, type, updatedAt, url.
#[derive(Debug, Clone, Serialize)]
pub struct OgMetaPayload {
    pub description: String,
    pub id: String,
    pub image: Option<String>,
    #[serde(rename = "siteName")]
    pub site_name: String,
    pub title: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    pub url: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct OgQuery {
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub id: Option<String>,
}

pub fn enabled() -> bool {
    std::env::var("RUST_B32_ENABLE").as_deref() == Ok("1")
}

pub fn canonical_og_json(payload: &OgMetaPayload) -> String {
    serde_json::to_string(payload).unwrap_or_default()
}

pub fn compute_backend_etag(payload: &OgMetaPayload, backend: &str) -> String {
    let canonical = canonical_og_json(payload);
    let digest = Sha256::digest(canonical.as_bytes());
    let hex_full = hex::encode(digest);
    format!("\"{backend}-{CONTRACT_EPOCH}-{}\"", &hex_full[..16])
}

pub fn matches_strong_if_none_match(header_value: Option<&str>, expected_etag: &str) -> bool {
    let Some(raw) = header_value else {
        return false;
    };
    raw.split(',')
        .map(str::trim)
        .any(|tag| !tag.is_empty() && !tag.starts_with("W/") && tag == expected_etag)
}

fn default_records() -> HashMap<(&'static str, &'static str), (&'static str, OgMetaPayload)> {
    HashMap::from([
        (
            ("post", "101"),
            (
                "public",
                OgMetaPayload {
                    description: "Public post description for OG meta preview.".into(),
                    id: "101".into(),
                    image: Some("https://cdn.nekotribe.example/media/post-101.png".into()),
                    site_name: "NekoTribe".into(),
                    title: "Hello NekoTribe Public Post".into(),
                    kind: "post".into(),
                    updated_at: "2026-12-01T00:00:00Z".into(),
                    url: "https://nekotribe.example/posts/101".into(),
                },
            ),
        ),
        (
            ("tag", "rust"),
            (
                "public",
                OgMetaPayload {
                    description: "Topic #rust discussions and community showcases.".into(),
                    id: "rust".into(),
                    image: None,
                    site_name: "NekoTribe".into(),
                    title: "#rust".into(),
                    kind: "tag".into(),
                    updated_at: "2026-12-01T00:00:00Z".into(),
                    url: "https://nekotribe.example/tags/rust".into(),
                },
            ),
        ),
        (
            ("post", "private-999"),
            (
                "private",
                OgMetaPayload {
                    description: "Must never leak".into(),
                    id: "private-999".into(),
                    image: Some("https://cdn.nekotribe.example/private/secret.png".into()),
                    site_name: "NekoTribe".into(),
                    title: "Secret Draft".into(),
                    kind: "post".into(),
                    updated_at: "2026-12-01T00:00:00Z".into(),
                    url: "https://nekotribe.example/posts/private-999".into(),
                },
            ),
        ),
    ])
}

pub fn evaluate_og_request(query: &OgQuery, headers: &HeaderMap) -> Response {
    let kind = query.kind.as_deref().unwrap_or("");
    let id = query.id.as_deref().unwrap_or("").trim();
    if !matches!(kind, "post" | "user" | "group" | "tag")
        || id.is_empty()
        || id.len() > 128
        || id.bytes().any(|b| b <= 0x20 || b == 0x7f)
    {
        return ApiError::unprocessable("无效 OG 查询参数").into_response();
    }

    let records = default_records();
    let Some((vis, payload)) = records.get(&(kind, id)) else {
        return ApiError::not_found("公开元数据不存在").into_response();
    };
    if *vis != "public" {
        return ApiError::not_found("公开元数据不存在").into_response();
    }

    let etag = compute_backend_etag(payload, "rust");
    let has_hdr = |name: header::HeaderName| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| !s.trim().is_empty())
    };
    let authenticated = has_hdr(header::AUTHORIZATION) || has_hdr(header::COOKIE);
    let cache_control = if authenticated {
        PRIVATE_CACHE_CONTROL
    } else {
        PUBLIC_CACHE_CONTROL
    };
    let inm = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());

    let mut resp = if !authenticated && matches_strong_if_none_match(inm, &etag) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        (StatusCode::OK, Json(V2Response::ok(payload.clone()))).into_response()
    };

    let h = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&etag) {
        h.insert(header::ETAG, v);
    }
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control),
    );
    h.insert(header::VARY, HeaderValue::from_static(VARY_VALUE));
    resp
}

pub(crate) fn router(cors: CorsPolicy) -> Router {
    Router::new()
        .route("/api/v2/public/og-meta", get(route_handler))
        .layer(axum_middleware::from_fn_with_state(cors, cors_middleware))
}

async fn route_handler(Query(query): Query<OgQuery>, headers: HeaderMap) -> Response {
    evaluate_og_request(&query, &headers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn etag_vectors_and_isolation_match_contract() {
        let mut h = HeaderMap::new();
        let resp = evaluate_og_request(
            &OgQuery {
                kind: Some("post".into()),
                id: Some("101".into()),
            },
            &h,
        );
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get(header::ETAG).unwrap(),
            "\"rust-b32v1-179ec5084f6626f4\""
        );
        assert_eq!(
            resp.headers().get(header::CACHE_CONTROL).unwrap(),
            PUBLIC_CACHE_CONTROL
        );
        assert_eq!(resp.headers().get(header::VARY).unwrap(), VARY_VALUE);

        let tag_resp = evaluate_og_request(
            &OgQuery {
                kind: Some("tag".into()),
                id: Some("rust".into()),
            },
            &h,
        );
        assert_eq!(
            tag_resp.headers().get(header::ETAG).unwrap(),
            "\"rust-b32v1-f0fc9d65b4c527ec\""
        );

        h.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_static("\"rust-b32v1-179ec5084f6626f4\""),
        );
        assert_eq!(
            evaluate_og_request(
                &OgQuery {
                    kind: Some("post".into()),
                    id: Some("101".into())
                },
                &h
            )
            .status(),
            StatusCode::NOT_MODIFIED
        );

        for mismatch in [
            "\"nuxt-b32v1-179ec5084f6626f4\"",
            "\"go-b32v1-179ec5084f6626f4\"",
            "W/\"rust-b32v1-179ec5084f6626f4\"",
        ] {
            let mut mh = HeaderMap::new();
            mh.insert(header::IF_NONE_MATCH, HeaderValue::from_static(mismatch));
            assert_eq!(
                evaluate_og_request(
                    &OgQuery {
                        kind: Some("post".into()),
                        id: Some("101".into())
                    },
                    &mh
                )
                .status(),
                StatusCode::OK
            );
        }

        h.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer tok"),
        );
        let auth_resp = evaluate_og_request(
            &OgQuery {
                kind: Some("post".into()),
                id: Some("101".into()),
            },
            &h,
        );
        assert_eq!(auth_resp.status(), StatusCode::OK);
        assert_eq!(
            auth_resp.headers().get(header::CACHE_CONTROL).unwrap(),
            PRIVATE_CACHE_CONTROL
        );

        let priv_resp = evaluate_og_request(
            &OgQuery {
                kind: Some("post".into()),
                id: Some("private-999".into()),
            },
            &HeaderMap::new(),
        );
        assert_eq!(priv_resp.status(), StatusCode::NOT_FOUND);
    }
}
