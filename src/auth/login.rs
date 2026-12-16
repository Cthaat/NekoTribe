//! Native password login and two-factor continuation.
// 文件职责：实现原生密码登录、统一主登录收尾（同时服务 GitHub OAuth）、2FA TOTP/恢复码挑战续期、受信设备免验、双令牌签发及安全告警。
// 核心流程：login 校验账号密码 -> finish_primary_login 检查 2FA 状态（命中受信设备 Cookie 则免验直签，否则签发 5 分钟挑战）-> complete_challenge 核验设备指纹与 TOTP/恢复码 -> issue_session 原子落库会话、下发 Cookie 并异步投递异地/新设备提醒。
// 上下游交互：上游承接密码登录、2FA 完成路由及 github_oauth::complete_login；下游通过 NativeState 访问 session_repository（内部由 login_write 加锁写入）、TokenCodec、StorageUrlPolicy、OtpMailer 与通知发布器。
// 关键不变量：bcrypt 验密与恢复码校验均在 spawn_blocking 执行防阻塞异步线程；TOTP 比较采用恒定时间 ct_eq；受信设备 Cookie 仅传明文 proof、数据库仅存 SHA-256 摘要。
use crate::{
    auth::{
        sessions::{named_cookie, NativeState},
        IssuedToken, TokenKind,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit,
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{HeaderMap, HeaderValue, Request},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// 登录安全告警通知与邮件的统一标题。
pub(crate) const LOGIN_ALERT_TITLE: &str = "登录安全提醒";
/// 2FA“记住此设备”持久化 Cookie 名称。
const TRUSTED_DEVICE_COOKIE: &str = "nekotribe_trusted_device";
/// 受信设备免验有效期（30 天，单位秒）。
const TRUSTED_DEVICE_SECONDS: u64 = 30 * 24 * 60 * 60;

/// 将明文受信设备 proof 规范哈希为带版本前缀 `td1_` 的存储键，避免数据库保存明文凭据。
fn trusted_device_digest(proof: &str) -> String {
    format!("td1_{}", hex::encode(Sha256::digest(proof.as_bytes())))
}

/// 从请求头提取并校验受信设备 Cookie 格式（`td1_` + 64 位小写十六进制），合法则返回其哈希存储键。
fn trusted_device_key(headers: &HeaderMap) -> Option<String> {
    let proof = named_cookie(headers, TRUSTED_DEVICE_COOKIE)?;
    let hex = proof.strip_prefix("td1_")?;
    if hex.len() != 64 || !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    Some(trusted_device_digest(&proof))
}

/// 仓储落库登录安全告警后返回的待投递信息（目标邮箱、提醒文案及站内通知 ID）。
#[derive(Default)]
pub struct LoginAlertDelivery {
    pub email: Option<String>,
    pub message: String,
    pub notification_id: Option<u64>,
}

/// 在用户锁内采样的历史登录快照，用于判定本次登录是否属于新设备或异地。
#[derive(Default)]
pub struct LoginHistory {
    pub known_device: bool,
    pub previous_ip: Option<String>,
}

/// 规范化 IP 到地区标识的只读映射表，用于异地登录判定。
type RegionMap = std::collections::HashMap<std::net::IpAddr, String>;
/// 惰性从环境变量 `NEKO_LOGIN_REGION_MAP` 加载 IP-地区映射并将 IP 转为规范形式（去除 IPv4-mapped 差异）。
static REGIONS: std::sync::LazyLock<RegionMap> = std::sync::LazyLock::new(|| {
    std::env::var("NEKO_LOGIN_REGION_MAP")
        .ok()
        .and_then(|json| serde_json::from_str::<RegionMap>(&json).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|(ip, region)| (ip.to_canonical(), region))
        .collect()
});

// 基于历史登录快照与地区映射表推导登录安全提醒原因。
impl LoginHistory {
    /// 结合设备指纹是否曾出现与上次/本次 IP 所属地区是否变化，返回对应提醒原因；无异常返回 `None`。
    fn alert(&self, current: &str, regions: &RegionMap) -> Option<&'static str> {
        let region = |ip: &str| {
            regions
                .get(&ip.parse::<std::net::IpAddr>().ok()?.to_canonical())
                .filter(|id| !id.trim().is_empty())
        };
        // 仅当历史 IP 与当前 IP 均能解析出非空地区且二者不同时，才判定为异地登录。
        let changed = self
            .previous_ip
            .as_deref()
            .and_then(region)
            .zip(region(current))
            .is_some_and(|(a, b)| a != b);
        match (!self.known_device, changed) {
            (true, true) => Some("新设备及异地"),
            (true, false) => Some("新设备"),
            (false, true) => Some("异地"),
            (false, false) => None,
        }
    }
}

/// 从数据库读取的登录账号基础信息及当前密码哈希快照。
pub struct LoginAccount {
    pub user_id: u64,
    pub username: String,
    pub password_hash: String,
    pub status: String,
    pub active: bool,
}
/// 登录请求携带的客户端设备元数据（指纹、设备描述、规范化 IP 与 User-Agent）。
#[derive(Clone)]
pub struct LoginDevice {
    pub fingerprint: String,
    pub info: String,
    pub ip: String,
    pub user_agent: String,
}
/// 待落库的 2FA 临时挑战记录，绑定创建时的设备信息与已验证密码哈希。
pub struct LoginChallenge {
    pub id: String,
    pub user_id: u64,
    pub remember: bool,
    pub device: LoginDevice,
    pub expires_at: String,
    pub verified_password_hash: String,
}
/// 待原子写入数据库的登录会话完整载荷，包含可选的受信设备免验键与 2FA 收尾动作。
pub struct LoginSession {
    pub id: String,
    pub user_id: u64,
    pub access_jti: String,
    pub refresh_hash: String,
    pub device: LoginDevice,
    pub access_expires_at: String,
    pub refresh_expires_at: String,
    pub verified_password_hash: String,
    pub trusted_device_key: Option<String>,
    pub factor_completion: Option<FactorCompletion>,
}

/// 2FA 挑战完成时需与会话插入在同一事务中原子提交的附属操作（消耗挑战、复核 2FA 密钥、核销恢复码、登记受信设备）。
pub struct FactorCompletion {
    pub challenge_id: String,
    pub verified_secret: EncryptedSecret,
    pub recovery_code_id: Option<u64>,
    pub remembered_device: Option<RememberedLoginDevice>,
}

/// 2FA 验证通过且用户勾选“记住设备”时待持久化的受信设备记录。
pub struct RememberedLoginDevice {
    pub device: LoginDevice,
    pub expires_at: String,
}

/// 控制 `issue_session` 签发行为的可选扩展项。
#[derive(Default)]
struct LoginSessionOptions {
    trusted_device_key: Option<String>,
    factor_completion: Option<FactorCompletion>,
    response: LoginResponse,
}

/// 区分直连登录与 GitHub OAuth 轮询完成的响应包装格式。
#[derive(Default, Clone, Copy)]
pub(crate) enum LoginResponse {
    #[default]
    Direct,
    GitHub,
}

// 构造不同登录入口所需的统一 V2 JSON 响应壳。
impl LoginResponse {
    /// 将登录载荷包装为标准成功响应；GitHub 模式额外包一层 `{"status":"completed","login":...}`。
    fn build(self, data: Value, message: &str) -> Response {
        let data = match self {
            Self::Direct => data,
            Self::GitHub => json!({"status": "completed", "login": data}),
        };
        Json(V2Response::ok_with_message(data, message)).into_response()
    }
}

/// 后台异步投递登录安全提醒：先写库生成告警，再按需推送站内实时通知并发送提醒邮件；任意下游故障均静默降级不阻断登录。
async fn deliver_login_alert(state: NativeState, session: LoginSession, reason: &'static str) {
    let Ok(delivery) = state.repository.record_login_alert(&session, reason).await else {
        eprintln!("login alert storage unavailable");
        return;
    };
    // 若配置了实时通知发布器且成功生成通知 ID，则读取通知实体推送给在线端。
    if let (Some(id), Some(publisher)) = (delivery.notification_id, &state.notification_publisher) {
        match state
            .repository
            .read_notification(session.user_id, id)
            .await
        {
            Ok(Some(notification)) => {
                let data = serde_json::Map::from_iter([
                    ("notification".into(), notification),
                    ("notification_type".into(), "login_alert".into()),
                ]);
                if publisher
                    .publish(session.user_id, "notification_created", &data)
                    .await
                    .is_err()
                {
                    eprintln!("login alert push unavailable");
                }
            }
            Ok(None) => {}
            Err(_) => eprintln!("login alert push unavailable"),
        }
    }
    // 若账号绑定了可用邮箱，则异步补发安全提醒邮件。
    if let Some(email) = delivery.email {
        if state
            .otp_mailer
            .send_login_alert(
                &email,
                &delivery.message,
                &session.device.ip,
                &session.device.user_agent,
            )
            .await
            .is_err()
        {
            eprintln!("login alert email unavailable");
        }
    }
}
/// 从数据库查回的未过期 2FA 挑战记录。
pub struct ChallengeRow {
    pub user_id: u64,
    pub username: String,
    pub remember: bool,
    pub device: LoginDevice,
    pub verified_password_hash: String,
}
/// AES-256-GCM 加密存储的 2FA TOTP 密钥三元组及启用标志。
#[derive(Clone)]
pub struct EncryptedSecret {
    pub encrypted: String,
    pub iv: String,
    pub tag: String,
    pub enabled: bool,
}
/// 尚未使用的 2FA 恢复码记录（ID 与 bcrypt 哈希）。
pub struct RecoveryCode {
    pub id: u64,
    pub hash: String,
}

/// 将 JSON 标量值按与 JavaScript 兼容的规则转换为字符串（使用 `ryu_js` 保证数字格式化一致，对象/数组/null 视为空串）。
pub(crate) fn scalar(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(value) if value == 0.0 => "0".to_owned(),
            Some(value) => ryu_js::Buffer::new().format(value).to_owned(),
            None => String::new(),
        },
        _ => String::new(),
    }
}
/// 与 ECMAScript `String.prototype.trim()` 语义对齐的去空白函数（不裁剪 U+0085，额外裁剪 BOM U+FEFF）。
pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}
/// 将 Unix 秒时间戳格式化为带毫秒的 UTC RFC 3339 字符串。
fn timestamp(seconds: u64) -> Option<String> {
    chrono::DateTime::from_timestamp(i64::try_from(seconds).ok()?, 0)
        .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
/// 读取非空 UTF-8 请求头值，缺失或为空时回退 `"unknown"`。
fn header(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|h| h.to_str().ok())
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown")
        .to_owned()
}
/// 读取设备相关请求头值（保留显式空字符串，仅缺失或非 UTF-8 时回退 `"unknown"`）。
fn device_header(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("unknown")
        .to_owned()
}
/// 根据 `TRUST_PROXY` 环境变量决定是否信任代理头，并提取规范化客户端 IP。
pub(crate) fn client_ip(headers: &HeaderMap, extensions: &http::Extensions) -> String {
    let trusted = std::env::var("TRUST_PROXY").ok().is_some_and(|v| {
        matches!(
            v.trim().to_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    });
    resolve_ip(headers, extensions, trusted)
}

/// 解析规范化客户端 IP：仅在 `trusted` 为真时取 `x-forwarded-for` 首个合法 IP，否则取直连 `ConnectInfo` 地址。
pub(crate) fn resolve_ip(
    headers: &HeaderMap,
    extensions: &http::Extensions,
    trusted: bool,
) -> String {
    if trusted {
        if let Some(value) = headers
            .get("x-forwarded-for")
            .and_then(|h| h.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(str::trim)
            .and_then(|s| s.parse::<std::net::IpAddr>().ok())
        {
            return value.to_canonical().to_string();
        }
    }
    extensions
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|c| c.0.ip().to_canonical().to_string())
        .unwrap_or_else(|| "unknown".to_owned())
}
/// 返回统一 500 服务端内部错误。
fn server_error() -> ApiError {
    ApiError::server_error("服务器内部错误")
}
/// 解析认证接口请求体为 JSON 对象：支持 JSON 与 `application/x-www-form-urlencoded`（重复键合并为数组），拒绝 `text/*` 与非对象 JSON。
pub(crate) fn request_body(headers: &HeaderMap, bytes: &[u8]) -> Result<Value, ApiError> {
    let content_type = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let bad = || ApiError::bad_request("请求体必须是 JSON 对象");
    if content_type.starts_with("text/") {
        return Err(bad());
    }
    if content_type == "application/x-www-form-urlencoded" {
        let text = std::str::from_utf8(bytes).map_err(|_| bad())?;
        let mut url = reqwest::Url::parse("http://localhost/").map_err(|_| bad())?;
        url.set_query(Some(text));
        let mut result = serde_json::Map::new();
        for (key, value) in url.query_pairs() {
            let key = key.into_owned();
            let value = Value::String(value.into_owned());
            // 复刻表单解析行为：重复键自动提升为 JSON 数组而非覆盖前值。
            if let Some(old) = result.remove(&key) {
                let mut values = match old {
                    Value::Array(v) => v,
                    other => vec![other],
                };
                values.push(value);
                result.insert(key, Value::Array(values));
            } else {
                result.insert(key, value);
            }
        }
        return Ok(Value::Object(result));
    }
    let body: Value = serde_json::from_slice(bytes).map_err(|_| bad())?;
    if body.is_object() {
        Ok(body)
    } else {
        Err(bad())
    }
}

/// 处理原生账号密码登录请求：校验入参、账号激活态及 bcrypt 密码，成功后转入 `finish_primary_login`。
pub(crate) async fn login(
    State(state): State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = request_body(&parts.headers, &bytes)?;
    let account_raw = scalar(body.get("account"));
    let account = js_trim(&account_raw).to_owned();
    if account.is_empty() {
        return Err(ApiError::bad_request("account 不能为空"));
    }
    let password_raw = scalar(body.get("password"));
    let password = js_trim(&password_raw).to_owned();
    if password.is_empty() {
        return Err(ApiError::bad_request("password 不能为空"));
    }
    let account_row = state
        .repository
        .login_account(&account)
        .await
        .map_err(|_| server_error())?
        .ok_or_else(|| ApiError::unauthorized("账号或密码错误"))?;
    if !account_row.active || account_row.status != "active" {
        return Err(ApiError::forbidden("账号不可用"));
    }
    let hash = account_row.password_hash.clone();
    // 将 CPU 密集型 bcrypt 校验卸载至阻塞线程池，避免饿死 Tokio 异步工作线程。
    let matched =
        tokio::task::spawn_blocking(move || bcrypt::verify(password, &hash).unwrap_or(false))
            .await
            .map_err(|_| server_error())?;
    if !matched {
        return Err(ApiError::unauthorized("账号或密码错误"));
    }
    finish_primary_login(
        &state,
        parts,
        account_row,
        &account,
        body.get("remember_me") == Some(&Value::Bool(true)),
        "账号或密码错误",
        LoginResponse::Direct,
    )
    .await
}

/// 统一的主身份验证收尾逻辑（供密码登录与 GitHub OAuth 登录共享）：检查 2FA 要求、受信设备免验或直接签发会话。
pub(crate) async fn finish_primary_login(
    state: &NativeState,
    parts: http::request::Parts,
    account_row: LoginAccount,
    account: &str,
    remember: bool,
    stale_message: &'static str,
    response: LoginResponse,
) -> Result<Response, ApiError> {
    if !account_row.active || account_row.status != "active" {
        return Err(ApiError::forbidden("账号不可用"));
    }
    // 任何主登录都要求 2FA Schema 就绪，确保是否开启 2FA 的判定可靠，不可用时 fail-closed 返回 503。
    state.repository.two_factor_readiness().await.map_err(|_| {
        ApiError::new(
            http::StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    })?;
    let ip = client_ip(&parts.headers, &parts.extensions);
    let headers = parts.headers;
    let device = LoginDevice {
        fingerprint: device_header(&headers, "x-device-fingerprint"),
        info: device_header(&headers, "x-device-info"),
        ip,
        user_agent: header(&headers, "user-agent"),
    };
    let two_factor = state
        .repository
        .login_two_factor(account_row.user_id)
        .await
        .map_err(|_| server_error())?;
    if two_factor {
        // 已开启 2FA 时，若请求携带合法受信设备 Cookie，先尝试在事务内验证该设备并直接签发会话。
        if let Some(key) = trusted_device_key(&headers) {
            if let Some(response) = issue_session(
                state,
                account_row.user_id,
                account_row.username.clone(),
                device.clone(),
                account_row.password_hash.clone(),
                stale_message,
                LoginSessionOptions {
                    trusted_device_key: Some(key),
                    factor_completion: None,
                    response,
                },
            )
            .await?
            {
                return Ok(response);
            }
        }
        // 受信设备缺失或已过期/被撤销时，回退至签发 5 分钟有效的 2FA 挑战记录。
        state.repository.two_factor_readiness().await.map_err(|_| {
            ApiError::new(
                http::StatusCode::SERVICE_UNAVAILABLE,
                50301,
                "服务暂不可用，请稍后重试。",
            )
        })?;
        let now = (state.clock)();
        let expiry =
            timestamp(now.checked_add(300).ok_or_else(server_error)?).ok_or_else(server_error)?;
        let challenge = LoginChallenge {
            id: format!("2fa_{}", uuid::Uuid::new_v4()),
            user_id: account_row.user_id,
            remember,
            device,
            expires_at: expiry.clone(),
            verified_password_hash: account_row.password_hash,
        };
        if !state
            .repository
            .login_challenge(&challenge)
            .await
            .map_err(|_| server_error())?
        {
            return Err(ApiError::unauthorized(stale_message));
        }
        return Ok(response.build(
            json!({"two_factor_required":true,"challenge_id":challenge.id,"account":account,"expires_at":expiry}),
            "two factor required",
        ));
    }
    issue_session(
        state,
        account_row.user_id,
        account_row.username,
        device,
        account_row.password_hash,
        stale_message,
        LoginSessionOptions { response, ..Default::default() },
    )
    .await?
    .ok_or_else(server_error)
}

/// 使用 32 字节密钥对持久化存储的 2FA 密钥执行 AES-256-GCM 认证解密（与 Node 端加密格式互通）。
pub(crate) fn decrypted_secret(key: &[u8; 32], secret: &EncryptedSecret) -> Option<String> {
    let mut ciphertext = STANDARD.decode(&secret.encrypted).ok()?;
    let tag = STANDARD.decode(&secret.tag).ok()?;
    let iv = STANDARD.decode(&secret.iv).ok()?;
    // 仅接受标准 96-bit Nonce 与 128-bit GCM 认证标签。
    if iv.len() != 12 || tag.len() != 16 {
        return None;
    }
    ciphertext.extend(tag);
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let plain = cipher
        .decrypt(
            aes_gcm::Nonce::from_slice(&iv),
            Payload {
                msg: &ciphertext,
                aad: &[],
            },
        )
        .ok()?;
    String::from_utf8(plain).ok()
}
/// 校验 6 位数字 TOTP 验证码：手动解码 Base32 密钥，在 `[-1, 0, +1]` 共 3 个 30 秒步长窗口内用恒定时间比对 HMAC-SHA1 动态码。
pub(crate) fn totp_valid(secret: &str, code: &str, now: u64) -> Result<bool, ApiError> {
    // 非 6 位纯数字直接返回 false（不触发 Base32 报错，便于上游继续尝试恢复码路径）。
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(false);
    }
    let normalized: String = secret
        .trim_end_matches('=')
        .chars()
        .filter(|c| !((c.is_whitespace() && *c != '\u{0085}') || *c == '\u{feff}'))
        .flat_map(char::to_uppercase)
        .collect();
    // 按 RFC 4648 将 Base32 字符流拼接为原始密钥字节。
    let mut key = Vec::new();
    let mut bits = 0u8;
    let mut value = 0u32;
    for ch in normalized.bytes() {
        let index = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'2'..=b'7' => ch - b'2' + 26,
            _ => return Err(ApiError::bad_request("双因素密钥格式错误")),
        };
        value = (value << 5) | u32::from(index);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            key.push((value >> bits) as u8);
        }
    }
    // 允许前后各 1 个 30 秒时间步长的时钟漂移。
    for delta in [-1i64, 0, 1] {
        let counter = (now as i64 / 30 + delta).max(0) as u64;
        let Ok(mut mac) = <Hmac<sha1::Sha1> as Mac>::new_from_slice(&key) else {
            return Err(server_error());
        };
        mac.update(&counter.to_be_bytes());
        let bytes = mac.finalize().into_bytes();
        let offset = (bytes[19] & 15) as usize;
        let n = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) & 0x7fff_ffff;
        let expected = format!("{:06}", n % 1_000_000);
        // 恒定时间比对，避免通过响应耗时推测验证码前缀。
        if bool::from(expected.as_bytes().ct_eq(code.as_bytes())) {
            return Ok(true);
        }
    }
    Ok(false)
}
/// 处理 2FA 挑战完成请求：校验设备指纹绑定、验证 TOTP 或一次性恢复码、可选签发受信设备 Cookie 并原子签发登录会话。
pub(crate) async fn complete_challenge(
    State(state): State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = request_body(&parts.headers, &bytes)?;
    // 兼容路径参数 `/challenges/{id}` 与请求体 `challenge_id` 两种传参方式。
    let path_id = parts
        .uri
        .path()
        .strip_prefix("/api/v2/auth/two-factor/challenges/")
        .unwrap_or_default();
    let id = if path_id.is_empty() {
        js_trim(&scalar(body.get("challenge_id"))).to_owned()
    } else {
        path_id.to_owned()
    };
    if id.is_empty() {
        return Err(ApiError::bad_request("challenge_id 不能为空"));
    }
    let code = js_trim(&scalar(body.get("code"))).to_owned();
    if code.is_empty() {
        return Err(ApiError::bad_request("code 不能为空"));
    }
    state.repository.two_factor_readiness().await.map_err(|_| {
        ApiError::new(
            http::StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    })?;
    let mut row = state
        .repository
        .challenge_lookup(&id)
        .await
        .map_err(|_| server_error())?
        .ok_or_else(expired_challenge)?;
    // 校验发起挑战与完成挑战时的设备指纹一致（与库列宽 200 字符对齐），防止跨设备盗用挑战 ID。
    let stored_fingerprint = if row.device.fingerprint.is_empty() {
        "unknown"
    } else {
        row.device.fingerprint.as_str()
    };
    let fingerprint = header(&parts.headers, "x-device-fingerprint");
    if !stored_fingerprint.chars().eq(fingerprint.chars().take(200)) {
        return Err(expired_challenge());
    }
    state.repository.two_factor_readiness().await.map_err(|_| {
        ApiError::new(
            http::StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    })?;
    let secret = state
        .repository
        .two_factor_secret(row.user_id)
        .await
        .map_err(|_| server_error())?
        .filter(|s| s.enabled)
        .ok_or_else(|| ApiError::unprocessable("双因素认证尚未启用"))?;
    // 规范化用户输入（移除空白与连字符并转大写），同时兼容 TOTP 空格分段与恢复码连字符格式。
    let normalized: String = code
        .chars()
        .filter(|c| !((c.is_whitespace() && *c != '\u{0085}') || *c == '\u{feff}') && *c != '-')
        .flat_map(char::to_uppercase)
        .collect();
    let decoded =
        decrypted_secret(state.codec.two_factor_key(), &secret).ok_or_else(server_error)?;
    let mut valid = totp_valid(&decoded, &normalized, (state.clock)())?;
    let mut recovery_code_id = None;
    // 仅当 TOTP 未通过且输入并非 6 位纯数字时，才遍历未用恢复码逐条进行 bcrypt 校验。
    if !valid && !(normalized.len() == 6 && normalized.bytes().all(|b| b.is_ascii_digit())) {
        for candidate in state
            .repository
            .recovery_codes(row.user_id)
            .await
            .map_err(|_| server_error())?
        {
            let code = normalized.clone();
            let id = candidate.id;
            let matched = tokio::task::spawn_blocking(move || {
                bcrypt::verify(code, &candidate.hash).unwrap_or(false)
            })
            .await
            .map_err(|_| server_error())?;
            if matched {
                valid = true;
                recovery_code_id = Some(id);
                break;
            }
        }
    }
    if !valid {
        return Err(ApiError::unauthorized("双因素验证码错误"));
    }
    // 用户在第一步勾选 remember_me 且设备指纹有效时，签发 32 字节随机 proof 并仅将摘要存入受信设备表。
    let (proof, remembered_device) = if row.remember
        && !row.device.fingerprint.is_empty()
        && row.device.fingerprint != "unknown"
    {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|_| server_error())?;
        let proof = format!("td1_{}", hex::encode(bytes));
        row.device.fingerprint = trusted_device_digest(&proof);
        let expiry = timestamp(
            (state.clock)()
                .checked_add(TRUSTED_DEVICE_SECONDS)
                .ok_or_else(server_error)?,
        )
        .ok_or_else(server_error)?;
        (Some(proof), Some(RememberedLoginDevice { device: row.device, expires_at: expiry }))
    } else {
        (None, None)
    };
    let ip = client_ip(&parts.headers, &parts.extensions);
    let headers = parts.headers;
    let device = LoginDevice {
        fingerprint: device_header(&headers, "x-device-fingerprint"),
        info: device_header(&headers, "x-device-info"),
        ip,
        user_agent: header(&headers, "user-agent"),
    };
    // 通过 factor_completion 将挑战消耗、2FA 密钥一致性复核、恢复码核销与会话创建绑在同一事务中。
    let mut response = issue_session(
        &state,
        row.user_id,
        row.username,
        device,
        row.verified_password_hash,
        "双因素验证已过期，请重新登录",
        LoginSessionOptions {
            trusted_device_key: None,
            response: LoginResponse::Direct,
            factor_completion: Some(FactorCompletion {
                challenge_id: id,
                verified_secret: secret,
                recovery_code_id,
                remembered_device,
            }),
        },
    )
    .await?
    .ok_or_else(server_error)?;
    // 仅在会话与受信设备事务提交成功后，才通过 Set-Cookie 下发明文 proof。
    if let Some(proof) = proof {
        let secure = if state.refresh_policy.cookie_secure {
            "; Secure"
        } else {
            ""
        };
        let cookie = format!("{TRUSTED_DEVICE_COOKIE}={proof}; Max-Age={TRUSTED_DEVICE_SECONDS}; Path=/; HttpOnly; SameSite=Lax{secure}");
        response.headers_mut().append(
            "set-cookie",
            HeaderValue::from_str(&cookie).map_err(|_| server_error())?,
        );
    }
    Ok(response)
}

/// 返回 2FA 挑战不存在、过期或设备不匹配时的统一 401 错误。
fn expired_challenge() -> ApiError {
    ApiError::unauthorized("双因素验证已过期，请重新登录")
}

/// 签发 Access/Refresh JWT 并写入数据库会话、规范化用户头像、设置 HttpOnly Cookie，并在触发风控条件时异步发送登录安全提醒。
/// 当指定了 `trusted_device_key` 但数据库未命中有效受信设备时，返回 `Ok(None)` 通知调用方回退到 2FA 挑战流程。
async fn issue_session(
    state: &NativeState,
    user_id: u64,
    username: String,
    device: LoginDevice,
    verified_password_hash: String,
    stale_message: &'static str,
    options: LoginSessionOptions,
) -> Result<Option<Response>, ApiError> {
    let now = (state.clock)();
    let access_exp = now
        .checked_add(state.refresh_policy.access_seconds)
        .ok_or_else(server_error)?;
    let refresh_exp = now
        .checked_add(state.refresh_policy.refresh_seconds)
        .ok_or_else(server_error)?;
    let access_date = timestamp(access_exp).ok_or_else(server_error)?;
    let refresh_date = timestamp(refresh_exp).ok_or_else(server_error)?;
    let session_id = format!("sess_{}", uuid::Uuid::new_v4());
    let access_jti = uuid::Uuid::new_v4().to_string();
    let token = |kind, exp, jti| {
        state
            .codec
            .sign(&IssuedToken {
                user_id,
                user_name: username.clone(),
                session_id: session_id.clone(),
                kind,
                issued_at: now,
                expires_at: exp,
                jti,
            })
            .map_err(|_| server_error())
    };
    let access = token(TokenKind::Access, access_exp, access_jti.clone())?;
    let refresh = token(
        TokenKind::Refresh,
        refresh_exp,
        uuid::Uuid::new_v4().to_string(),
    )?;
    // 数据库仅存 refresh_token 的 SHA-256 哈希，降低凭据泄漏风险。
    let session = LoginSession {
        id: session_id.clone(),
        user_id,
        access_jti,
        refresh_hash: hex::encode(Sha256::digest(refresh.as_bytes())),
        device,
        access_expires_at: access_date.clone(),
        refresh_expires_at: refresh_date.clone(),
        verified_password_hash,
        trusted_device_key: options.trusted_device_key,
        factor_completion: options.factor_completion,
    };
    let Some(history) = state
        .repository
        .login_insert_session(&session)
        .await
        .map_err(|_| server_error())?
    else {
        // 若携带了受信设备免验键却未通过事务前置校验，返回 Ok(None) 回退普通 2FA，而非直接判登录失败。
        if session.trusted_device_key.is_some() {
            return Ok(None);
        }
        return Err(ApiError::unauthorized(stale_message));
    };
    let mut profile = state
        .repository
        .login_profile(user_id)
        .await
        .map_err(|_| server_error())?
        .ok_or_else(|| ApiError::not_found("用户不存在"))?;
    let avatar = profile
        .get("avatar_url")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let avatar = state
        .storage_urls
        .normalize_avatar(avatar)
        .map_err(|_| server_error())?;
    profile
        .as_object_mut()
        .ok_or_else(server_error)?
        .insert("avatar_url".into(), serde_json::Value::String(avatar));
    let mut response = options.response.build(json!({"two_factor_required":false,"user":profile,"tokens":{
        "session_id":session_id,"access_token":access,"refresh_token":refresh,"access_token_expires_at":access_date,"refresh_token_expires_at":refresh_date
    }}), "login success");
    // 同步向浏览器下发 access_token 与 refresh_token 的 HttpOnly Cookie，兼容 SSR 与浏览器端续期。
    for (name, value, age) in [
        ("access_token", &access, state.refresh_policy.access_seconds),
        (
            "refresh_token",
            &refresh,
            state.refresh_policy.refresh_seconds,
        ),
    ] {
        let secure = if state.refresh_policy.cookie_secure {
            "; Secure"
        } else {
            ""
        };
        let value =
            format!("{name}={value}; Max-Age={age}; Path=/; HttpOnly; SameSite=Lax{secure}");
        response.headers_mut().append(
            "set-cookie",
            HeaderValue::from_str(&value).map_err(|_| server_error())?,
        );
    }
    // 命中新设备或异地规则时在后台任务投递安全提醒，不增加登录响应尾延迟。
    if let Some(reason) = history.alert(&session.device.ip, &REGIONS) {
        tokio::spawn(deliver_login_alert(state.clone(), session, reason));
    }
    Ok(Some(response))
}

// 登录告警向量、Node 兼容 AES-GCM 解密及 TOTP 边界行为单元测试。
#[cfg(test)]
mod crypto_tests {
    use super::*;
    #[test]
    fn shared_login_alert_vectors() {
        let vectors = include_str!("../../contracts/scenarios/b0-1-rate-limit.json");
        let vectors: Value = serde_json::from_str(vectors).unwrap();
        let regions: RegionMap =
            serde_json::from_str(r#"{"192.0.2.1":"A","192.0.2.2":"B"}"#).unwrap();
        for case in vectors["cases"].as_array().unwrap() {
            let input = &case["input"];
            if input["completedLogin"] != true {
                continue;
            }
            let known_device = input["knownFingerprint"].as_bool().unwrap();
            let ip = |region: &Value| match region.as_str() {
                Some("A") => "192.0.2.1",
                Some("B") => "192.0.2.2",
                _ => "unknown",
            };
            let history = LoginHistory {
                known_device,
                previous_ip: Some(ip(&input["priorRegion"]).into()),
            };
            let reason = history.alert(ip(&input["currentRegion"]), &regions);
            assert_eq!(case["expect"]["emailSchedules"], u8::from(reason.is_some()));
            if case["id"] == "both-reasons" {
                assert_eq!(reason, Some("新设备及异地"));
            }
        }
    }
    #[test]
    fn decrypts_shared_node_aes_gcm_vectors_and_rejects_tampering() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/auth-twofactor-crypto.json"
        ))
        .unwrap();
        for case in vectors["cases"].as_array().unwrap() {
            let key: [u8; 32] =
                Sha256::digest(case["refreshSecret"].as_str().unwrap().as_bytes()).into();
            let secret = EncryptedSecret {
                encrypted: case["encrypted"].as_str().unwrap().into(),
                iv: case["iv"].as_str().unwrap().into(),
                tag: case["tag"].as_str().unwrap().into(),
                enabled: true,
            };
            assert_eq!(
                decrypted_secret(&key, &secret).as_deref(),
                case["expected"].as_str(),
                "{}",
                case["id"]
            );
        }
    }
    #[test]
    fn malformed_base32_reports_bad_request_for_totp_but_not_non_numeric_recovery() {
        let err = totp_valid("INVALID!", "123456", 1700000000).unwrap_err();
        assert_eq!(err.status(), http::StatusCode::BAD_REQUEST);
        assert_eq!(err.body().message, "双因素密钥格式错误");
        assert!(!totp_valid("INVALID!", "RECOVERY", 1700000000).unwrap());
    }
}
