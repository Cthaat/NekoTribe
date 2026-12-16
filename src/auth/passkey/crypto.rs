// Passkey / WebAuthn 密码学引擎与凭据校验模块。
// 核心职责：从配置构建 `PasskeyEngine`，生成注册选项并校验注册/登录证明（含 clientDataJSON、
// Origin 白名单、算法/曲线约束、用户验证标记及签名计数器单调性），同时负责数据库字段到
// `webauthn_rs::Credential` 的重建。
// 关键不变量：仅接受 ES256(SECP256R1) 32 字节坐标公钥、强制要求用户验证（UV）与 Resident Key，
// 且所有异常证明统一映射为 `invalid_proof()` 防止侧信道泄露。
use super::{decode_credential_id, decode_exact, encode, invalid_proof, spec, StoredProof};
use crate::httpx::errors::ApiError;
use serde::Deserialize;
use std::time::Duration;
use webauthn_rs::prelude::*;
use webauthn_rs_proto::{
    PublicKeyCredentialDescriptor, RegisteredExtensions, ResidentKeyRequirement,
    UserVerificationPolicy,
};

/// Android 应用签名哈希 Origin 的固定前缀。
const APK_ORIGIN: &str = "android:apk-key-hash:";
/// 允许映射到 WebAuthn `user_handle`（UUID 低位）的最大用户 ID 上限。
pub(super) const MAX_USER_ID: u64 = 9_999_999_999;

/// 持有已配置好的 WebAuthn 引擎实例与严格允许的 Origin 字符串白名单。
#[derive(Clone)]
pub struct PasskeyEngine {
    pub(super) webauthn: Webauthn,
    origins: Vec<String>,
}

impl PasskeyEngine {
    /// 通过配置查找闭包读取 `WEBAUTHN_RP_ID` 与 `WEBAUTHN_ORIGINS` 并构建引擎。
    /// 任一配置缺失、RP ID 非合法域名（如 IP 或非法标签）或任一 Origin 不合规时返回 `None`，
    /// 由上游将 Passkey 能力降级为不可用。
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let rp = lookup("WEBAUTHN_RP_ID")?.trim().to_ascii_lowercase();
        // 严格校验 RP ID 符合 RFC 域名标签规则且不能是裸 IP 地址，防止错误绑定依赖方作用域。
        if rp.len() > 253
            || rp.parse::<std::net::IpAddr>().is_ok()
            || !rp.split('.').all(|label| {
                (1..=63).contains(&label.len())
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return None;
        }
        let raw = lookup("WEBAUTHN_ORIGINS")?;
        // 只要列表中存在任意一个格式非法的 Origin，整体配置直接拒绝（collect::<Option<Vec<_>>>）。
        let allowed = raw
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(origin)
            .collect::<Option<Vec<_>>>()?;
        if allowed.is_empty() {
            return None;
        }
        // The library builder requires a domain-based primary URL. This URL is
        // only a configuration bootstrap when no web origin has that domain.
        // Each verified client's exact origin must also occur in `origins`.
        let rp_url = Url::parse(&format!("https://{rp}/")).ok()?;
        if rp_url.domain() != Some(rp.as_str()) {
            return None;
        }
        let mut builder = WebauthnBuilder::new(&rp, &rp_url)
            .ok()?
            .rp_name("NekoTribe")
            .timeout(Duration::from_millis(spec().timeout_ms));
        for (_, parsed) in &allowed {
            builder = builder.append_allowed_origin(parsed);
        }
        Some(Self {
            webauthn: builder.build().ok()?,
            origins: allowed.into_iter().map(|(value, _)| value).collect(),
        })
    }

