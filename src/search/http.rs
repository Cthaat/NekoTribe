// 全局搜索 v2 的 Axum HTTP 适配层。
// 负责挂载 `/api/v2/search*` 与 `/api/v2/users/me/search-history` 路由、执行可选/强制会话认证、
// 统一转换业务错误载荷，并协调 `protocol`、`sources`、`history` 与 `trends` 完成完整请求生命周期。

use super::{
    history,
    protocol::{invalid, query_text, Binding, CursorKey, Params, TYPES},
    sources,
    trends::Trends,
};
use crate::{
    auth::{
        sessions::{access_token, CorsPolicy, SessionRepository},
        TokenCodec, TokenKind,
    },
    db::pool::OraclePool,
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode, Uri},
    middleware,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::Arc;

/// 搜索子路由共享状态，持有游标密钥、数据库连接池、热搜 Redis 客户端及认证依赖。
#[derive(Clone)]
struct Service {
    key: CursorKey,
    db: OraclePool,
    trends: Trends,
    codec: Arc<TokenCodec>,
    repository: Arc<dyn SessionRepository>,
}

/// 路由内业务错误适配器：将 `ApiError` 挂载到 `Response` extensions，交由 `error_transport` 统一渲染 JSON。
struct Failure(ApiError);
impl From<ApiError> for Failure {
    fn from(error: ApiError) -> Self {
        Self(error)
    }
}
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let mut response = self.0.status().into_response();
        response.extensions_mut().insert(self.0);
        response
    }
}

/// 统一错误封装中间件：拦截响应扩展中的 `ApiError`，格式化为包含请求路径与错误详情的标准 JSON 响应。
async fn error_transport(request: axum::extract::Request, next: middleware::Next) -> Response {
    let path = request.uri().path().to_owned();
    let mut response = next.run(request).await;
    let Some(error) = response.extensions_mut().remove::<ApiError>() else {
        return response;
    };
    let status = error.status();
    let message = error.to_string();
    (
        status,
        Json(json!({"error":true,"url":path,"statusCode":status.as_u16(),
        "statusMessage":message,"message":message,"data":error.body()})),
    )
        .into_response()
}

/// 构造统一的 503 搜索服务暂不可用错误（业务错误码 50301）。
fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "搜索服务暂不可用")
}

/// 构造统一的成功 JSON 响应外壳 `{code: 200, message: "success", data, meta}`。
fn response(data: Value, meta: Value) -> Response {
    Json(json!({"code":200,"message":"success","data":data,"meta":meta})).into_response()
}

/// 构建全局搜索 v2 的 Axum 子路由器。
/// 若未配置游标签名密钥（`key = None`），返回空路由器以安全关闭该功能模块。
pub(crate) fn router(
    key: Option<CursorKey>,
    db: OraclePool,
    redis: redis::Client,
    keys: &crate::config::env::SigningKeys,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
) -> Result<Router, crate::auth::sessions::SessionStoreError> {
    let Some(key) = key else {
        return Ok(Router::new());
    };
    let codec = Arc::new(
        keys.codec()
            .map_err(|_| crate::auth::sessions::SessionStoreError)?,
    );
    // 所有搜索端点显式禁止 `HEAD`（避免 Axum 默认复用 `GET` 执行完整检索），
    // 并按 错误封装 -> 限流 -> 禁缓存 -> CORS 的层级套用中间件。
    Ok(Router::new()
        .route("/api/v2/search", get(search).head(method_not_allowed))
        .route(
            "/api/v2/search/suggestions",
            get(suggestions).head(method_not_allowed),
        )
        .route(
            "/api/v2/search/trending",
            get(trending).head(method_not_allowed),
        )
        .route(
            "/api/v2/users/me/search-history",
            get(list_history)
                .delete(delete_history)
                .head(method_not_allowed),
        )
        .route_layer(middleware::from_fn(error_transport))
        .route_layer(middleware::from_fn(crate::middleware::rate_limit::admit))
        .layer(middleware::from_fn(crate::middleware::cache::api_no_store))
        .layer(middleware::from_fn_with_state(
            cors,
            crate::auth::sessions::cors_middleware,
        ))
        .with_state(Service {
            key,
            db,
            trends: Trends::new(redis),
            codec,
            repository,
        }))
}

/// 显式拒绝 `HEAD` 请求，返回 405 Method Not Allowed。
async fn method_not_allowed() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}

