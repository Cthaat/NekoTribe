// WebRTC ICE（STUN/TURN）服务器配置解析与临时凭证签发模块。
// 职责：启动时按共享契约校验环境变量中的 STUN/TURN URI 与共享密钥；运行时按用户身份动态签发
//       coturn REST 规范的短期 HMAC-SHA1 凭证，并通过受保护的 HTTP 端点返回。
// 安全约束：配置 TURN 时强制要求非空密钥，响应绝不泄露服务端 secret，且响应头一律为 `private, no-store`。

use super::contract;
use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, SecondsFormat};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha1::Sha1;
use std::sync::OnceLock;

/// 已通过语法与一致性校验的 ICE 配置，由 `webrtc::Runtime` 在启动期缓存。
pub(super) struct Config {
    stun: Vec<String>,
    turn: Vec<String>,
    secret: Option<String>,
}

impl Config {
    /// 通过外部查找函数读取环境变量并构建 ICE 配置。
    /// 若配置了 TURN 服务器地址，则必须同时提供非空共享密钥，否则返回 `Err(())` 使配置端点降级为 503。
    pub(super) fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, ()> {
        let env = &contract().environment;
        let stun = parse_urls(lookup(&env.stun_urls), false)?;
        let turn = parse_urls(lookup(&env.turn_urls), true)?;
        // TURN 中继依赖临时 HMAC 凭证，缺失共享密钥时拒绝部分生效。
        let secret = if turn.is_empty() {
            None
        } else {
            Some(
                lookup(&env.turn_shared_secret)
                    .filter(|key| !key.trim().is_empty())
                    .ok_or(())?,
            )
        };
        Ok(Self { stun, turn, secret })
    }

    /// 为指定用户在当前 Unix 秒级时间戳 `now` 下生成 ICE 载荷（`ice_servers` 与可选 `expires_at`）。
    /// TURN 凭证遵循 coturn REST 约定：`username = "{expiration}:{user}"`，`credential = Base64(HMAC-SHA1(secret, username))`。
    fn response(&self, user: u64, now: u64) -> Result<Value, ()> {
        let mut servers = Vec::new();
        if !self.stun.is_empty() {
            servers.push(json!({"urls":self.stun}));
        }
        let mut expires_at = None;
        if let Some(secret) = &self.secret {
            // 按契约配置的 TTL 计算过期时间，并使用 checked_add 防止整数溢出。
            let expiration = now.checked_add(contract().turn_ttl_seconds).ok_or(())?;
            let timestamp =
                DateTime::from_timestamp(i64::try_from(expiration).map_err(|_| ())?, 0).ok_or(())?;
            let username = format!("{expiration}:{user}");
            let mut mac = Hmac::<Sha1>::new_from_slice(secret.as_bytes()).map_err(|_| ())?;
            mac.update(username.as_bytes());
            let credential = STANDARD.encode(mac.finalize().into_bytes());
            servers.push(json!({"urls":self.turn,"username":username,"credential":credential}));
            expires_at = Some(timestamp.to_rfc3339_opts(SecondsFormat::Secs, true));
        }
        Ok(json!({"ice_servers":servers,"expires_at":expires_at}))
    }
}

/// 解析并校验逗号分隔的 STUN/TURN URI 列表，完成协议区分、传输参数白名单、主机/端口合法性验证与去重（上限 8 条）。
fn parse_urls(input: Option<String>, turn: bool) -> Result<Vec<String>, ()> {
    static HOSTNAME: OnceLock<regex::Regex> = OnceLock::new();
    let hostname = HOSTNAME.get_or_init(|| {
        regex::Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.?$")
            .expect("valid ASCII ICE hostname pattern")
    });
    let mut urls = Vec::new();
    for url in input
        .as_deref()
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        // 严格区分 STUN（stun/stuns）与 TURN（turn/turns）协议头，防止配置串槽。
        let (scheme, rest) = url.split_once(':').ok_or(())?;
        if !(if turn {
            matches!(scheme, "turn" | "turns")
        } else {
            matches!(scheme, "stun" | "stuns")
        }) {
            return Err(());
        }
        // 仅 TURN 允许携带 `?transport=udp` 或 `?transport=tcp` 查询串，STUN 禁止任何查询参数。
        let authority = if let Some((host, query)) = rest.split_once('?') {
            if !turn || !matches!(query, "transport=udp" | "transport=tcp") {
                return Err(());
            }
            host
        } else {
            rest
        };
        // 拒绝空主机、空端口号以及路径/用户信息/片段/百分号编码等异常字符。
        if authority.is_empty()
            || authority.ends_with(':')
            || authority.chars().any(|c| {
                c.is_whitespace()
                    || c.is_control()
                    || matches!(c, '/' | '\\' | '#' | '@' | '%' | '?')
            })
        {
            return Err(());
        }
        // 借助标准 URL 解析器验证 IPv6 字面量、端口号范围（1..=65535）与 ASCII 主机名格式。
        let parsed = reqwest::Url::parse(&format!("http://{authority}")).map_err(|_| ())?;
        let valid_host = if authority.starts_with('[') {
            parsed.host_str().is_some_and(|host| host.starts_with('['))
        } else {
            hostname.is_match(authority.split(':').next().unwrap_or_default())
        };
        if !valid_host || parsed.port() == Some(0) {
            return Err(());
        }
        // 保序去重并限制列表最多 8 个地址，防止客户端 ICE 收集膨胀。
        if !urls.iter().any(|entry| entry == url) {
            urls.push(url.to_owned());
        }
        if urls.len() > 8 {
            return Err(());
        }
    }
    Ok(urls)
}

