// B3.2 公开 OpenGraph/SEO 元数据接口与后端隔离强 ETag 协商模块。
// 提供 `/api/v2/public/og-meta` 公开查询：按字段严格字典序生成规范 JSON 并计算带后端前缀的 SHA-256 强 ETag，
// 支持匿名请求的 `If-None-Match` 304 协商，同时强制已认证请求降级为 `private, no-store` 且对非公开记录统一返回 404。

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

/// B3.2 ETag 契约纪元标识，嵌入 ETag 前缀以便契约变更时自动使旧缓存失效。
pub const CONTRACT_EPOCH: &str = "b32v1";
/// 匿名公开请求的共享缓存控制头（允许 60 秒强缓存与 300 秒后台重验证）。
pub const PUBLIC_CACHE_CONTROL: &str = "public, max-age=60, stale-while-revalidate=300";
/// 携带认证凭据请求使用的私有不缓存头，防止 CDN/代理缓存用户态响应。
pub const PRIVATE_CACHE_CONTROL: &str = "private, no-store";
/// 告知中间缓存按认证头、Cookie 与压缩编码区分缓存变体。
pub const VARY_VALUE: &str = "Authorization, Cookie, Accept-Encoding";

// Fields strictly ordered alphabetically:
// description, id, image, siteName, title, type, updatedAt, url.
/// OpenGraph/SEO 公开元数据响应载荷；字段声明严格按序列化后的 JSON 键名字典序排列，以保证跨后端规范 JSON 摘要完全一致。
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

/// `/api/v2/public/og-meta` 的查询字符串参数（`type` 与 `id`）。
#[derive(Debug, Clone, Deserialize, Default)]
pub struct OgQuery {
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub id: Option<String>,
}

/// 检查 B3.2 路由功能开关是否开启；默认启用，仅在 `RUST_B32_ENABLE=0` 时关闭。
pub fn enabled() -> bool {
    std::env::var("RUST_B32_ENABLE").as_deref() != Ok("0")
}

/// 将 `OgMetaPayload` 序列化为字段顺序确定的紧凑规范 JSON 字符串，作为 ETag 哈希输入。
pub fn canonical_og_json(payload: &OgMetaPayload) -> String {
    serde_json::to_string(payload).unwrap_or_default()
}

/// 计算带后端标识隔离的强 ETag，格式为 `"{backend}-{CONTRACT_EPOCH}-{sha256前16位}"`。
///
/// 隔离 `backend` 前缀可确保多语言后端（Nuxt/Go/Rust）灰度和切流期间不会互认对方签发的 ETag。
pub fn compute_backend_etag(payload: &OgMetaPayload, backend: &str) -> String {
    let canonical = canonical_og_json(payload);
    let digest = Sha256::digest(canonical.as_bytes());
    let hex_full = hex::encode(digest);
    format!("\"{backend}-{CONTRACT_EPOCH}-{}\"", &hex_full[..16])
}

/// 判断请求头 `If-None-Match` 是否强匹配目标 ETag：按逗号拆分列表、拒绝 `W/` 弱 ETag，仅接受字面精确一致项。
pub fn matches_strong_if_none_match(header_value: Option<&str>, expected_etag: &str) -> bool {
    let Some(raw) = header_value else {
        return false;
    };
    raw.split(',')
        .map(str::trim)
        .any(|tag| !tag.is_empty() && !tag.starts_with("W/") && tag == expected_etag)
}

/// 返回内置的示例 OG 元数据记录表，键为 `(type, id)`，值为 `(visibility, OgMetaPayload)`。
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

/// 评估单次公开 OG 元数据请求并构造完整的 HTTP 响应（含 `ETag`/`Cache-Control`/`Vary`）。
pub fn evaluate_og_request(query: &OgQuery, headers: &HeaderMap) -> Response {
    let kind = query.kind.as_deref().unwrap_or("");
    let id = query.id.as_deref().unwrap_or("").trim();
    // 校验资源类型白名单及 ID 长度/控制字符，阻止畸形参数进入查询流程。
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
    // 非公开记录与不存在记录返回完全一致的 404 错误，防止泄露私密内容存在性。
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
    // 检测请求是否携带非空认证凭据，决定缓存隔离策略与是否允许 304 协商。
    let authenticated = has_hdr(header::AUTHORIZATION) || has_hdr(header::COOKIE);
    let cache_control = if authenticated {
        PRIVATE_CACHE_CONTROL
    } else {
        PUBLIC_CACHE_CONTROL
    };
    let inm = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());

    // 仅匿名请求允许命中强 ETag 并返回 304 Not Modified；已认证请求始终返回完整 200 载荷并禁止共享缓存。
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

/// 构建公开 OG 元数据子路由并叠加指定的 CORS 中间件层。
pub(crate) fn router(cors: CorsPolicy) -> Router {
    Router::new()
        .route("/api/v2/public/og-meta", get(route_handler))
        .layer(axum_middleware::from_fn_with_state(cors, cors_middleware))
}

/// `GET /api/v2/public/og-meta` 路由处理入口，直接委托给 `evaluate_og_request`。
async fn route_handler(Query(query): Query<OgQuery>, headers: HeaderMap) -> Response {
    evaluate_og_request(&query, &headers)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 验证 ETag 哈希固定向量、304 强匹配、跨后端/弱 ETag 隔离、认证态私有缓存降级及私密记录 404 契约。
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
