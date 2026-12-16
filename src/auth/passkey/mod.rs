//! Native WebAuthn endpoints. Challenge state is only serialized to Oracle.
// Passkey / WebAuthn 认证子模块入口：负责路由注册、契约加载、请求解析以及与密码学引擎和存储层的编排。
// 核心流程：
// 1. 注册（已登录）：拉取账号与已绑凭据 -> 生成 challenge 并落库 -> 原子消费 challenge -> 验签并入库。
// 2. 登录（无用户名可发现）：生成 challenge 并落库 -> 原子消费 challenge -> 验签更新计数 -> 复用主登录签发会话。
// 3. 凭据管理：查询当前用户 Passkey 列表与删除指定凭据（存储层保障不可删光全部登录方式）。
// 关键不变量：所有挑战状态仅持久化在 Oracle 并在验证前原子消费，不在进程内存留存状态。
mod crypto;
mod store;
#[cfg(test)]
mod tests;

pub use crypto::PasskeyEngine;
pub(crate) use store::execute;

use crate::{
    auth::{
        login::{finish_primary_login, LoginResponse},
        login_methods::access_claims as active_claims,
        sessions::NativeState,
        TokenClaims,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{HeaderMap, Request, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::OnceLock;
use webauthn_rs::prelude::{
    Credential, DiscoverableAuthentication, PublicKeyCredential, RegisterPublicKeyCredential,
    Webauthn,
};

/// 统一的 Passkey 认证/验证失败提示，避免向外部暴露细粒度密码学或状态错误。
const PROOF_INVALID: &str = "Passkey 验证失败";

/// 与 `contracts/requirements/passkey-auth.json` 同步的运行时安全契约配置。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    ttl_seconds: i64,
    timeout_ms: u64,
    max_payload_bytes: usize,
    max_label_chars: usize,
    algorithm: i64,
    challenge_id_bytes: usize,
    max_credential_id_bytes: usize,
    password_hash_pattern: String,
    sql: Sql,
}

/// 契约中定义的 Oracle 命名 SQL 模板集合，确保多语言后端共享同一 SQL 语义。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sql {
    owner: String,
    lock_owner: String,
    credential_list: String,
    credential_read: String,
    credential_insert: String,
    credential_use: String,
    credential_delete: String,
    challenge_prune: String,
    challenge_insert: String,
    challenge_lock: String,
    challenge_delete: String,
}

/// 惰性反序列化并全局缓存编译期嵌入的 Passkey 契约配置。
fn spec() -> &'static Contract {
    static SPEC: OnceLock<Contract> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../contracts/requirements/passkey-auth.json"
        ))
        .expect("synchronized Passkey contract")
    })
}

/// 暴露契约中的有效密码哈希校验模式，供登录方式判定模块复用。
pub(super) fn password_hash_pattern() -> &'static str {
    &spec().password_hash_pattern
}

/// 暴露契约中的活跃账号行锁 SQL，供同级认证事务模块复用。
pub(super) fn active_owner_sql() -> &'static str {
    &spec().sql.lock_owner
}

/// 返回给前端展示的单条 Passkey 凭据元数据视图。
#[derive(Serialize)]
pub struct CredentialView {
    pub credential_id: String,
    pub label: String,
    pub created_at: String,
    pub last_used_at: Option<String>,
}

/// 持久化到 Oracle 挑战表的挑战值与序列化的 `webauthn_rs` 内部状态。
pub struct StoredProof {
    pub challenge: String,
    pub engine_state: String,
}

/// 路由层发往同步 Oracle 仓储层执行的 Passkey 领域命令。
pub enum Operation {
    /// 检查 Passkey 所需的 Oracle Schema 是否满足契约。
    Ready,
    /// 查询待注册用户的基础身份信息及已登记凭据列表（用于 excludeCredentials）。
    Owner(u64),
    /// 列出指定用户已登记的全部 Passkey 视图。
    List(u64),
    /// 写入一条新的注册或登录挑战记录；`session` 为 `Some` 表示注册，`None` 表示登录。
    Begin {
        id: String,
        session: Option<TokenClaims>,
        proof: StoredProof,
    },
    /// 原子锁定并消费指定挑战记录，返回 `StoredProof`。
    Take {
        id: String,
        owner: Option<(u64, String)>,
    },
    /// 在核验账号与活跃会话后持久化新注册的 Passkey 凭据。
    Add {
        session: TokenClaims,
        credential: Credential,
        label: String,
    },
    /// 结合数据库公钥完成可发现登录验签，并更新签名计数器与备份状态。
    Use {
        id: String,
        user: u64,
        engine: Webauthn,
        state: DiscoverableAuthentication,
        proof: PublicKeyCredential,
    },
    /// 在确保账号至少保留一种其他登录方式的前提下删除指定 Passkey。
    Delete {
        id: String,
        session: TokenClaims,
    },
}