impl Service {
    /// 可选身份认证解析：无任何凭证时返回 `Ok(None)`（匿名访客）；
    /// 一旦携带了 Cookie 或 Authorization 凭证，则必须完整验签并校验会话与账号状态，绝不静默降级为匿名。
    async fn viewer(&self, headers: &HeaderMap) -> Result<Option<i64>, ApiError> {
        let unauthorized = || ApiError::unauthorized("请先登录");
        let token = access_token(headers);
        // 检测请求是否尝试携带 `access_token` Cookie（非 UTF-8 脏 Cookie 头也保守视为携带凭证）。
        let cookie = headers.get_all("cookie").iter().any(|h| {
            h.to_str().map_or(true, |s| {
                s.split(';').any(|c| {
                    c.trim()
                        .split('=')
                        .next()
                        .is_some_and(|n| n.trim() == "access_token")
                })
            })
        });
        if token.is_empty() {
            // 凭证提取为空但存在相关请求头，说明凭证格式非法，拒绝降级为匿名。
            if cookie || headers.contains_key("authorization") {
                return Err(unauthorized());
            }
            return Ok(None);
        }
        // 当令牌并非来自 Cookie（即取自 Authorization 头）时，强制要求方案为 `Bearer`。
        let mut cookie_headers = HeaderMap::new();
        for value in headers.get_all("cookie") {
            cookie_headers.append("cookie", value.clone());
        }
        if access_token(&cookie_headers).is_empty()
            && !headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split_whitespace().next())
                .is_some_and(|s| s.eq_ignore_ascii_case("bearer"))
        {
            return Err(unauthorized());
        }
        // 校验 Access Token 的签名、用途与有效期。
        let claims = self
            .codec
            .verify(
                &token,
                TokenKind::Access,
                chrono::Utc::now().timestamp() as u64,
            )
            .map_err(|_| unauthorized())?;
        let owner = i64::try_from(claims.user_id).map_err(|_| unauthorized())?;
        // 核验并续活会话记录；命中 1 行说明会话未吊销、未过期且所属账号处于活跃状态。
        if self
            .repository
            .touch(&claims)
            .await
            .map_err(|_| unavailable())?
            == 1
        {
            return Ok(Some(owner));
        }
        // `touch` 失败既可能是会话无效，也可能是账号被停用；回表确认会话本身是否有效以区分 403 与 401。
        // The shared touch statement also rejects suspended accounts. Only a live,
        // correctly bound session can distinguish that case from an invalid token.
        let forbidden=self.db.run_blocking(move |c|{
            let blocked:i64=c.query_row_as("SELECT COUNT(*) FROM n_auth_sessions s JOIN n_users u ON u.user_id=s.user_id
              WHERE s.user_id=:1 AND s.session_id=:2 AND s.access_jti=:3 AND s.revoked_at IS NULL
              AND s.access_token_expires_at>CURRENT_TIMESTAMP AND (u.status<>'active' OR u.is_active<>1)",
              &[&owner,&claims.session_id,&claims.jti])?;
            Ok(blocked==1)
        }).await.map_err(|_|unavailable())?;
        Err(if forbidden {
            ApiError::forbidden("账号不可用")
        } else {
            unauthorized()
        })
    }

    /// 强制身份认证解析（用于个人搜索历史读写）：未登录直接返回 401。
    async fn owner(&self, headers: &HeaderMap) -> Result<i64, ApiError> {
        self.viewer(headers)
            .await?
            .ok_or_else(|| ApiError::unauthorized("请先登录"))
    }
}

/// 构造游标绑定上下文，将匿名访客统一标识为 `"guest"`。
fn binding<'a>(
    resource: &'a str,
    viewer: Option<i64>,
    term: &'a str,
    kind: &'a str,
    limit: usize,
) -> Binding<'a> {
    Binding {
        resource,
        viewer: viewer.map_or_else(|| "guest".into(), |id| id.to_string()),
        term,
        kind,
        limit,
    }
}

