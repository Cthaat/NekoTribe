// 兼容模式（Compat Mode）下的旧版后端 HTTP 反向代理模块。
// 核心流程：先处理已退役接口（sentiment-flow）短路返回，再基于编译期嵌入的 `contracts/v2.openapi.json`
// 校验 `/api/v2/*` 路由白名单，最后剥离逐跳头（hop-by-hop）及 `Host` 后将请求转发至旧后端并回传响应。
// 安全不变量：私有媒体上传路由（`PRIVATE_UPLOAD_ROUTE`）强制使用禁重定向客户端，且禁止 3xx 透传或泄露底层存储错误。

use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{header, HeaderMap, HeaderName, HeaderValue, Request, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use std::sync::OnceLock;

use crate::{
    app::state::AppState, httpx::errors::ApiError, media::upload::PRIVATE_UPLOAD_ROUTE,
};

/// 反向代理允许缓冲读取的最大请求体大小（64 MiB），防止恶意超大载荷耗尽内存。
const MAX_PROXY_BODY_BYTES: usize = 64 * 1024 * 1024;
/// 编译期嵌入的 API v2 OpenAPI 契约文档，用作代理转发前合法路由白名单的唯一事实源。
const V2_OPENAPI_JSON: &str = include_str!("../../contracts/v2.openapi.json");
/// 懒解析缓存后的 API v2 路由模式列表，进程生命周期内仅反序列化一次。
static V2_ROUTES: OnceLock<Vec<V2RoutePattern>> = OnceLock::new();

/// 从 OpenAPI 契约提取的单条 API v2 路由签名。
#[derive(Debug, Clone, PartialEq, Eq)]
struct V2RoutePattern {
    /// 小写 HTTP 方法名（如 `"get"`、`"post"`）。
    method: String,
    /// OpenAPI 风格的路径模板（如 `"/api/v2/posts/{id}"`）。
    pattern: String,
}

/// Compat 模式主代理处理器：依次执行退役路由拦截、v2 OpenAPI 白名单校验与旧后端转发。
pub async fn proxy_to_legacy(State(state): State<AppState>, request: Request<Body>) -> Response {
    let path = request.uri().path();
    // 已退役的情绪流接口直接返回退役响应，不再穿透到旧后端。
    if let Some(response) = crate::sentiment_retirement::response(request.method(), path) {
        return response;
    }
    // `/api/v2/*` 仅转发契约中已登记的方法+路径组合，未知路径直接返回 40404，防止探测与越界穿透。
    if path.starts_with("/api/v2/") && !is_known_v2_route(request.method().as_str(), path) {
        return ApiError::route_not_found().into_response();
    }

    match forward(state, request).await {
        Ok(response) => response,
        Err(error) => error.into_response(),
    }
}

/// 将上游基准地址与入站请求 URI（含查询串）拼接为完整的上游目标 URL。
/// 仅允许 `http://` 或 `https://` 协议前缀，防止非法配置导致请求发往非 HTTP 目标。
pub fn build_upstream_url(base_url: &str, uri: &Uri) -> Result<String, ApiError> {
    let base = base_url.trim_end_matches('/');
    let path_and_query = uri
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or("/");

    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err(ApiError::server_error("legacy backend base url invalid"));
    }

    Ok(format!("{base}{path_and_query}"))
}

/// 校验给定 HTTP 方法和请求路径是否命中 `contracts/v2.openapi.json` 中定义的 v2 路由。
/// `OPTIONS` 预检请求只需路径匹配任一已定义路由即可放行。
pub fn is_known_v2_route(method: &str, path: &str) -> bool {
    if method.eq_ignore_ascii_case("OPTIONS") {
        return v2_routes()
            .iter()
            .any(|route| route_pattern_matches(&route.pattern, path));
    }

    let method = method.to_ascii_lowercase();
    v2_routes()
        .iter()
        .any(|route| route.method == method && route_pattern_matches(&route.pattern, path))
}

/// 获取已解析并缓存的 API v2 路由白名单切片。
fn v2_routes() -> &'static [V2RoutePattern] {
    V2_ROUTES.get_or_init(load_v2_routes)
}

