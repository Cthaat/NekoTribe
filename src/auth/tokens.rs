// 文件职责：实现原生认证系统的 HMAC JWT（Access/Refresh）签发与验签编解码器，并派生 2FA 密钥加解密所用的 32 字节对称密钥。
// 核心流程：TokenCodec::new() 初始化双密钥与 two_factor_key -> sign() 校验声明并签发 HS256 JWT -> verify()/verify_for_rotation() 执行算法验签、类型隔离与零宽限 exp/nbf 时效校验。
// 上下游交互：挂载于 NativeState.codec，供登录、会话刷新、鉴权中间件及 2FA 密钥加解密（login::decrypted_secret）使用。
// 关键不变量：有意不实现 Debug 防止密钥材料进入日志；通过 JWT 校验仅代表签名与时效合法，会话是否被吊销必须继续查库确认；时间边界与 Nuxt 端保持零宽限一致。
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// 允许签发与接受的最大用户 ID（对齐 JS `Number.MAX_SAFE_INTEGER`）。
const MAX_SAFE_USER_ID: u64 = 9_007_199_254_740_991;

/// 区分访问令牌（`access`）与刷新令牌（`refresh`），用于密钥隔离与防混用校验。
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TokenKind {
    Access,
    Refresh,
}

// 令牌类型字符串序列化辅助方法。
impl TokenKind {
    /// 返回写入 JWT `type` 声明的小写字符串标识。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Access => "access",
            Self::Refresh => "refresh",
        }
    }
}

/// Input to HS256 signing; timestamps are Unix seconds and IDs are caller supplied.
/// 待签名 JWT 载荷，字段按 camelCase 序列化以与 Nuxt 端令牌格式完全互通。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IssuedToken {
    pub user_id: u64,
    pub user_name: String,
    pub session_id: String,
    #[serde(rename = "type")]
    pub kind: TokenKind,
    #[serde(rename = "iat")]
    pub issued_at: u64,
    #[serde(rename = "exp")]
    pub expires_at: u64,
    pub jti: String,
}

/// Verified JWT claims do not establish that a session is active or unrevoked.
/// 验签并完成基础声明校验后的结构化令牌声明（仍需结合数据库确认会话活跃与未吊销）。
#[derive(Debug, PartialEq)]
pub struct TokenClaims {
    pub user_id: u64,
    pub user_name: Option<String>,
    pub session_id: String,
    pub kind: TokenKind,
    pub issued_at: Option<f64>,
    pub expires_at: Option<f64>,
    pub jti: String,
}

/// 令牌编解码与初始化阶段可能返回的错误枚举。
#[derive(Debug, thiserror::Error)]
pub enum TokenError {
    #[error("invalid token")]
    InvalidToken,
    #[error("invalid token signing input")]
    InvalidInput,
    #[error("token keys must be nonempty")]
    EmptyKey,
    #[error("token signing failed")]
    SigningFailed,
}

// 有意不派生 Debug，避免签名密钥与派生 2FA 密钥泄露到调试/错误输出。
// Intentionally no Debug: keep key material outside the diagnostic surface.
/// 持有 Access/Refresh JWT 签名验签密钥及 2FA AES-256-GCM 派生密钥的编解码器。
pub struct TokenCodec {
    access_encoding: EncodingKey,
    access_decoding: DecodingKey,
    refresh_encoding: EncodingKey,
    refresh_decoding: DecodingKey,
    two_factor_key: [u8; 32],
}

// JWT 密钥初始化、签发与验签核心逻辑。
impl TokenCodec {
    /// 使用非空 `access_key` 与 `refresh_key` 构建编解码器，并以 `SHA-256(refresh_key)` 派生与 Node 端一致的 2FA 加密密钥。
    pub fn new(access_key: &[u8], refresh_key: &[u8]) -> Result<Self, TokenError> {
        if access_key.is_empty() || refresh_key.is_empty() {
            return Err(TokenError::EmptyKey);
        }
        Ok(Self {
            access_encoding: EncodingKey::from_secret(access_key),
            access_decoding: DecodingKey::from_secret(access_key),
            refresh_encoding: EncodingKey::from_secret(refresh_key),
            refresh_decoding: DecodingKey::from_secret(refresh_key),
            two_factor_key: Sha256::digest(refresh_key).into(),
        })
    }

    /// 返回派生自 `refresh_key` 的 32 字节 AES-256-GCM 密钥，供 2FA 密钥加解密使用。
    pub(crate) fn two_factor_key(&self) -> &[u8; 32] {
        &self.two_factor_key
    }

    /// 校验必填身份标识后，使用对应类型的密钥以 HS256 签发 JWT。
    pub fn sign(&self, input: &IssuedToken) -> Result<String, TokenError> {
        if !valid_user_id(input.user_id) || input.session_id.is_empty() || input.jti.is_empty() {
            return Err(TokenError::InvalidInput);
        }
        let key = match input.kind {
            TokenKind::Access => &self.access_encoding,
            TokenKind::Refresh => &self.refresh_encoding,
        };
        encode(&Header::new(Algorithm::HS256), input, key).map_err(|_| TokenError::SigningFailed)
    }

