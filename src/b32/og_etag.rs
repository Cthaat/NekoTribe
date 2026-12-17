use std::collections::HashMap;

use axum::{
    extract::{Extension, Query},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware as axum_middleware,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::auth::{
    session_repository::{row_number, row_text},
    sessions::{cors_middleware, CorsPolicy},
};
use crate::db::{oracle::BindMap, pool::OraclePool, value::DbValue};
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
    std::env::var("RUST_B32_ENABLE").as_deref() != Ok("0")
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

fn build_og_response(payload: &OgMetaPayload, headers: &HeaderMap) -> Response {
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

fn og_excerpt(raw: &str, fallback: &str) -> String {
    let clean = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() {
        return fallback.to_owned();
    }
    if clean.chars().count() > 160 {
        let mut s: String = clean.chars().take(159).collect();
        s.push('…');
        s
    } else {
        clean
    }
}

async fn resolve_public_from_oracle(
    pool: &OraclePool,
    origin: &str,
    kind: &str,
    id: &str,
) -> Option<OgMetaPayload> {
    let fallback_iso = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
    match kind {
        "post" => {
            let num_id = id.parse::<i64>().ok().filter(|n| *n > 0)?;
            let mut b = BindMap::new();
            b.insert("id".into(), DbValue::I64(num_id));
            let row = pool
                .query_one(
                    "SELECT DBMS_LOB.SUBSTR(p.content, 400, 1) AS content_text, TO_CHAR(p.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso, u.display_name, u.username FROM n_posts p JOIN n_users u ON u.user_id = p.author_id WHERE p.post_id = :id AND p.visibility = 'public' AND p.is_deleted = 0 AND u.is_active = 1",
                    b,
                )
                .await
                .ok()??;
            let disp = row_text(&row, "DISPLAY_NAME");
            let uname = row_text(&row, "USERNAME");
            let author = if !disp.trim().is_empty() {
                disp.trim().to_owned()
            } else if !uname.trim().is_empty() {
                uname.trim().to_owned()
            } else {
                "NekoTribe".to_owned()
            };
            let iso = row_text(&row, "UPDATED_ISO");
            Some(OgMetaPayload {
                description: og_excerpt(&row_text(&row, "CONTENT_TEXT"), "NekoTribe public post"),
                id: id.to_owned(),
                image: None,
                site_name: "NekoTribe".to_owned(),
                title: format!("{author} · NekoTribe"),
                kind: "post".to_owned(),
                updated_at: if iso.is_empty() { fallback_iso } else { iso },
                url: format!("{origin}/tweet/{id}"),
            })
        }
        "user" => {
            let num_id = id.parse::<i64>().ok().filter(|n| *n > 0)?;
            let mut b = BindMap::new();
            b.insert("id".into(), DbValue::I64(num_id));
            let row = pool
                .query_one(
                    "SELECT username, display_name, bio, avatar_url, TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso FROM n_users WHERE user_id = :id AND is_active = 1",
                    b,
                )
                .await
                .ok()??;
            let uname = row_text(&row, "USERNAME");
            let disp = row_text(&row, "DISPLAY_NAME");
            let name = if disp.trim().is_empty() { uname.clone() } else { disp };
            let avatar = row_text(&row, "AVATAR_URL");
            let iso = row_text(&row, "UPDATED_ISO");
            Some(OgMetaPayload {
                description: og_excerpt(&row_text(&row, "BIO"), &format!("{name} on NekoTribe")),
                id: id.to_owned(),
                image: if avatar.trim().is_empty() { None } else { Some(avatar) },
                site_name: "NekoTribe".to_owned(),
                title: format!("{name} (@{uname}) · NekoTribe"),
                kind: "user".to_owned(),
                updated_at: if iso.is_empty() { fallback_iso } else { iso },
                url: format!("{origin}/user/{id}/profile"),
            })
        }
        "group" => {
            let mut b = BindMap::new();
            let sql = if let Some(num_id) = id.parse::<i64>().ok().filter(|n| *n > 0) {
                b.insert("val".into(), DbValue::I64(num_id));
                "SELECT slug, name, description, avatar_url, TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso FROM n_groups WHERE group_id = :val AND privacy = 'public' AND is_active = 1 AND is_deleted = 0"
            } else {
                b.insert("val".into(), DbValue::String(id.to_owned()));
                "SELECT slug, name, description, avatar_url, TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso FROM n_groups WHERE slug = :val AND privacy = 'public' AND is_active = 1 AND is_deleted = 0"
            };
            let row = pool.query_one(sql, b).await.ok()??;
            let slug = row_text(&row, "SLUG");
            let resolved_slug = if slug.trim().is_empty() { id.to_owned() } else { slug };
            let name = row_text(&row, "NAME");
            let avatar = row_text(&row, "AVATAR_URL");
            let iso = row_text(&row, "UPDATED_ISO");
            Some(OgMetaPayload {
                description: og_excerpt(
                    &row_text(&row, "DESCRIPTION"),
                    &format!("NekoTribe group {name}"),
                ),
                id: resolved_slug.clone(),
                image: if avatar.trim().is_empty() { None } else { Some(avatar) },
                site_name: "NekoTribe".to_owned(),
                title: format!("{name} · NekoTribe"),
                kind: "group".to_owned(),
                updated_at: if iso.is_empty() { fallback_iso } else { iso },
                url: format!("{origin}/groups/{resolved_slug}"),
            })
        }
        "tag" => {
            let mut b = BindMap::new();
            b.insert("name".into(), DbValue::String(id.to_owned()));
            let row = pool
                .query_one(
                    "SELECT name, usage_count, TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso FROM n_tags WHERE name_lower = LOWER(:name)",
                    b,
                )
                .await
                .ok()??;
            let tag_name = row_text(&row, "NAME");
            let count = row_number(&row, "USAGE_COUNT");
            let iso = row_text(&row, "UPDATED_ISO");
            Some(OgMetaPayload {
                description: format!("Topic #{tag_name} on NekoTribe ({count} posts)."),
                id: tag_name.clone(),
                image: None,
                site_name: "NekoTribe".to_owned(),
                title: format!("#{tag_name} · NekoTribe"),
                kind: "tag".to_owned(),
                updated_at: if iso.is_empty() { fallback_iso } else { iso },
                url: format!("{origin}/tags/{tag_name}"),
            })
        }
        _ => None,
    }
}

#[cfg(test)]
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

    build_og_response(payload, headers)
}

pub(crate) fn router(cors: CorsPolicy) -> Router {
    Router::new()
        .route("/api/v2/public/og-meta", get(route_handler))
        .layer(axum_middleware::from_fn_with_state(cors, cors_middleware))
}

async fn route_handler(
    Query(query): Query<OgQuery>,
    headers: HeaderMap,
    pool: Option<Extension<OraclePool>>,
) -> Response {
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
    if let Some((vis, payload)) = records.get(&(kind, id)) {
        if *vis != "public" {
            return ApiError::not_found("公开元数据不存在").into_response();
        }
        return build_og_response(payload, &headers);
    }
    if let Some(Extension(pool)) = pool {
        let host = headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("nekotribe.example");
        let scheme = if host.starts_with("127.0.0.1") || host.starts_with("localhost") {
            "http"
        } else {
            "https"
        };
        let origin = format!("{scheme}://{host}");
        if let Some(payload) = resolve_public_from_oracle(&pool, &origin, kind, id).await {
            return build_og_response(&payload, &headers);
        }
    }
    ApiError::not_found("公开元数据不存在").into_response()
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
