// 文件职责：实现当前用户活跃登录会话的分页列表接口及与 Nuxt/JS 兼容的分页参数解析器。
// 核心流程：list_sessions() 校验 Access Token 并通过 repository.touch() 确认会话未吊销 -> session_pagination() 解析并钳制 page/page_size -> 拉取会话分页并标注 is_current -> 输出标准响应与分页 meta。
// 上下游交互：上游挂载于会话管理查询路由；下游依赖 sessions::access_token、TokenCodec 与 session_repository::list_sessions。
// 关键不变量：分页数值解析复刻 JS Number() 行为（支持十进制/科学计数法及 0x/0b/0o 前缀，拒绝重复键与非正数），并强制钳制 page∈[1,10000]、page_size∈[1,100]。
use crate::{
    auth::{
        sessions::{access_token, NativeState},
        TokenKind,
    },
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use regex::Regex;
use serde::Serialize;
use serde_json::json;
use std::sync::OnceLock;

/// 解析并钳制后的会话分页参数及 1-based 行号起止边界（供 Oracle 分页查询使用）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SessionPage {
    pub page: f64,
    pub page_size: f64,
    pub start: f64,
    pub end: f64,
}
/// 返回给客户端的单条活跃会话视图。
#[derive(Clone, Debug, Serialize)]
pub struct SessionItem {
    pub session_id: String,
    pub device_info: String,
    pub ip_address: String,
    pub last_accessed_at: String,
    pub created_at: String,
    pub is_current: bool,
}

/// 按与 JS `Number()` 一致的规则解析正有限浮点数（支持十进制/指数记法以及 `0x`/`0b`/`0o` 前缀）。
pub(crate) fn number(value: &str) -> Option<f64> {
    static DECIMAL: OnceLock<Regex> = OnceLock::new();
    let value =
        value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}');
    let decimal = DECIMAL.get_or_init(|| {
        Regex::new(r"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$").unwrap()
    });
    let n = if decimal.is_match(value) {
        value.parse::<f64>().ok()?
    } else {
        // 兼容 JS 对无符号十六进制、二进制、八进制整数字面量的解析。
        let (radix, digits) = if let Some(s) = value
            .strip_prefix("0x")
            .or_else(|| value.strip_prefix("0X"))
        {
            (16, s)
        } else if let Some(s) = value
            .strip_prefix("0b")
            .or_else(|| value.strip_prefix("0B"))
        {
            (2, s)
        } else if let Some(s) = value
            .strip_prefix("0o")
            .or_else(|| value.strip_prefix("0O"))
        {
            (8, s)
        } else {
            return None;
        };
        if digits.is_empty() {
            return None;
        }
        let mut n = 0.0;
        for c in digits.chars() {
            let digit = c.to_digit(radix)?;
            n = n * f64::from(radix) + f64::from(digit);
        }
        n
    };
    (n.is_finite() && n > 0.0).then_some(n)
}
/// 从原始查询串解析 `page` 与 `page_size` 并钳制到安全范围；参数重复出现或非法时回退默认值。
pub fn session_pagination(query: &str) -> SessionPage {
    let parsed = reqwest::Url::parse(&format!("http://localhost/?{query}")).expect("fixed URL");
    let pairs: Vec<_> = parsed.query_pairs().collect();
    let get = |key: &str, default: f64, max: f64| {
        let values: Vec<_> = pairs.iter().filter(|(k, _)| k == key).collect();
        // 与 Nuxt 查询解析一致：重复传参视为数组而非标量，回退默认值。
        let n = if values.len() == 1 {
            number(&values[0].1).unwrap_or(default)
        } else {
            default
        };
        n.clamp(1.0, max)
    };
    let page = get("page", 1.0, 10000.0);
    let page_size = get("page_size", 20.0, 100.0);
    SessionPage {
        page,
        page_size,
        start: (page - 1.0) * page_size + 1.0,
        end: page * page_size,
    }
}
/// 处理当前用户的活跃会话分页查询请求，强制校验 JWT 签名及数据库会话活跃状态后返回结果。
pub(crate) async fn list_sessions(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let token = access_token(&headers);
    if token.is_empty() {
        return Err(ApiError::unauthorized("请先登录"));
    }
    let claims = state
        .codec
        .verify(&token, TokenKind::Access, (state.clock)())
        .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
    // 通过 touch 校验会话在数据库中未过期且未吊销，并顺带刷新最近访问时间。
    if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    let page = session_pagination(uri.query().unwrap_or_default());
    let (mut items, total) = state
        .repository
        .list_sessions(claims.user_id, page)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    // 标注哪一条记录对应本次请求正在使用的会话。
    for item in &mut items {
        item.is_current = item.session_id == claims.session_id;
    }
    Ok(Json(json!({"code":200,"message":"success","data":items,"meta":{"page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64}})).into_response())
}