/// 从嵌入的 OpenAPI JSON 中遍历 `paths` 对象，提取全部标准 HTTP 方法与路径模板组合。
fn load_v2_routes() -> Vec<V2RoutePattern> {
    let parsed = serde_json::from_str::<Value>(V2_OPENAPI_JSON)
        .expect("contracts/v2.openapi.json must be valid json");
    let Some(paths) = parsed.get("paths").and_then(Value::as_object) else {
        return Vec::new();
    };

    paths
        .iter()
        .flat_map(|(path, operations)| {
            operations
                .as_object()
                .into_iter()
                .flat_map(|operations| operations.keys())
                .filter(|method| {
                    // 仅保留标准 HTTP 操作键，忽略 OpenAPI 路径项中的 `parameters`/`summary` 等非方法字段。
                    matches!(
                        method.as_str(),
                        "get" | "post" | "put" | "patch" | "delete" | "head" | "options"
                    )
                })
                .map(|method| V2RoutePattern {
                    method: method.to_string(),
                    pattern: path.to_string(),
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// 判断实际请求路径是否匹配 OpenAPI 路径模板。
/// 私有上传路由要求字面精确匹配；其余路径按 `/` 分段，将 `{param}` 占位段视为匹配任意单段。
fn route_pattern_matches(pattern: &str, path: &str) -> bool {
    // 私有上传端点路径严格字面比对，防止尾斜杠或路径变体绕过下方的 `private_upload` 专项安全分支。
    if pattern == PRIVATE_UPLOAD_ROUTE {
        return path == pattern;
    }
    let pattern_segments = pattern.trim_matches('/').split('/').collect::<Vec<_>>();
    let path_segments = path.trim_matches('/').split('/').collect::<Vec<_>>();

    pattern_segments.len() == path_segments.len()
        && pattern_segments
            .iter()
            .zip(path_segments.iter())
            .all(|(pattern, actual)| {
                (pattern.starts_with('{') && pattern.ends_with('}')) || pattern == actual
            })
}

/// 构造私有媒体上传代理失败时的脱敏 502 错误（业务码 50201），避免向客户端暴露上游存储细节。
fn private_upload_proxy_error() -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, 50201, "媒体存储暂不可用")
}

/// 获取专用于私有媒体上传的静态 `reqwest::Client`：显式禁用自动重定向以防止上传载荷被导向非预期主机。
fn private_upload_client() -> Result<&'static reqwest::Client, ApiError> {
    static CLIENT: OnceLock<Result<reqwest::Client, reqwest::Error>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
        })
        .as_ref()
        .map_err(|_| private_upload_proxy_error())
}

/// 执行实际的请求缓冲、头过滤、上游转发以及响应重组逻辑。
async fn forward(state: AppState, request: Request<Body>) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let upstream_url = build_upstream_url(&state.config.legacy_backend.base_url, &parts.uri)?;
    let private_upload = parts.uri.path() == PRIVATE_UPLOAD_ROUTE;
    // 在转发前按上限完整读取请求体，避免超长流占用连接池或导致内存失控。
    let body = to_bytes(body, MAX_PROXY_BODY_BYTES)
        .await
        .map_err(|_| ApiError::bad_request("请求体读取失败"))?;
    // 私有上传走禁重定向专用客户端，其余兼容流量复用共享 HTTP 客户端连接池。
    let client = if private_upload {
        private_upload_client()?
    } else {
        &state.http_client
    };
    let mut upstream = client.request(parts.method.clone(), upstream_url).body(body);

    // 透传除 Host 及逐跳头以外的全部入站请求头（含 Cookie、Authorization、Origin、x-request-id）。
    for (name, value) in &parts.headers {
        if should_forward_request_header(name, &parts.headers) {
            upstream = upstream.header(name, value);
        }
    }

    let upstream_response = upstream.send().await.map_err(|error| {
        if private_upload {
            private_upload_proxy_error()
        } else {
            ApiError::server_error(format!("legacy backend unavailable: {error}"))
        }
    })?;
    let status = upstream_response.status();
    // 私有上传绝不接受上游 3xx 跳转响应，直接视为存储网关异常返回 50201。
    if private_upload && status.is_redirection() {
        return Err(private_upload_proxy_error());
    }
    let headers = upstream_response.headers().clone();
    let bytes = upstream_response
        .bytes()
        .await
        .map_err(|_| ApiError::server_error("legacy backend response read failed"))?;

    let mut response = (status, bytes).into_response();
    copy_response_headers(&headers, response.headers_mut());
    Ok(response)
}