    /// 生成 WebAuthn 注册挑战与浏览器端 `PublicKeyCredentialCreationOptions`。
    /// 强制仅保留契约指定的公钥算法、注入已绑定凭据的排除列表并要求可发现凭据（Resident Key）。
    pub(super) fn register_options(
        &self,
        user: u64,
        username: &str,
        display: &str,
        excluded: Vec<Vec<u8>>,
    ) -> WebauthnResult<(CreationChallengeResponse, PasskeyRegistration)> {
        // 将 64 位 user_id 无损编码为 128 位 UUID 作为稳定的 WebAuthn user handle。
        let (mut options, state) = self.webauthn.start_passkey_registration(
            Uuid::from_u128(u128::from(user)),
            username,
            display,
            None,
        )?;
        // 仅允许契约约定的算法（ES256），确保落库公钥结构与 `canonical_key` 校验一致。
        options
            .public_key
            .pub_key_cred_params
            .retain(|param| param.alg == spec().algorithm);
        // Keep the potentially unbounded browser hint outside the short-lived
        // serialized state. Oracle's credential PK enforces uniqueness.
        options.public_key.exclude_credentials = Some(
            excluded
                .into_iter()
                .map(|id| PublicKeyCredentialDescriptor {
                    type_: "public-key".into(),
                    id,
                    transports: None,
                })
                .collect(),
        );
        // 同时设置 resident_key 与兼容旧浏览器的 require_resident_key，保证支持无用户名可发现登录。
        let selection = options
            .public_key
            .authenticator_selection
            .as_mut()
            .ok_or(WebauthnError::Configuration)?;
        selection.resident_key = Some(ResidentKeyRequirement::Required);
        selection.require_resident_key = true;
        Ok((options, state))
    }

    /// 校验客户端提交的注册证明并返回规范化后的 `Credential`。
    /// 依次核验凭据 ID 一致性、`clientDataJSON`（同源/Origin/Challenge）、WebAuthn 密码学证明，
    /// 以及 `user_verified` 与 ES256 P-256 公钥格式约束。
    pub(super) fn registration_proof(
        &self,
        proof: RegisterPublicKeyCredential,
        state: StoredProof,
    ) -> Result<Credential, ApiError> {
        validate_id(&proof.type_, &proof.id, &proof.raw_id)?;
        self.check_client_data(&proof.response.client_data_json, &state.challenge)?;
        let registration: PasskeyRegistration =
            serde_json::from_str(&state.engine_state).map_err(|_| invalid_proof())?;
        let credential: Credential = self
            .webauthn
            .finish_passkey_registration(&proof, &registration)
            .map_err(|_| invalid_proof())?
            .into();
        // 二次防御检查：确保解析出的凭据 ID 与上报 raw_id 一致、经过本地用户验证且公钥满足入库契约。
        if credential.cred_id != proof.raw_id
            || !credential.user_verified
            || !canonical_key(&credential)
        {
            return Err(invalid_proof());
        }
        Ok(credential)
    }

    /// 对可发现登录断言做前置校验并识别目标凭据 ID 与用户 ID。
    /// 返回 `(base64url_credential_id, user_id, discoverable_state)`，交由存储层读取对应公钥完成最终验签。
    pub(super) fn authentication_proof(
        &self,
        proof: &PublicKeyCredential,
        state: StoredProof,
    ) -> Result<(String, u64, DiscoverableAuthentication), ApiError> {
        validate_id(&proof.type_, &proof.id, &proof.raw_id)?;
        self.check_client_data(&proof.response.client_data_json, &state.challenge)?;
        let (handle, raw_id) = self
            .webauthn
            .identify_discoverable_authentication(proof)
            .map_err(|_| invalid_proof())?;
        // 从 UUID user handle 还原 user_id，并拒绝越界或零值句柄。
        let user = u64::try_from(handle.as_u128())
            .ok()
            .filter(|id| (1..=MAX_USER_ID).contains(id))
            .ok_or_else(invalid_proof)?;
        let state = serde_json::from_str(&state.engine_state).map_err(|_| invalid_proof())?;
        Ok((encode(raw_id), user, state))
    }