/// Axum HTTP 处理器：为已登录用户动态签发当前 ICE 配置与临时 TURN 凭证。
/// 无论鉴权失败、配置未就绪还是正常返回，均附加 `Cache-Control: private, no-store`。
pub(crate) async fn get(State(state): State<NativeState>, headers: HeaderMap) -> Response {
    let result = async {
        let user = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let unavailable =
            || ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "通话配置暂不可用");
        let ice = state
            .calls
            .ice
            .as_ref()
            .as_ref()
            .map_err(|_| unavailable())?;
        let payload = ice
            .response(user, (state.clock)())
            .map_err(|_| unavailable())?;
        Ok::<_, ApiError>(Json(V2Response::ok(payload)))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 验证 STUN/TURN URI 去重、IPv6 解析及非法协议/路径/端口/查询参数拦截。
    #[test]
    fn ice_configuration_checks_scheme_authority_and_transport() {
        assert_eq!(
            parse_urls(
                Some(" stun:a.example, stun:a.example , stuns:[2001:db8::1]:3478".into()),
                false
            )
            .unwrap(),
            ["stun:a.example", "stuns:[2001:db8::1]:3478"]
        );
        for url in [
            "turn:a.example",
            "stun:a.example/path",
            "stun:user@host",
            "stun:x#y",
            "stun:host:99999",
            "stun:host:",
            "stuns:[2001:db8::1]:",
            "stun:猫.example",
            "stun:ice_server.example",
            "stun:ice%2eexample",
            "stun:host?transport=tcp",
        ] {
            assert!(parse_urls(Some(url.into()), false).is_err());
        }
        assert!(parse_urls(Some("turns:relay.example:5349?transport=tcp".into()), true).is_ok());
        assert!(parse_urls(Some("turn:relay.example:?transport=udp".into()), true).is_err());
    }

    /// 验证 coturn HMAC-SHA1 测试向量、共享密钥不泄露以及缺失密钥时的配置拒收。
    #[test]
    fn turn_credential_uses_coturn_vector_without_the_server_secret() {
        let config = Config::from_lookup(|key| match key {
            "WEBRTC_STUN_URLS" => Some("stun:stun.example".into()),
            "WEBRTC_TURN_URLS" => Some("turn:relay.example?transport=udp".into()),
            "WEBRTC_TURN_SHARED_SECRET" => Some("fixture".into()),
            _ => None,
        })
        .unwrap();
        let response = config.response(42, 50).unwrap();
        assert_eq!(response["expires_at"], "1970-01-01T04:05:50Z");
        assert_eq!(
            response["ice_servers"][1],
            json!({
                "urls":["turn:relay.example?transport=udp"],"username":"14750:42","credential":"h7TVctYJAAhNujIfA0lO6lj/jXE="
            })
        );
        assert!(!response.to_string().contains("fixture"));
        assert_eq!(
            Config::from_lookup(|_| None)
                .unwrap()
                .response(42, 50)
                .unwrap(),
            json!({"ice_servers":[],"expires_at":null})
        );
        assert!(
            Config::from_lookup(
                |key| (key == "WEBRTC_TURN_URLS").then(|| "turn:relay.example".into())
            )
            .is_err()
        );
    }
}