/// Oracle 仓储层执行 `Operation` 后返回的业务结果枚举。
pub enum Outcome {
    Ready,
    Unavailable,
    Owner {
        username: String,
        display_name: String,
        excluded: Vec<Vec<u8>>,
    },
    List(Vec<CredentialView>),
    Begun,
    Taken(StoredProof),
    Added(CredentialView),
    Used,
    Removed,
    Invalid,
    Missing,
    Conflict,
}

/// 构建 Passkey 相关的 6 个 v2 API 路由（注册选项/验证、登录选项/验证、凭据列表/删除）。
pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route(
            "/api/v2/auth/passkeys/registration/options",
            post(register_options),
        )
        .route(
            "/api/v2/auth/passkeys/registration/verification",
            post(register_verify),
        )
        .route(
            "/api/v2/auth/passkeys/authentication/options",
            post(login_options),
        )
        .route(
            "/api/v2/auth/passkeys/authentication/verification",
            post(login_verify),
        )
        .route("/api/v2/users/me/passkeys", get(list))
        .route("/api/v2/users/me/passkeys/{credential_id}", delete(remove))
}

/// 包装成功响应为统一的 V2 JSON 信封。
fn response(data: Value) -> Response {
    Json(V2Response::ok(data)).into_response()
}

/// 构造统一的 401 Passkey 验证失败错误。
fn invalid_proof() -> ApiError {
    ApiError::unauthorized(PROOF_INVALID)
}

/// 构造统一的 400 参数非法错误。
fn invalid_input() -> ApiError {
    ApiError::bad_request("Passkey 参数无效")
}

/// 构造 503（业务码 50301）Passkey 服务不可用错误（未配置引擎或 Schema 未就绪）。
fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        50301,
        "Passkey 服务暂不可用",
    )
}

/// 构造统一的 500 内部错误响应。
fn internal() -> ApiError {
    ApiError::server_error("服务器内部错误")
}

/// 校验 Passkey 功能是否可用：需同时满足已注入 `PasskeyEngine` 且 Oracle Schema 通过就绪检查。
async fn engine(
    state: &NativeState,
    extension: Option<Extension<PasskeyEngine>>,
) -> Result<PasskeyEngine, ApiError> {
    let Extension(engine) = extension.ok_or_else(unavailable)?;
    match state.repository.passkey(Operation::Ready).await {
        Ok(Outcome::Ready) => Ok(engine),
        _ => Err(unavailable()),
    }
}

/// 调度仓储层执行 Passkey 操作，并将底层存储异常统一折叠为 500 错误。
async fn run(state: &NativeState, operation: Operation) -> Result<Outcome, ApiError> {
    state
        .repository
        .passkey(operation)
        .await
        .map_err(|_| internal())
}

/// `POST /api/v2/auth/passkeys/registration/options`：为已登录且活跃的账号签发注册挑战。
async fn register_options(
    State(state): State<NativeState>,
    extension: Option<Extension<PasskeyEngine>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let claims = active_claims(&state, &headers).await?;
    let engine = engine(&state, extension).await?;
    // 拉取用户展示信息及已有凭据列表；若账号已停用或不存在则拒绝签发注册挑战。
    let (username, display_name, excluded) =
        match run(&state, Operation::Owner(claims.user_id)).await? {
            Outcome::Owner {
                username,
                display_name,
                excluded,
            } => (username, display_name, excluded),
            Outcome::Invalid => return Err(ApiError::forbidden("账号不可用")),
            _ => return Err(internal()),
        };
    let (options, proof) = engine
        .register_options(claims.user_id, &username, &display_name, excluded)
        .map_err(|_| internal())?;
    begin(
        &state,
        Some(claims),
        &options.public_key.challenge,
        &proof,
        &options.public_key,
    )
    .await
}

/// `POST /api/v2/auth/passkeys/authentication/options`：签发无用户名可发现登录挑战。
async fn login_options(
    State(state): State<NativeState>,
    extension: Option<Extension<PasskeyEngine>>,
) -> Result<Response, ApiError> {
    let engine = engine(&state, extension).await?;
    let (options, proof) = engine
        .webauthn
        .start_discoverable_authentication()
        .map_err(|_| internal())?;
    begin(
        &state,
        None,
        &options.public_key.challenge,
        &proof,
        &options.public_key,
    )
    .await
}

