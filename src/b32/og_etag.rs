#[cfg(test)]
use std::collections::HashMap;

use axum::{
    extract::{Extension, Query},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware as axum_middleware,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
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

#[cfg(test)]
fn test_records() -> HashMap<(&'static str, &'static str), (&'static str, OgMetaPayload)> {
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

const PUBLIC_ACCOUNT: &str = "u.is_active = 1 AND u.status = 'active'
    AND NOT EXISTS (SELECT 1 FROM n_user_settings s WHERE s.user_id = u.user_id
                    AND (s.profile_visibility IS NULL OR s.profile_visibility <> 'public'))";
const PUBLIC_POST: &str = "p.visibility = 'public' AND p.is_deleted = 0";
const PUBLIC_GROUP: &str = "privacy = 'public' AND is_active = 1 AND is_deleted = 0
    AND EXISTS (SELECT 1 FROM n_users u WHERE u.user_id = n_groups.owner_id
                AND u.is_active = 1 AND u.status = 'active')";

fn public_url(origin: &str, section: &str, name: &str) -> Option<String> {
    if matches!(name, "." | ".." | "") {
        return None;
    }
    let mut url = url::Url::parse(origin).ok()?;
    url.path_segments_mut().ok()?.push(section).push(name);
    Some(url.to_string())
}

async fn resolve_public_from_oracle(
    pool: &OraclePool,
    origin: &str,
    kind: &str,
    id: &str,
) -> Option<OgMetaPayload> {
    match kind {
        "post" => {
            let num_id = id.parse::<i64>().ok().filter(|n| *n > 0 && n.to_string() == id)?;
            let mut b = BindMap::new();
            b.insert("id".into(), DbValue::I64(num_id));
            let row = pool
                .query_one(
                    format!("SELECT DBMS_LOB.SUBSTR(p.content, 400, 1) AS content_text, TO_CHAR(p.updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso, u.display_name, u.username FROM n_posts p JOIN n_users u ON u.user_id = p.author_id WHERE p.post_id = :id AND {PUBLIC_POST} AND {PUBLIC_ACCOUNT}"),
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
                updated_at: (!iso.is_empty()).then_some(iso)?,
                url: format!("{origin}/tweet/{id}"),
            })
        }
        "user" => {
            let num_id = id.parse::<i64>().ok().filter(|n| *n > 0 && n.to_string() == id)?;
            let mut b = BindMap::new();
            b.insert("id".into(), DbValue::I64(num_id));
            let row = pool
                .query_one(
                    format!("SELECT username, display_name, bio, avatar_url, TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso FROM n_users u WHERE u.user_id = :id AND {PUBLIC_ACCOUNT}"),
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
                updated_at: (!iso.is_empty()).then_some(iso)?,
                url: format!("{origin}/user/{id}/profile"),
            })
        }
        "group" => {
            let mut b = BindMap::new();
            let sql = if let Some(num_id) = id.parse::<i64>().ok().filter(|n| *n > 0) {
                b.insert("val".into(), DbValue::I64(num_id));
                format!("SELECT slug, name, description, avatar_url, TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso FROM n_groups WHERE group_id = :val AND {PUBLIC_GROUP}")
            } else {
                b.insert("val".into(), DbValue::String(id.to_owned()));
                format!("SELECT slug, name, description, avatar_url, TO_CHAR(updated_at, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso FROM n_groups WHERE slug = :val AND {PUBLIC_GROUP}")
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
                updated_at: (!iso.is_empty()).then_some(iso)?,
                url: public_url(origin, "groups", &resolved_slug)?,
            })
        }
        "tag" => {
            let mut b = BindMap::new();
            b.insert("name".into(), DbValue::String(id.to_owned()));
            let row = pool
                .query_one(
                    format!("SELECT t.name, COUNT(*) AS usage_count,
                            TO_CHAR(MAX(p.updated_at), 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS updated_iso
                       FROM n_tags t
                       JOIN n_post_tags pt ON pt.tag_id = t.tag_id
                       JOIN n_posts p ON p.post_id = pt.post_id
                       JOIN n_users u ON u.user_id = p.author_id
                      WHERE t.name_lower = LOWER(:name) AND {PUBLIC_POST} AND {PUBLIC_ACCOUNT}
                      GROUP BY t.tag_id, t.name"),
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
                updated_at: (!iso.is_empty()).then_some(iso)?,
                url: public_url(origin, "tags", &tag_name)?,
            })
        }
        _ => None,
    }
}