/// 判断入站请求头是否允许转发至上游：除遵循逐跳头过滤外，额外剔除 `Host` 由客户端按上游地址重新生成。
fn should_forward_request_header(name: &HeaderName, headers: &HeaderMap) -> bool {
    *name != header::HOST && should_forward_response_header(name, headers)
}

/// 判断响应头（及共用规则下的请求头）是否允许跨代理透传。
/// 剔除 RFC 规定的标准逐跳头、`content-length`（由 Axum 按实际正文重新计算）以及所有在 `Connection` 头中声明的自定义逐跳头。
fn should_forward_response_header(name: &HeaderName, headers: &HeaderMap) -> bool {
    !matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "content-length"
    ) && !headers.get_all(header::CONNECTION).iter().any(|value| {
        // 遍历所有 Connection 头值并按逗号拆分，逐一屏蔽上游动态指定的逐跳头名称。
        value.to_str().is_ok_and(|value| {
            value
                .split(',')
                .any(|token| token.trim().eq_ignore_ascii_case(name.as_str()))
        })
    })
}

/// 将过滤后的上游响应头复制到下游 Axum 响应中（保留 CORS 与多条 `Set-Cookie`）。
fn copy_response_headers(source: &HeaderMap, target: &mut HeaderMap) {
    for (name, value) in source {
        if should_forward_response_header(name, source) {
            append_header(target, name, value);
        }
    }
}

/// 写入单个响应头：`Set-Cookie` 允许并需要保留多条独立记录，必须使用 `append`；其余单值头使用 `insert` 覆盖。
fn append_header(target: &mut HeaderMap, name: &HeaderName, value: &HeaderValue) {
    if *name == header::SET_COOKIE {
        target.append(name, value.clone());
    } else {
        target.insert(name, value.clone());
    }
}

/// 构造兼容代理不可用时的固定 502 Bad Gateway 文本响应，供调用方降级复用。
pub fn legacy_proxy_unavailable() -> Response {
    (
        StatusCode::BAD_GATEWAY,
        "legacy backend unavailable for compatibility proxy",
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_removes_hop_headers_and_all_connection_nominated_headers() {
        let mut headers = HeaderMap::new();
        headers.append(
            header::CONNECTION,
            HeaderValue::from_static("keep-alive, X-Hop"),
        );
        headers.append(header::CONNECTION, HeaderValue::from_static(" x-Other "));
        for name in [
            "x-hop",
            "x-other",
            "te",
            "trailer",
            "upgrade",
            "proxy-authorization",
        ] {
            let name = HeaderName::from_static(name);
            assert!(!should_forward_request_header(&name, &headers));
            assert!(!should_forward_response_header(&name, &headers));
        }
        assert!(!should_forward_request_header(&header::HOST, &headers));
        for name in [header::ORIGIN, header::AUTHORIZATION, header::COOKIE] {
            assert!(should_forward_request_header(&name, &headers));
        }
    }

    #[test]
    fn response_keeps_cors_and_multiple_cookies_but_drops_connection_headers() {
        let mut source = HeaderMap::new();
        source.insert(header::CONNECTION, HeaderValue::from_static("X-Hop"));
        source.insert("x-hop", HeaderValue::from_static("private"));
        source.insert(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("https://client.example"),
        );
        source.insert(header::VARY, HeaderValue::from_static("Origin"));
        source.append(
            header::SET_COOKIE,
            HeaderValue::from_static("a=1; HttpOnly"),
        );
        source.append(
            header::SET_COOKIE,
            HeaderValue::from_static("b=2; HttpOnly"),
        );
        let mut target = HeaderMap::new();
        copy_response_headers(&source, &mut target);
        assert!(!target.contains_key(header::CONNECTION));
        assert!(!target.contains_key("x-hop"));
        assert_eq!(
            target[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "https://client.example"
        );
        assert_eq!(target[header::VARY], "Origin");
        assert_eq!(target.get_all(header::SET_COOKIE).iter().count(), 2);
    }
}