/// 生成高熵 `challenge_id`、序列化引擎状态并持久化到 Oracle，成功后向客户端返回挑战与公开选项。
async fn begin(
    state: &NativeState,
    session: Option<TokenClaims>,
    challenge: &[u8],
    proof: &impl Serialize,
    options: &impl Serialize,
) -> Result<Response, ApiError> {
    let mut random = vec![0; spec().challenge_id_bytes];
    getrandom::fill(&mut random).map_err(|_| internal())?;
    let id = encode(&random);
    let engine_state = serde_json::to_string(proof).map_err(|_| internal())?;
    // 限制序列化体积不超过 4000 字节，匹配 Oracle VARCHAR2(4000) 列容量上限。
    if engine_state.len() > 4_000 {
        return Err(internal());
    }
    let proof = StoredProof {
        challenge: encode(challenge),
        engine_state,
    };
    match run(
        state,
        Operation::Begin {
            id: id.clone(),
            session,
            proof,
        },
    )
    .await?
    {
        Outcome::Begun => Ok(response(json!({"challenge_id": id, "options": options}))),
        Outcome::Invalid => Err(invalid_proof()),
        _ => Err(internal()),
    }
}

/// 注册验证请求体；启用 `deny_unknown_fields` 严格拒绝契约外的多余字段。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registration {
    challenge_id: String,
    credential: Value,
    #[serde(default)]
    label: String,
}

/// 登录验证请求体；启用 `deny_unknown_fields` 严格校验输入结构。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Authentication {
    challenge_id: String,
    credential: Value,
    #[serde(default)]
    remember_me: bool,
}

/// 在契约 `max_payload_bytes` 上限内读取并反序列化 JSON 请求体。
async fn parse<T: DeserializeOwned>(body: Body) -> Result<T, ApiError> {
    let bytes = to_bytes(body, spec().max_payload_bytes)
        .await
        .map_err(|_| invalid_input())?;
    serde_json::from_slice(&bytes).map_err(|_| invalid_input())
}

/// 在消费数据库挑战之前对客户端 `credential` JSON 做快速结构校验，避免恶意畸形包消耗合法挑战。
fn validate_credential_input(credential: &Value) -> Result<(), ApiError> {
    let id = credential
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(invalid_input)?;
    if decode_credential_id(id).is_none()
        || credential["rawId"].as_str() != Some(id)
        || credential["type"].as_str() != Some("public-key")
        || !credential["response"].is_object()
    {
        return Err(invalid_input());
    }
    Ok(())
}

/// 校验 `challenge_id` 精确字节长度并原子取出（同时删除）对应的一次性挑战状态。
async fn take(
    state: &NativeState,
    id: String,
    session: Option<&TokenClaims>,
) -> Result<StoredProof, ApiError> {
    decode_exact(&id, spec().challenge_id_bytes).ok_or_else(invalid_input)?;
    let owner = session.map(|claims| (claims.user_id, claims.session_id.clone()));
    match run(state, Operation::Take { id, owner }).await? {
        Outcome::Taken(proof) => Ok(proof),
        Outcome::Invalid => Err(invalid_proof()),
        _ => Err(internal()),
    }
}

/// `POST /api/v2/auth/passkeys/registration/verification`：核验注册证明并绑定新 Passkey。
async fn register_verify(
    State(state): State<NativeState>,
    extension: Option<Extension<PasskeyEngine>>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let claims = active_claims(&state, &parts.headers).await?;
    let engine = engine(&state, extension).await?;
    let Registration {
        challenge_id,
        credential,
        label,
    } = parse(body).await?;
    validate_credential_input(&credential)?;
    // 空白标签回退为默认名称 `"Passkey"`，并按 Unicode 字符数校验长度上限。
    let label = label.trim();
    let label = if label.is_empty() { "Passkey" } else { label };
    if label.chars().count() > spec().max_label_chars {
        return Err(invalid_input());
    }
    // 先绑定当前 user_id 与 session_id 原子消费挑战，再进行密码学验签与入库。
    let proof = take(&state, challenge_id, Some(&claims)).await?;
    let supplied: RegisterPublicKeyCredential =
        serde_json::from_value(credential).map_err(|_| invalid_proof())?;
    let credential = engine.registration_proof(supplied, proof)?;
    match run(
        &state,
        Operation::Add {
            session: claims,
            credential,
            label: label.into(),
        },
    )
    .await?
    {
        Outcome::Added(credential) => Ok(response(json!({ "credential": credential }))),
        Outcome::Conflict => Err(ApiError::conflict("Passkey 已登记")),
        Outcome::Invalid => Err(invalid_proof()),
        _ => Err(internal()),
    }
}