/// `GET /api/v2/search` 处理器：执行全局聚合搜索、游标分页，并在首页请求时记录个人历史与公开热搜事件。
async fn search(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let viewer = s.viewer(&headers).await?;
    let p = Params::parse(uri.query(), &["q", "limit", "type", "cursor"])?;
    let display = query_text(p.get("q").ok_or_else(invalid)?)?;
    let limit = p.limit()?;
    let kind = p.get("type").unwrap_or("all");
    if kind != "all" && !TYPES.contains(&kind) {
        return Err(invalid().into());
    }
    // 将 NFC 查询词按 ASCII 折叠后绑定至游标上下文，并解包可选翻页游标。
    let term = display.to_ascii_lowercase();
    let b = binding("search", viewer, &term, kind, limit);
    let after = p.get("cursor").map(|c| b.consume(&s.key, c)).transpose()?;
    let first = after.is_none();
    let selected = kind.to_owned();
    let query = term.clone();
    let page =
        s.db.run_blocking(move |c| {
            let page = sources::search(c, viewer, &query, &selected, limit, after.as_ref())?;
            // 仅登录用户的首页搜索记录个人历史；需先回滚结束 `sources::search` 开启的只读快照事务后再写表。
            if let Some(owner) = viewer.filter(|_| first) {
                c.rollback()?; // End the read-only snapshot before the history write.
                history::record(c, owner, &query, &display)?;
            }
            Ok(page)
        })
        .await
        .map_err(|_| unavailable())?;
    let next = page.last.as_ref().map(|last| b.issue(&s.key, last));
    // 仅在首页搜索且存在匿名公开命中溯源时记入热搜（翻页不重复计数，私密结果不泄露到热搜）。
    if let Some(source) = page.source.filter(|_| first) {
        s.trends.record(&term, source).await;
    }
    Ok(response(
        page.data,
        json!({"limit":limit,"next_cursor":next}),
    ))
}

/// `GET /api/v2/search/suggestions` 处理器：返回按访问者权限过滤的跨源前缀补全建议。
async fn suggestions(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let viewer = s.viewer(&headers).await?;
    let p = Params::parse(uri.query(), &["q", "limit"])?;
    let term = query_text(p.get("q").ok_or_else(invalid)?)?.to_ascii_lowercase();
    let limit = p.limit()?;
    let data =
        s.db.run_blocking(move |c| sources::suggest(c, viewer, &term, limit))
            .await
            .map_err(|_| unavailable())?;
    Ok(response(data, Value::Null))
}

/// `GET /api/v2/search/trending` 处理器：读取 24h/7d 热搜事件并经 Oracle 回表复核公开性与可见性。
async fn trending(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let viewer = s.viewer(&headers).await?;
    let p = Params::parse(uri.query(), &["window", "limit"])?;
    let week = match p.get("window").unwrap_or("24h") {
        "7d" => true,
        "24h" => false,
        _ => return Err(invalid().into()),
    };
    let limit = p.limit()?;
    let events = s.trends.read(week).await.map_err(|_| unavailable())?;
    // 窗口内无热搜事件时短路返回空数组，避免无意义的数据库连接占用。
    let data = if events.is_empty() {
        json!([])
    } else {
        s.db.run_blocking(move |c| sources::recheck(c, viewer, events, limit))
            .await
            .map_err(|_| unavailable())?
    };
    Ok(response(data, Value::Null))
}

/// `GET /api/v2/users/me/search-history` 处理器：分页查询当前登录用户的个人搜索历史。
async fn list_history(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let owner = s.owner(&headers).await?;
    let p = Params::parse(uri.query(), &["limit", "cursor"])?;
    let limit = p.limit()?;
    let b = binding("history", Some(owner), "", "all", limit);
    let after = p.get("cursor").map(|c| b.consume(&s.key, c)).transpose()?;
    let (items, last) =
        s.db.run_blocking(move |c| history::page(c, owner, after, limit))
            .await
            .map_err(|_| unavailable())?;
    Ok(response(
        json!(items),
        json!({"limit":limit,"next_cursor":last.map(|v|b.issue(&s.key,&v))}),
    ))
}

/// 解析删除历史请求的互斥目标参数：仅提供 `q` 返回单条规范化待删词，仅提供 `clear=true` 返回 `None`（全部清空），其余组合无效。
pub(super) fn selector(uri: &Uri) -> Result<Option<String>, ApiError> {
    let p = Params::parse(uri.query(), &["q", "clear"])?;
    match (p.get("q"), p.get("clear")) {
        (Some(q), None) => Ok(Some(query_text(q)?.to_ascii_lowercase())),
        (None, Some("true")) => Ok(None),
        _ => Err(invalid()),
    }
}

/// `DELETE /api/v2/users/me/search-history` 处理器：删除当前用户的单条搜索历史或清空全部历史。
async fn delete_history(
    State(s): State<Service>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, Failure> {
    let owner = s.owner(&headers).await?;
    let term = selector(&uri)?;
    let deleted =
        s.db.run_blocking(move |c| history::remove(c, owner, term))
            .await
            .map_err(|_| unavailable())?;
    Ok(response(json!({"deleted":deleted}), Value::Null))
}
