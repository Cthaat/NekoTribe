// 情感分析（Sentiment）接口退场守门模块。
// 职责：依据跨端退场契约拦截指定路由前缀下的历史请求：保留 `GET <prefix>/config` 返回 200 下线配置，
// 对契约登记的已退役操作返回 `410 Gone`（业务码 41001），对其余未知子路径返回 `404 Not Found`（40404）。
// 关键不变量：所有退场响应均附加 `Cache-Control: private, no-store`，避免代理或客户端缓存过期的功能开关。

use axum::{
    extract::OriginalUri,
    http::{header::CACHE_CONTROL, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;

/// 情感分析退场策略契约结构，定义拦截前缀、配置响应体、提示文案与已下线端点清单。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Retirement {
    prefix: String,
    config: Value,
    config_message: String,
    retired_message: String,
    operations: Vec<Operation>,
}

/// 单个已退役 HTTP 操作的声明（方法名与相对路径模板）。
#[derive(Deserialize)]
struct Operation {
    method: String,
    path: String,
}

/// 惰性加载并缓存情感分析退场契约单例。
fn policy() -> &'static Retirement {
    static POLICY: OnceLock<Retirement> = OnceLock::new();
    POLICY.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../contracts/requirements/sentiment-retirement.json"
        ))
        .expect("valid sentiment retirement contract")
    })
}

/// 逐段匹配路径模板与实际相对路径：支持 `{param}` 形式的单段非空占位符，要求段数完全相等。
fn matches_path(pattern: &str, path: &str) -> bool {
    let mut segments = path.split('/');
    for part in pattern.split('/') {
        let Some(actual) = segments.next() else {
            return false;
        };
        let parameter = part.starts_with('{') && part.ends_with('}');
        if part != actual && !(parameter && !actual.is_empty()) {
            return false;
        }
    }
    segments.next().is_none()
}

/// 判定给定请求方法与路径是否落入情感分析退场前缀；未命中前缀返回 `None` 放行给其他路由，
/// 命中后按「配置查询 200 / 历史退役接口 410 / 未知子路径 404」构造统一 V2 JSON 响应。
pub(crate) fn response(method: &Method, path: &str) -> Option<Response> {
    let policy = policy();
    // 裁剪末尾斜杠后检查是否精确命中退场前缀，避免 `/sentiment-foo` 等相似前缀误拦截。
    let suffix = path.trim_end_matches('/').strip_prefix(&policy.prefix)?;
    let path = match suffix {
        "" => "",
        other => other.strip_prefix('/')?,
    };
    let (status, code, message, data) = if method == Method::GET && path == "config" {
        (
            StatusCode::OK,
            200,
            policy.config_message.as_str(),
            &policy.config,
        )
    } else if policy
        .operations
        .iter()
        .any(|op| op.method == method.as_str() && matches_path(&op.path, path))
    {
        (
            StatusCode::GONE,
            41001,
            policy.retired_message.as_str(),
            &Value::Null,
        )
    } else {
        (
            StatusCode::NOT_FOUND,
            40404,
            "API route not found",
            &Value::Null,
        )
    };
    let mut response = (
        status,
        Json(json!({"code":code,"message":message,"data":data,"meta":null})),
    )
        .into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Some(response)
}

/// Axum 路由兜底入口：委托 `response` 处理退场路径，未命中时回落至标准路由不存在错误。
pub(crate) async fn handle(method: Method, OriginalUri(uri): OriginalUri) -> Response {
    response(&method, uri.path())
        .unwrap_or_else(|| crate::httpx::errors::ApiError::route_not_found().into_response())
}
