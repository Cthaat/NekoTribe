// 用户双因素认证（2FA / TOTP）管理接口：负责初始化密钥、确认启用与关闭流程。
// 上游接收带 Access Token 的 HTTP 请求并校验会话与密码；下游生成 AES-256-GCM 密文与
// bcrypt 恢复码，并交由 `factor_management_transaction` 以乐观锁事务持久化。
// 关键不变量：Setup/Disable 必须二次校验账户密码，恢复码明文仅在 Confirm 成功时返回一次，
// 且所有成功响应均强制设置 `Cache-Control: private, no-store` 防止敏感凭据被缓存。

use crate::{
    auth::{
        login::{self, EncryptedSecret},
        otp::required,
        sessions::{access_token, NativeState},
        TokenKind,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{HeaderValue, Request},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;

/// 双因素认证管理操作类型。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum FactorAction {
    /// 生成新的未启用 TOTP 密钥（尚不开启 2FA）。
    Setup,
    /// 校验 TOTP 动态码后正式启用 2FA 并签发恢复码。
    Confirm,
    /// 校验密码与 TOTP/恢复码后关闭 2FA 并清理信任设备。
    Disable,
}
/// 传递到底层事务层的 2FA 状态变更载荷，携带乐观并发校验所需的旧密钥快照。
#[derive(Clone)]
pub struct FactorMutation {
    /// 当前执行的管理动作。
    pub action: FactorAction,
    /// 读取到的旧加密密钥快照，在事务更新时作为 CAS 乐观锁条件防止并发覆盖。
    pub expected: EncryptedSecret,
    /// `Setup` 阶段新生成的 AES-256-GCM 加密密钥，其它阶段为 `None`。
    pub new_secret: Option<EncryptedSecret>,
    /// `Confirm` 阶段生成的 10 个一次性恢复码 bcrypt 哈希。
    pub recovery_hashes: Vec<String>,
    /// `Disable` 阶段若使用恢复码验证通过，则记录待核销的恢复码主键 ID。
    pub recovery_id: Option<u64>,
}
/// 2FA 事务写入结果，用于区分成功提交与并发冲突。
pub enum FactorOutcome {
    /// 事务已原子提交并生效。
    Applied,
    /// 底层密钥记录在读取后已被其他并发请求修改，触发乐观锁冲突。
    Changed,
    /// 本次使用的恢复码在事务核销前已被其他请求消耗。
    RecoveryUsed,
}
/// 构造统一的 500 内部错误响应，避免向客户端暴露底层加密或存储细节。
fn server_error() -> ApiError {
    ApiError::server_error("服务器内部错误")
}
/// 规范化 TOTP 动态码与恢复码输入：移除连字符与兼容 JS 空白语义的字符（排除 U+0085、含 U+FEFF）并转大写。
fn normalized(value: &str) -> String {
    value
        .chars()
        .filter(|c| *c != '-' && !((c.is_whitespace() && *c != '\u{0085}') || *c == '\u{feff}'))
        .flat_map(char::to_uppercase)
        .collect()
}
/// 从系统安全随机源采集 `size` 字节并编码为无填充 RFC 4648 Base32 字符串，用于 TOTP 密钥与恢复码。
fn random_base32(size: usize) -> Result<String, ApiError> {
    let mut raw = vec![0u8; size];
    getrandom::fill(&mut raw).map_err(|_| server_error())?;
    let (mut value, mut bits, mut text) = (0u32, 0u8, String::new());
    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    // 按每 5 bit 映射到 Base32 字符表，逐字节移位消费完整分组。
    for b in raw {
        value = (value << 8) | u32::from(b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            text.push(char::from(alphabet[((value >> bits) & 31) as usize]));
        }
    }
    // 末尾不足 5 bit 的余位左移补零输出，省略 '=' 填充以符合 otpauth 与恢复码格式。
    if bits > 0 {
        text.push(char::from(alphabet[((value << (5 - bits)) & 31) as usize]));
    }
    Ok(text)
}
/// 使用 32 字节服务端密钥和随机 12 字节 IV 通过 AES-256-GCM 封装明文密钥，
/// 将密文主体与末尾 16 字节认证标签拆分为 Base64 字段以便持久化存储。
fn sealed(key: &[u8; 32], plain: &str) -> Result<EncryptedSecret, ApiError> {
    let mut iv = [0u8; 12];
    getrandom::fill(&mut iv).map_err(|_| server_error())?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| server_error())?;
    let bytes = cipher
        .encrypt(aes_gcm::Nonce::from_slice(&iv), plain.as_bytes())
        .map_err(|_| server_error())?;
    // aes_gcm 输出格式为 [ciphertext || 16-byte tag]，需分离存储以兼容既有表结构。
    let n = bytes.len() - 16;
    Ok(EncryptedSecret {
        encrypted: STANDARD.encode(&bytes[..n]),
        iv: STANDARD.encode(iv),
        tag: STANDARD.encode(&bytes[n..]),
        enabled: false,
    })
}
/// 对 `otpauth://` URI 路径标签执行百分号编码，仅保留与 JS `encodeURIComponent` 一致的非保留 ASCII 字符。
fn label(value: &str) -> String {
    let mut s = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            s.push(char::from(b))
        } else {
            s.push_str(&format!("%{b:02X}"));
        }
    }
    s
}
/// HTTP 入口：初始化 2FA 配置，返回明文 Base32 密钥与 `otpauth://` 二维码链接。
pub(crate) async fn setup(
    state: State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    manage(state.0, request, FactorAction::Setup).await
}
/// HTTP 入口：验证首个 TOTP 动态码以正式启用 2FA，并一次性下发 10 个恢复码。
pub(crate) async fn confirm(
    state: State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    manage(state.0, request, FactorAction::Confirm).await
}
/// HTTP 入口：校验密码与 TOTP 动态码（或恢复码）后关闭用户的 2FA。
pub(crate) async fn disable(
    state: State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    manage(state.0, request, FactorAction::Disable).await
}
/// 2FA 管理统一编排流程：完成会话鉴权、密码复验、TOTP/恢复码校验以及乐观锁事务提交。
async fn manage(
    state: NativeState,
    request: Request<Body>,
    action: FactorAction,
) -> Result<Response, ApiError> {
    // 1. 鉴权并验证当前 Access Token 对应的持久化会话仍处于活跃状态。
    let (parts, body) = request.into_parts();
    let token = access_token(&parts.headers);
    if token.is_empty() {
        return Err(ApiError::unauthorized("请先登录"));
    };
    let claims = state
        .codec
        .verify(&token, TokenKind::Access, (state.clock)())
        .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
    let user = claims.user_id;
    if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    // 限制请求体上限为 1 MiB 并按 JSON/表单格式解析对象。
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = login::request_body(&parts.headers, &bytes)?;
    // 2. Setup 与 Disable 属于高敏变更，必须复验账号当前密码并确认账号处于 active 状态。
    if action != FactorAction::Confirm {
        let password = required(&body, "password")?;
        let account = state
            .repository
            .account_credential(user)
            .await
            .map_err(|_| server_error())?
            .ok_or_else(|| ApiError::not_found("用户不存在"))?;
        if !account.active || account.status != "active" {
            return Err(ApiError::forbidden("账号不可用"));
        };
        // 将 CPU 密集型 bcrypt 校验卸载到阻塞线程池，避免阻塞异步运行时工作线程。
        if !tokio::task::spawn_blocking(move || {
            bcrypt::verify(password, &account.password_hash).unwrap_or(false)
        })
        .await
        .map_err(|_| server_error())?
        {
            return Err(ApiError::unauthorized("密码错误"));
        }
    }
    // Disable 强制要求携带 code；Confirm 允许为空并由后续 TOTP 校验统一返回验证码错误。
    let code = if action == FactorAction::Disable {
        normalized(&required(&body, "code")?)
    } else {
        normalized(&login::scalar(body.get("code")))
    };
    // 3. 确认 2FA 相关数据表已就绪，并读取用户当前密钥作为乐观锁基线。
    state.repository.two_factor_readiness().await.map_err(|_| {
        ApiError::new(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    })?;
    let found = state
        .repository
        .two_factor_secret(user)
        .await
        .map_err(|_| server_error())?;
    let mut mutation = FactorMutation {
        action,
        expected: found.clone().unwrap_or(EncryptedSecret {
            encrypted: String::new(),
            iv: String::new(),
            tag: String::new(),
            enabled: false,
        }),
        new_secret: None,
        recovery_hashes: vec![],
        recovery_id: None,
    };
    let data;
    if action == FactorAction::Setup {
        // 已启用状态下不允许直接重新生成密钥，必须先显式关闭。
        if found.is_some_and(|s| s.enabled) {
            return Err(ApiError::unprocessable(
                "双因素认证已启用，请先关闭后再重新设置",
            ));
        }
        let profile = state
            .repository
            .login_profile(user)
            .await
            .map_err(|_| server_error())?
            .ok_or_else(|| ApiError::not_found("用户不存在"))?;
        // 生成 160-bit (20 字节) 随机密钥并加密暂存，同时组装标准 TOTP 绑定 URI。
        let secret = random_base32(20)?;
        mutation.new_secret = Some(sealed(state.codec.two_factor_key(), &secret)?);
        let account = profile["email"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| profile["username"].as_str().unwrap_or_default());
        let uri = format!(
            "otpauth://totp/{}?secret={secret}&issuer=NekoTribe&algorithm=SHA1&digits=6&period=30",
            label(&format!("NekoTribe:{account}"))
        );
        data = json!({"secret":secret,"otpauth_url":uri});
    } else {
        // Confirm 要求存在待确认密钥且未启用；Disable 要求已处于启用状态。
        let secret = found.ok_or_else(|| {
            ApiError::unprocessable(if action == FactorAction::Confirm {
                "请先生成双因素认证密钥"
            } else {
                "双因素认证尚未启用"
            })
        })?;
        if action == FactorAction::Confirm && secret.enabled {
            return Err(ApiError::unprocessable(
                "双因素认证已启用，请先关闭后再重新设置",
            ));
        };
        if action == FactorAction::Disable && !secret.enabled {
            return Err(ApiError::unprocessable("双因素认证尚未启用"));
        }
        // 解密库内 TOTP 密钥并先按 6 位动态码验证。
        let plain = login::decrypted_secret(state.codec.two_factor_key(), &secret)
            .ok_or_else(server_error)?;
        let mut matched = login::totp_valid(&plain, &code, (state.clock)())?;
        // 仅 Disable 支持恢复码回退：当 TOTP 不匹配且输入非纯 6 位数字时，匹配未使用的恢复码哈希。
        if action == FactorAction::Disable
            && !matched
            && !(code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()))
        {
            let candidates = state
                .repository
                .recovery_codes(user)
                .await
                .map_err(|_| server_error())?;
            let candidate_code = code.clone();
            let id = tokio::task::spawn_blocking(move || {
                candidates
                    .into_iter()
                    .find(|r| bcrypt::verify(&candidate_code, &r.hash).unwrap_or(false))
                    .map(|r| r.id)
            })
            .await
            .map_err(|_| server_error())?;
            mutation.recovery_id = id;
            matched = id.is_some();
        }
        if !matched {
            return Err(ApiError::unauthorized("双因素验证码错误"));
        }
        if action == FactorAction::Confirm {
            // 启用确认通过后在阻塞线程生成 10 组 XXXXX-XXXXX-XXXXX 恢复码，库内仅保存规范化后的 bcrypt 哈希。
            let (codes, hashes) =
                tokio::task::spawn_blocking(|| -> Result<(Vec<String>, Vec<String>), ApiError> {
                    let (mut codes, mut hashes) = (Vec::new(), Vec::new());
                    for _ in 0..10 {
                        let raw = random_base32(10)?;
                        let code = format!("{}-{}-{}", &raw[..5], &raw[5..10], &raw[10..15]);
                        hashes
                            .push(bcrypt::hash(normalized(&code), 10).map_err(|_| server_error())?);
                        codes.push(code);
                    }
                    Ok((codes, hashes))
                })
                .await
                .map_err(|_| server_error())??;
            mutation.recovery_hashes = hashes;
            data = json!({"enabled":true,"recovery_codes":codes});
        } else {
            data = json!({"enabled":false});
        }
    }
    // 4. 在数据库事务中以乐观锁提交变更，并将并发冲突转换为明确 HTTP 状态码。
    match state
        .repository
        .apply_factor_mutation(user, &mutation)
        .await
        .map_err(|_| server_error())?
    {
        FactorOutcome::Applied => {}
        FactorOutcome::Changed => return Err(ApiError::conflict("双因素设置已变更，请重试")),
        FactorOutcome::RecoveryUsed => return Err(ApiError::unauthorized("双因素验证码错误")),
    };
    // 禁止浏览器与代理缓存响应体中的 TOTP 密钥和一次性恢复码。
    let mut response = Json(V2Response::ok(data)).into_response();
    response.headers_mut().insert(
        "cache-control",
        HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}