/// `POST /api/v2/auth/passkeys/authentication/verification`：核验可发现登录断言并签发主登录会话。
async fn login_verify(
    State(state): State<NativeState>,
    extension: Option<Extension<PasskeyEngine>>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let engine = engine(&state, extension).await?;
    let Authentication {
        challenge_id,
        credential,
        remember_me,
    } = parse(body).await?;
    validate_credential_input(&credential)?;
    // 1. 消费无属主的登录挑战，并从断言中解析出凭据 ID、用户 ID 及状态。
    let challenge = take(&state, challenge_id, None).await?;
    let proof: PublicKeyCredential =
        serde_json::from_value(credential).map_err(|_| invalid_proof())?;
    let (id, user, proof_state) = engine.authentication_proof(&proof, challenge)?;
    // 2. 在数据库事务内结合已存公钥完成验签并推进签名计数器。
    let outcome = run(
        &state,
        Operation::Use {
            id,
            user,
            engine: engine.webauthn,
            state: proof_state,
            proof,
        },
    )
    .await?;
    match outcome {
        Outcome::Used => {}
        Outcome::Invalid => return Err(invalid_proof()),
        _ => return Err(internal()),
    }
    // 3. 回查用户账号并复用主登录完成流程（支持 remember_me 与统一会话/Cookie 签发）。
    let account = state
        .repository
        .login_account_by_id(user)
        .await
        .map_err(|_| internal())?
        .ok_or_else(invalid_proof)?;
    let account_name = account.username.clone();
    finish_primary_login(
        &state,
        parts,
        account,
        &account_name,
        remember_me,
        PROOF_INVALID,
        LoginResponse::Direct,
    )
    .await
}

/// `GET /api/v2/users/me/passkeys`：返回当前登录用户已登记的所有 Passkey 列表。
async fn list(
    State(state): State<NativeState>,
    extension: Option<Extension<PasskeyEngine>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let claims = active_claims(&state, &headers).await?;
    engine(&state, extension).await?;
    match run(&state, Operation::List(claims.user_id)).await? {
        Outcome::List(credentials) => Ok(response(json!({ "credentials": credentials }))),
        _ => Err(internal()),
    }
}

/// `DELETE /api/v2/users/me/passkeys/{credential_id}`：删除当前用户指定的 Passkey 凭据。
/// 若这是用户最后一种登录方式，存储层返回 `Conflict`，接口返回 409 防止账号锁死。
async fn remove(
    State(state): State<NativeState>,
    extension: Option<Extension<PasskeyEngine>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let session = active_claims(&state, &headers).await?;
    engine(&state, extension).await?;
    decode_credential_id(&id).ok_or_else(invalid_input)?;
    match run(&state, Operation::Delete { id, session }).await? {
        Outcome::Removed => Ok(response(Value::Null)),
        Outcome::Invalid => Err(invalid_proof()),
        Outcome::Missing => Err(ApiError::not_found("Passkey 不存在")),
        Outcome::Conflict => Err(ApiError::conflict("至少保留一种登录方式")),
        _ => Err(internal()),
    }
}

/// 将原始字节编码为无填充的 URL 安全 Base64 字符串。
fn encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// 严格解码无填充 Base64URL 字符串：要求解码后精确等于 `expected` 字节，且重新编码后与输入逐字一致（拒绝非规范尾部比特）。
fn decode_exact(text: &str, expected: usize) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(text)
        .ok()
        .filter(|bytes| bytes.len() == expected && encode(bytes) == text)
}

/// 严格校验并解码凭据 ID：先按 Base64 膨胀上界做快速长度截断，再验证非空、不超过契约字节上限且满足规范往返编码。
fn decode_credential_id(text: &str) -> Option<Vec<u8>> {
    if text.len() > (spec().max_credential_id_bytes * 4).div_ceil(3) {
        return None;
    }
    URL_SAFE_NO_PAD.decode(text).ok().filter(|bytes| {
        (1..=spec().max_credential_id_bytes).contains(&bytes.len()) && encode(bytes) == text
    })
}