fn preview_error(error: ApiError) -> Response {
    let mut response = error.into_response();
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(PRIVATE_CACHE_CONTROL));
    headers.insert(header::VARY, HeaderValue::from_static(VARY_VALUE));
    response
}

fn preview_target(query: &OgQuery) -> Result<(&str, &str), ApiError> {
    let kind = query.kind.as_deref().unwrap_or("");
    let id = query.id.as_deref().unwrap_or("");
    if !matches!(kind, "post" | "user" | "group" | "tag")
        || id.is_empty()
        || id.chars().count() > 128
        || id.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ApiError::unprocessable("无效 OG 查询参数"));
    }
    Ok((kind, id))
}

fn preview_response(payload: Option<&OgMetaPayload>, headers: &HeaderMap) -> Response {
    match payload {
        Some(value) => build_og_response(value, headers),
        None => preview_error(ApiError::not_found("公开元数据不存在")),
    }
}

#[cfg(test)]
fn evaluate_og_request(query: &OgQuery, headers: &HeaderMap) -> Response {
    let target = match preview_target(query) {
        Ok(target) => target,
        Err(error) => return preview_error(error),
    };
    let records = test_records();
    let public = records.get(&target).filter(|(visibility, _)| *visibility == "public");
    preview_response(public.map(|(_, payload)| payload), headers)
}

pub(crate) fn router(cors: CorsPolicy) -> Router {
    Router::new()
        .route("/api/v2/public/og-meta", get(route_handler))
        .route_layer(axum_middleware::from_fn(
            crate::middleware::rate_limit::admit,
        ))
        .layer(axum_middleware::from_fn(
            crate::middleware::cache::api_no_store,
        ))
        .layer(axum_middleware::from_fn_with_state(cors, cors_middleware))
}

async fn route_handler(
    query: Result<Query<OgQuery>, axum::extract::rejection::QueryRejection>,
    headers: HeaderMap,
    pool: Option<Extension<OraclePool>>,
) -> Response {
    let Ok(Query(query)) = query else {
        return preview_error(ApiError::unprocessable("无效 OG 查询参数"));
    };
    let (kind, id) = match preview_target(&query) {
        Ok(target) => target,
        Err(error) => return preview_error(error),
    };
    let Some(Extension(pool)) = pool else {
        return preview_response(None, &headers);
    };
    let Some(host) = headers.get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .filter(|value| !value.contains('@'))
        .and_then(|value| value.parse::<axum::http::uri::Authority>().ok())
    else {
        return preview_response(None, &headers);
    };
    let scheme = if matches!(host.host(), "127.0.0.1" | "localhost" | "[::1]") {
        "http"
    } else {
        "https"
    };
    let origin = format!("{scheme}://{host}");
    let payload = resolve_public_from_oracle(&pool, &origin, kind, id).await;
    preview_response(payload.as_ref(), &headers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn production_route_without_oracle_never_serves_a_sample() {
        for (kind, id) in [("post", "101"), ("tag", "rust")] {
            let mut headers = HeaderMap::new();
            headers.insert(header::HOST, HeaderValue::from_static("preview.test"));
            let records = test_records();
            let payload = &records[&(kind, id)].1;
            headers.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&compute_backend_etag(payload, "rust")).unwrap());
            let response = route_handler(Ok(Query(OgQuery {
                kind: Some(kind.into()), id: Some(id.into()),
            })), headers, None).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert_eq!(response.headers()[header::CACHE_CONTROL], PRIVATE_CACHE_CONTROL);
            assert!(response.headers().get(header::ETAG).is_none());
        }
    }

    #[test]
    fn edits_and_revocation_invalidate_conditional_previews() {
        let mut payload = test_records()[&("post", "101")].1.clone();
        payload.description = "真实内容".into();
        let mut h = HeaderMap::new();
        h.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&compute_backend_etag(&payload, "rust")).unwrap());
        assert_eq!(preview_response(Some(&payload), &h).status(), StatusCode::NOT_MODIFIED);
        payload.description = "修改后".into();
        assert_eq!(preview_response(Some(&payload), &h).status(), StatusCode::OK);
        assert_eq!(preview_response(None, &h).status(), StatusCode::NOT_FOUND);
        assert_eq!(public_url("https://preview.test", "tags", "a/b?#").unwrap(), "https://preview.test/tags/a%2Fb%3F%23");
    }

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
