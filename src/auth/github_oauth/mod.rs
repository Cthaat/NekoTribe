//! Native GitHub OAuth login and account linking.
// 文件职责：实现原生 GitHub OAuth 登录与账号绑定的 HTTP 路由、状态机契约模型及安全响应封装。
// 核心流程：发起流程（签发 flow_id/flow_key/state/PKCE verifier 并构造授权跳转 URL）-> GitHub 回调（认领 state、换取身份并落库，返回带严格安全头的引导页）-> 客户端轮询完成接口消费流程（签发登录会话或建立绑定），并支持绑定查询与解绑。
// 上下游交互：上游通过 router() 挂载至 NativeState；下游调用 provider::GithubOAuth 与 GitHub 通信，经 state.repository.github_oauth 委托 store::execute 执行 Oracle 事务，登录收尾复用 login::finish_primary_login。
// 关键不变量：所有随机令牌均由 CSPRNG 生成且仅哈希落库（PKCE verifier 除外）；回调响应强制禁用缓存、来源泄漏与 iframe 嵌套，且拒绝 HEAD 请求。
mod provider;
mod store;
#[cfg(test)]
mod tests;

pub use provider::GithubOAuth;
pub(crate) use store::execute;
pub(super) use store::has_link;

use crate::{
    auth::{
        login::{finish_primary_login, LoginResponse},
        login_methods::access_claims,
        sessions::NativeState,
        TokenClaims,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, Query, State},
    http::{
        header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS},
        HeaderMap, HeaderValue, Request, StatusCode, Uri,
    },
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

/// GitHub OAuth 回调端点路径，须与外部 OAuth 应用配置及 `provider` 校验保持一致。
const CALLBACK: &str = "/api/v2/auth/oauth/github/callback";
/// 流程失效、篡改或已被消费时的统一错误文案，避免暴露内部状态差异。
const BAD_FLOW: &str = "GitHub 授权流程无效";
/// 回调完成后展示给浏览器的静态引导页 HTML，提示用户切回应用查看授权结果。
const HTML: &str = "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>返回 NekoTribe</title><main><h1>返回 NekoTribe</h1><p>请关闭此页面并返回应用查看结果。</p></main></html>";

/// 从同步契约文件反序列化的 GitHub OAuth 全局运行参数与 SQL 集合。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    /// 单次 OAuth 流程有效期（秒）。
    ttl_seconds: i64,
    /// 随机令牌（`flow_id`/`flow_key`/`state`/`pkce_verifier`）的原始随机字节长度。
    nonce_bytes: usize,
    /// 调用 GitHub 上游接口的超时上限（毫秒）。
    provider_timeout_ms: u64,
    /// GitHub 上游单次响应允许读取的最大字节数。
    provider_body_max_bytes: usize,
    /// GitHub 授权、换票与拉取用户资料端点配置。
    endpoints: Endpoints,
    /// 流程状态机与绑定表读写 SQL 模板集合。
    sql: Sql,
}

/// GitHub OAuth 上游三大接口地址。
#[derive(Deserialize)]
struct Endpoints {
    authorize: String,
    exchange: String,
    profile: String,
}

/// 契约中声明的 GitHub OAuth 持久化 SQL 语句集合。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sql {
    prune: String,
    begin: String,
    callback_lock: String,
    callback_claim: String,
    callback_finish: String,
    complete_lock: String,
    complete_consume: String,
    #[serde(rename = "linkForGitHub")]
    link_for_github: String,
    link_for_user: String,
    link_create: String,
    link_remove: String,
    passkey_count: String,
}

/// 惰性加载并缓存编译期嵌入的 GitHub OAuth 契约配置，保证全模块参数与 SQL 单一事实来源。
fn spec() -> &'static Contract {
    static SPEC: OnceLock<Contract> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../contracts/requirements/github-oauth.json"
        ))
        .expect("synchronized GitHub OAuth contract")
    })
}

/// 新建 OAuth 流程时需要持久化到数据库的核心凭据（敏感令牌仅存 SHA-256 摘要）。
pub struct Flow {
    pub id: String,
    pub state_hash: String,
    pub flow_key_hash: String,
    pub pkce_verifier: String,
}

/// 经 GitHub API 验证后的最小身份标识。
pub struct Identity {
    pub id: String,
    pub login: String,
}

/// 返回给前端的 GitHub 账号绑定视图。
#[derive(Serialize)]
pub struct Link {
    pub github_user_id: String,
    pub github_login: String,
    pub linked_at: String,
}