    /// 校验客户端 `clientDataJSON` 中的安全上下文：
    /// 禁止跨源 iframe 调用（`crossOrigin == true`），且 `origin` 必须精确命中白名单、`challenge` 与服务端存储一致。
    fn check_client_data(&self, bytes: &[u8], expected_challenge: &str) -> Result<(), ApiError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ClientData {
            origin: String,
            challenge: String,
            cross_origin: Option<bool>,
        }
        let data: ClientData = serde_json::from_slice(bytes).map_err(|_| invalid_proof())?;
        if data.cross_origin.unwrap_or(false)
            || !self.origins.contains(&data.origin)
            || data.challenge != expected_challenge
        {
            return Err(invalid_proof());
        }
        Ok(())
    }
}

/// 校验单个允许的 Origin 配置项并返回 `(原始规范串, 解析后 Url)`。
/// 仅允许两类合法来源：
/// 1. `android:apk-key-hash:<32字节Base64URL>`（原生 Android 客户端）；
/// 2. 无凭据/路径/查询串/片段的 `https://` 或 `http://localhost` 精确 ASCII 序列化 Origin。
fn origin(raw: &str) -> Option<(String, Url)> {
    if let Some(apk) = raw.strip_prefix(APK_ORIGIN) {
        decode_exact(apk, 32)?;
        return Some((raw.to_owned(), Url::parse(raw).ok()?));
    }
    let url = Url::parse(raw).ok()?;
    if (url.scheme() != "https" && !(url.scheme() == "http" && url.host_str() == Some("localhost")))
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    // 要求配置字符串与标准 ASCII origin 序列化完全一致（不含尾随斜杠或默认端口冗余写法）。
    (raw == url.origin().ascii_serialization()).then(|| (raw.to_owned(), url))
}

/// 校验客户端凭据类型必须为 `"public-key"` 且 Base64URL 编码的 `id` 与二进制 `raw` 字节等价。
fn validate_id(kind: &str, id: &str, raw: &[u8]) -> Result<(), ApiError> {
    if kind != "public-key" || decode_credential_id(id).as_deref() != Some(raw) {
        return Err(invalid_proof());
    }
    Ok(())
}

/// 检查凭据公钥与备份标志是否符合本系统持久化契约：
/// 仅允许 ES256 + SECP256R1 且 X/Y 坐标均为 32 字节，同时满足 WebAuthn “已备份必先可备份”的不变量。
pub(super) fn canonical_key(credential: &Credential) -> bool {
    credential.cred.type_ == COSEAlgorithm::ES256
        && matches!(&credential.cred.key, COSEKeyType::EC_EC2(key)
            if key.curve == ECDSACurve::SECP256R1 && key.x.len() == 32 && key.y.len() == 32)
        && (!credential.backup_state || credential.backup_eligible)
}

/// 由数据库持久化的精简公钥字段重建 `webauthn_rs::Credential`，供可发现登录阶段验签使用。
pub(super) fn restore_credential(
    id: Vec<u8>,
    x: Vec<u8>,
    y: Vec<u8>,
    counter: u32,
    backup_eligible: bool,
    backup_state: bool,
) -> Credential {
    Credential {
        cred_id: id,
        cred: COSEKey {
            type_: COSEAlgorithm::ES256,
            key: COSEKeyType::EC_EC2(COSEEC2Key {
                curve: ECDSACurve::SECP256R1,
                x,
                y,
            }),
        },
        counter,
        transports: None,
        user_verified: true,
        backup_eligible,
        backup_state,
        registration_policy: UserVerificationPolicy::Required,
        extensions: RegisteredExtensions::none(),
        attestation: ParsedAttestation::default(),
        attestation_format: AttestationFormat::None,
    }
}

/// 校验签名计数器防克隆规则：允许不支持计数器的认证器恒为 `0`，否则新计数必须严格大于历史值。
pub(super) fn counter_increases(previous: u32, actual: u32) -> bool {
    (previous == 0 && actual == 0) || actual > previous
}