    /// 标准验签入口：要求类型匹配且包含非空 `jti`。
    pub fn verify(
        &self,
        token: &str,
        expected_kind: TokenKind,
        now: u64,
    ) -> Result<TokenClaims, TokenError> {
        self.verify_inner(token, expected_kind, now, true)
    }

    /// Nuxt's refresh endpoint does not inspect the refresh JWT's jti.
    /// 刷新轮换专用验签入口：固定校验 `TokenKind::Refresh` 且不强制要求 `jti` 非空以兼容 Nuxt 侧行为。
    pub fn verify_for_rotation(&self, token: &str, now: u64) -> Result<TokenClaims, TokenError> {
        self.verify_inner(token, TokenKind::Refresh, now, false)
    }

    /// 执行底层验签与声明提取：支持 HS256/HS384/HS512，按注入时钟做零宽限 `exp`/`nbf` 检查并校验 `userId`/`type`/`sessionId`/`jti`。
    fn verify_inner(
        &self,
        token: &str,
        expected_kind: TokenKind,
        now: u64,
        require_jti: bool,
    ) -> Result<TokenClaims, TokenError> {
        let key = match expected_kind {
            TokenKind::Access => &self.access_decoding,
            TokenKind::Refresh => &self.refresh_decoding,
        };
        // 关闭 jsonwebtoken 内置时间与受众校验，改为下方使用注入时钟按零宽限边界精确判定。
        // Official API: https://docs.rs/jsonwebtoken/10.3.0/jsonwebtoken/struct.Validation.html
        // Signature and algorithm validation stay enabled. Time is checked below
        // against the injected clock, with Nuxt's zero-leeway exp/nbf boundaries.
        let mut validation = Validation::new(Algorithm::HS256);
        validation.algorithms = vec![Algorithm::HS256, Algorithm::HS384, Algorithm::HS512];
        validation.required_spec_claims.clear();
        validation.validate_exp = false;
        validation.validate_nbf = false;
        // Nuxt supplies no audience constraint for these application tokens.
        validation.validate_aud = false;
        let payload = decode::<Value>(token, key, &validation)
            .map_err(|_| TokenError::InvalidToken)?
            .claims;
        let payload = payload.as_object().ok_or(TokenError::InvalidToken)?;
        // 兼容数字或数字字符串形式的 userId，校验为有限正整数且不越过 JS 安全整数上限。
        let user_id = match payload.get("userId") {
            Some(Value::Number(value)) => value.as_f64(),
            Some(Value::String(value)) => value
                .trim_matches([' ', '\t', '\r', '\n', '\x0c', '\x0b'])
                .parse::<f64>()
                .ok(),
            _ => None,
        }
        .filter(|value| value.is_finite() && value.fract() == 0.0)
        .map(|value| value as u64)
        .filter(|value| valid_user_id(*value))
        .ok_or(TokenError::InvalidToken)?;
        // 强制比对令牌内 type 声明，阻断跨类型令牌混用。
        if payload.get("type").and_then(Value::as_str) != Some(expected_kind.as_str()) {
            return Err(TokenError::InvalidToken);
        }
        let string_claim = |name: &str| {
            payload
                .get(name)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .ok_or(TokenError::InvalidToken)
        };
        let number_claim = |name: &str| match payload.get(name) {
            None => Ok(None),
            Some(value) => value
                .as_f64()
                .filter(|number| number.is_finite())
                .map(Some)
                .ok_or(TokenError::InvalidToken),
        };
        let expires_at = number_claim("exp")?;
        let not_before = number_claim("nbf")?;
        // 零宽限边界：exp <= now 视为已过期，nbf > now 视为尚未生效。
        if expires_at.is_some_and(|exp| exp <= now as f64)
            || not_before.is_some_and(|nbf| nbf > now as f64)
        {
            return Err(TokenError::InvalidToken);
        }
        Ok(TokenClaims {
            user_id,
            user_name: payload
                .get("userName")
                .and_then(Value::as_str)
                .map(str::to_owned),
            session_id: string_claim("sessionId")?,
            kind: expected_kind,
            // 与 Nuxt 语义一致，iat 仅作信息字段保留，不拒绝晚于当前时间的签发时间戳。
            // iat is informational, and future iat is accepted like Nuxt.
            issued_at: payload.get("iat").and_then(Value::as_f64),
            expires_at,
            jti: if require_jti {
                string_claim("jti")?
            } else {
                payload
                    .get("jti")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            },
        })
    }
}

/// 判断用户 ID 是否落在 `[1, MAX_SAFE_USER_ID]` 有效区间内。
fn valid_user_id(user_id: u64) -> bool {
    (1..=MAX_SAFE_USER_ID).contains(&user_id)
}