/// 提交给存储层执行的 GitHub OAuth 状态机操作指令。
pub enum Operation {
    /// 检查数据库相关表与迁移账本是否就绪。
    Ready,
    /// 创建登录（`session` 为 `None`）或绑定（`session` 为 `Some`）流程。
    Begin {
        flow: Flow,
        session: Option<TokenClaims>,
    },
    /// 回调阶段按 `state_hash` 原子认领待处理流程并提取 PKCE verifier。
    Claim {
        state_hash: String,
    },
    /// 将上游校验得到的 GitHub 身份或失败状态写回流程记录。
    Record {
        flow_id: String,
        identity: Option<Identity>,
    },
    /// 客户端轮询完成接口，按 `flow_id` 与 `flow_key_hash` 尝试消费流程。
    Complete {
        flow_id: String,
        flow_key_hash: String,
        session: Option<TokenClaims>,
    },
    /// 查询指定用户的 GitHub 绑定状态。
    Read(u64),
    /// 解除当前已认证会话对应用户的 GitHub 绑定。
    Remove(TokenClaims),
}

/// 存储层执行 `Operation` 后返回的状态机结果枚举。
pub enum Outcome {
    Ready,
    Unavailable,
    Begun,
    Claimed {
        flow_id: String,
        pkce_verifier: String,
    },
    Recorded,
    Pending,
    Login(u64),
    Link(Option<Link>),
    Linked(Link),
    Removed,
    Invalid,
    Missing,
    Conflict,
}

/// 构建 GitHub OAuth 登录、回调与绑定管理的 Axum 子路由。
pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route("/api/v2/auth/oauth/github/login/flows", post(begin_login))
        .route(
            "/api/v2/auth/oauth/github/login/flows/{flow_id}/complete",
            post(complete_login),
        )
        // 显式拒绝回调路由的 HEAD 请求，防止浏览器预检或代理探测干扰一次性 state 语义。
        .route(
            CALLBACK,
            get(callback).head(|| async { StatusCode::METHOD_NOT_ALLOWED }),
        )
        .route("/api/v2/users/me/oauth/github/flows", post(begin_link))
        .route(
            "/api/v2/users/me/oauth/github/flows/{flow_id}/complete",
            post(complete_link),
        )
        .route(
            "/api/v2/users/me/oauth/github",
            get(read_link).delete(remove_link),
        )
}

/// 构造标准 V2 成功 JSON 响应。
fn success(data: Value) -> Response {
    Json(V2Response::ok(data)).into_response()
}

/// 返回参数格式非法（400）错误。
fn invalid_input() -> ApiError {
    ApiError::bad_request("GitHub 授权参数无效")
}
/// 返回流程无效/过期/未授权（401）错误。
fn invalid_flow() -> ApiError {
    ApiError::unauthorized(BAD_FLOW)
}
/// 返回服务端内部错误（500）。
fn internal() -> ApiError {
    ApiError::server_error("服务器内部错误")
}
/// 返回 GitHub OAuth 功能未配置或数据库未就绪（503）错误。
fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        50301,
        "GitHub 授权暂不可用",
    )
}

/// 双重就绪门禁：同时要求服务端已注入 `GithubOAuth` 配置且数据库 Schema 检查通过。
async fn ready(
    state: &NativeState,
    extension: Option<Extension<GithubOAuth>>,
) -> Result<GithubOAuth, ApiError> {
    let Extension(engine) = extension.ok_or_else(unavailable)?;
    match state.repository.github_oauth(Operation::Ready).await {
        Ok(Outcome::Ready) => Ok(engine),
        _ => Err(unavailable()),
    }
}

/// 通过仓储层执行 GitHub OAuth 存储操作，并将底层存储异常统一折叠为 500 错误。
async fn run(state: &NativeState, operation: Operation) -> Result<Outcome, ApiError> {
    state
        .repository
        .github_oauth(operation)
        .await
        .map_err(|_| internal())
}

/// 计算敏感令牌的十六进制 SHA-256 摘要，用于数据库索引与防明文泄露。
fn digest(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// 使用操作系统 CSPRNG 生成无填充 Base64URL 随机令牌。
fn nonce() -> Result<String, ApiError> {
    let mut bytes = vec![0; spec().nonce_bytes];
    getrandom::fill(&mut bytes).map_err(|_| internal())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// 校验外部传入令牌是否为严格规范编码的 `nonce_bytes` 长度 Base64URL 字符串，拒绝非规范尾位或长度畸形输入。
fn valid_nonce(text: &str) -> bool {
    text.len() == (spec().nonce_bytes * 4).div_ceil(3)
        && URL_SAFE_NO_PAD.decode(text).is_ok_and(|bytes| {
            bytes.len() == spec().nonce_bytes && URL_SAFE_NO_PAD.encode(bytes) == text
        })
}

/// 处理匿名 GitHub 登录流程发起请求（`POST /api/v2/auth/oauth/github/login/flows`）。
async fn begin_login(
    State(state): State<NativeState>,
    extension: Option<Extension<GithubOAuth>>,
) -> Result<Response, ApiError> {
    begin(&state, ready(&state, extension).await?, None).await
}

/// 处理已登录用户的 GitHub 账号绑定流程发起请求（`POST /api/v2/users/me/oauth/github/flows`）。
async fn begin_link(
    State(state): State<NativeState>,
    extension: Option<Extension<GithubOAuth>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    // 发起绑定前先验证访问令牌并解析会话归属，确保流程绑定到当前活跃会话。
    let session = access_claims(&state, &headers).await?;
    begin(&state, ready(&state, extension).await?, Some(session)).await
}

/// 统一的流程创建实现：签发四组独立随机凭据，落库摘要后将 `flow_key` 与授权地址返回调用方。
async fn begin(
    state: &NativeState,
    engine: GithubOAuth,
    session: Option<TokenClaims>,
) -> Result<Response, ApiError> {
    let flow_id = nonce()?;
    let flow_key = nonce()?;
    let state_token = nonce()?;
    let pkce_verifier = nonce()?;
    let authorization_url = engine.authorization_url(&state_token, &pkce_verifier);
    // 数据库仅存 state 与 flow_key 的 SHA-256 哈希，避免脱库时伪造回调或劫持完成接口。
    let flow = Flow {
        id: flow_id.clone(),
        state_hash: digest(&state_token),
        flow_key_hash: digest(&flow_key),
        pkce_verifier,
    };
    match run(state, Operation::Begin { flow, session }).await? {
        Outcome::Begun => Ok(success(json!({
            "flow_id":flow_id,"flow_key":flow_key,
            "authorization_url":authorization_url.as_str(),"expires_in":spec().ttl_seconds,
        }))),
        Outcome::Invalid => Err(invalid_flow()),
        _ => Err(internal()),
    }
}

/// GitHub OAuth 浏览器回调查询参数。
#[derive(Deserialize)]
struct CallbackQuery {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

/// 处理 GitHub 浏览器回调请求，始终返回固定引导页 HTML 并附加严格防缓存、防来源泄露与防点击劫持安全响应头。
async fn callback(
    State(state): State<NativeState>,
    extension: Option<Extension<GithubOAuth>>,
    uri: Uri,
) -> Response {
    let status = callback_status(&state, extension, uri).await;
    let mut response = (status, Html(HTML)).into_response();
    response.headers_mut().extend([
        (CACHE_CONTROL, HeaderValue::from_static("private, no-store")),
        (REFERRER_POLICY, HeaderValue::from_static("no-referrer")),
        (X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")),
        (
            CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; base-uri 'none'; frame-ancestors 'none'"),
        ),
    ]);
    response
}

/// 执行回调核心状态机：参数与长度校验 -> 原子认领流程 -> 上游换票核验 -> 落库结果，并映射为 HTTP 状态码。
async fn callback_status(
    state: &NativeState,
    extension: Option<Extension<GithubOAuth>>,
    uri: Uri,
) -> StatusCode {
    // 限制 query 总长上限（8 KiB），防止超长查询串触发反序列化开销攻击。
    if uri.query().is_some_and(|query| query.len() > 8_192) {
        return StatusCode::BAD_REQUEST;
    }
    let Ok(Query(query)) = Query::<CallbackQuery>::try_from_uri(&uri) else {
        return StatusCode::BAD_REQUEST;
    };
    // GitHub 回调要么携带非空 error，要么携带合法格式的授权码 code（1..=512 位 ASCII 字母数字与 _/-）。
    let valid_result = match &query.error {
        Some(error) => !error.is_empty(),
        None => query.code.as_ref().is_some_and(|code| {
            (1..=512).contains(&code.len())
                && code
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        }),
    };
    if !valid_nonce(&query.state) || !valid_result {
        return StatusCode::BAD_REQUEST;
    }
    let Ok(engine) = ready(state, extension).await else {
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    // 先在数据库原子认领 state，避免并发重复回调同时向 GitHub 换票。
    let (flow_id, pkce_verifier) = match run(
        state,
        Operation::Claim {
            state_hash: digest(&query.state),
        },
    )
    .await
    {
        Ok(Outcome::Claimed {
            flow_id,
            pkce_verifier,
        }) => (flow_id, pkce_verifier),
        Ok(Outcome::Invalid) => return StatusCode::UNAUTHORIZED,
        _ => return StatusCode::SERVICE_UNAVAILABLE,
    };
    // 仅在无 error 且存在 code 时请求 GitHub 换票与资料接口；否则记为授权失败以收敛流程状态。
    let identity = match (query.code, query.error) {
        (Some(code), None) => engine.verify(&code, &pkce_verifier).await,
        _ => None,
    };
    let verified = identity.is_some();
    match run(state, Operation::Record { flow_id, identity }).await {
        Ok(Outcome::Recorded) if verified => StatusCode::OK,
        Ok(Outcome::Recorded | Outcome::Invalid) => StatusCode::UNAUTHORIZED,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

/// 完成 GitHub 登录接口的请求体，严禁未知字段。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoginFinish {
    flow_key: String,
    #[serde(default)]
    remember_me: bool,
}

/// 完成 GitHub 绑定接口的请求体，严禁未知字段。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkFinish {
    flow_key: String,
}

/// 读取并解析完成接口 JSON 请求体，硬限制 4 KiB 防超大载荷。
async fn body<T: DeserializeOwned>(body: Body) -> Result<T, ApiError> {
    let bytes = to_bytes(body, 4_096).await.map_err(|_| invalid_input())?;
    serde_json::from_slice(&bytes).map_err(|_| invalid_input())
}

/// 校验 `flow_id`/`flow_key` 格式及服务就绪态后，提交 `Operation::Complete` 尝试消费流程。
async fn complete(
    state: &NativeState,
    extension: Option<Extension<GithubOAuth>>,
    flow_id: String,
    flow_key: String,
    session: Option<TokenClaims>,
) -> Result<Outcome, ApiError> {
    if !valid_nonce(&flow_id) || !valid_nonce(&flow_key) {
        return Err(invalid_input());
    }
    ready(state, extension).await?;
    run(
        state,
        Operation::Complete {
            flow_id,
            flow_key_hash: digest(&flow_key),
            session,
        },
    )
    .await
}

/// 处理登录流程轮询与完成请求：若尚未回调返回 `pending`，已验明身份则进入统一主登录收尾逻辑。
async fn complete_login(
    State(state): State<NativeState>,
    extension: Option<Extension<GithubOAuth>>,
    Path(flow_id): Path<String>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, payload) = request.into_parts();
    let LoginFinish {
        flow_key,
        remember_me,
    } = body(payload).await?;
    let user = match complete(&state, extension, flow_id, flow_key, None).await? {
        Outcome::Login(user) => user,
        Outcome::Pending => return Ok(success(json!({"status":"pending"}))),
        Outcome::Invalid => return Err(invalid_flow()),
        _ => return Err(internal()),
    };
    let account = state
        .repository
        .login_account_by_id(user)
        .await
        .map_err(|_| internal())?
        .ok_or_else(invalid_flow)?;
    let name = account.username.clone();
    // 复用统一的主登录收尾路径，自动兼容账号封禁校验、2FA 挑战、受信设备免验及异地提醒。
    finish_primary_login(
        &state,
        parts,
        account,
        &name,
        remember_me,
        BAD_FLOW,
        LoginResponse::GitHub,
    )
    .await
}

/// 处理已登录用户的 GitHub 账号绑定轮询与完成请求。
async fn complete_link(
    State(state): State<NativeState>,
    extension: Option<Extension<GithubOAuth>>,
    Path(flow_id): Path<String>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, payload) = request.into_parts();
    let session = access_claims(&state, &parts.headers).await?;
    let LinkFinish { flow_key } = body(payload).await?;
    match complete(&state, extension, flow_id, flow_key, Some(session)).await? {
        Outcome::Linked(link) => Ok(success(json!({"status":"completed","link":link}))),
        Outcome::Pending => Ok(success(json!({"status":"pending"}))),
        Outcome::Invalid => Err(invalid_flow()),
        Outcome::Conflict => Err(ApiError::conflict("GitHub 账号绑定冲突")),
        _ => Err(internal()),
    }
}

/// 查询当前已认证用户的 GitHub 账号绑定信息。
async fn read_link(
    State(state): State<NativeState>,
    extension: Option<Extension<GithubOAuth>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let session = access_claims(&state, &headers).await?;
    ready(&state, extension).await?;
    match run(&state, Operation::Read(session.user_id)).await? {
        Outcome::Link(link) => Ok(success(json!({"link":link}))),
        _ => Err(internal()),
    }
}

/// 解除当前已认证用户的 GitHub 账号绑定；若为唯一登录方式则返回 409 冲突以防账号失锁。
async fn remove_link(
    State(state): State<NativeState>,
    extension: Option<Extension<GithubOAuth>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let session = access_claims(&state, &headers).await?;
    ready(&state, extension).await?;
    match run(&state, Operation::Remove(session)).await? {
        Outcome::Removed => Ok(success(Value::Null)),
        Outcome::Invalid => Err(invalid_flow()),
        Outcome::Missing => Err(ApiError::not_found("GitHub 绑定不存在")),
        Outcome::Conflict => Err(ApiError::conflict("至少保留一种登录方式")),
        _ => Err(internal()),
    }
}
