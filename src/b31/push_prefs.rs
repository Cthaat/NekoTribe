use std::collections::HashMap;
use std::net::IpAddr;

use super::{execute_json, B31OracleOp};
use axum::{
    extract::{Path, State},
    http::HeaderMap,
    routing::{delete, get},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;

use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
    posts::bookmark::interaction_actor,
};

pub const MAX_PUSH_SUBSCRIPTIONS_PER_USER: usize = 10;
pub const MAX_PUSH_ENDPOINT_BYTES: usize = 2048;
const BLOCKED_SUFFIXES: &[&str] = &["localhost", "local", "internal", "home.arpa", "onion"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionRecord {
    pub id: String,
    pub user_id: u64,
    pub platform: String,
    pub endpoint: String,
    pub endpoint_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_device_token: Option<bool>,
    pub user_agent: String,
    pub created_at: String,
    pub updated_at: String,
}

impl PushSubscriptionRecord {
    pub(super) fn public(
        id: String,
        user_id: u64,
        platform: &str,
        endpoint: &str,
        user_agent: String,
        created_at: String,
        updated_at: String,
    ) -> Result<Self, ApiError> {
        let (origin, endpoint_hash, has_device_token, user_agent) = match platform {
            "web_push" => {
                let url = Url::parse(endpoint).map_err(|_| super::unavailable())?;
                if url.scheme() != "https" || url.host_str().is_none() {
                    return Err(super::unavailable());
                }
                (
                    url.origin().ascii_serialization(),
                    Some(hex::encode(Sha256::digest(endpoint.as_bytes()))),
                    None,
                    user_agent,
                )
            }
            "fcm" | "apns" => (String::new(), None, Some(true), String::new()),
            _ => return Err(super::unavailable()),
        };
        Ok(Self {
            id,
            user_id,
            platform: platform.into(),
            endpoint: origin,
            endpoint_hash,
            has_device_token,
            user_agent,
            created_at,
            updated_at,
        })
    }
}

// Keep missing fields distinct from explicit nulls, including on mixed-platform requests.
#[derive(Clone, Deserialize)]
#[serde(transparent)]
pub struct PushSubscriptionInput(Value);

impl std::fmt::Debug for PushSubscriptionInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PushSubscriptionInput([redacted])")
    }
}

pub(super) struct PushTarget {
    pub platform: &'static str,
    pub endpoint: Option<String>,
    pub device_token: Option<String>,
    pub keys: PushKeysInput,
    pub user_agent: String,
}

pub(super) fn valid_device_token(platform: &str, token: &str) -> bool {
    match platform {
        "fcm" => {
            (1..=4000).contains(&token.len())
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_:-".contains(&b))
        }
        "apns" => token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()),
        _ => false,
    }
}

impl PushSubscriptionInput {
    pub(super) fn validate(self, fallback: &str) -> Result<PushTarget, ApiError> {
        let invalid = || ApiError::unprocessable("推送平台或设备令牌无效");
        let body = self.0.as_object().ok_or_else(invalid)?;
        let platform = match body.get("platform") {
            None => "web_push",
            Some(value) => value.as_str().ok_or_else(invalid)?,
        };
        if platform == "web_push" {
            if body.contains_key("deviceToken") {
                return Err(ApiError::unprocessable("Web Push 不接受设备令牌"));
            }
            let endpoint = validate_push_endpoint(
                body.get("endpoint")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            )?;
            let raw_keys = body
                .get("keys")
                .filter(|v| v.is_object())
                .ok_or_else(invalid)?;
            let keys = PushKeysInput::deserialize(raw_keys)
                .map_err(|_| ApiError::unprocessable("Push keys 缺失"))?;
            validate_push_keys(&keys)?;
            let ua = match body.get("userAgent") {
                None | Some(Value::Null) => fallback,
                Some(value) => value.as_str().unwrap_or_default(),
            };
            return Ok(PushTarget {
                platform: "web_push",
                endpoint: Some(endpoint),
                device_token: None,
                keys,
                user_agent: ua
                    .replace(['\r', '\n'], " ")
                    .trim()
                    .chars()
                    .take(256)
                    .collect(),
            });
        }
        let token = body
            .get("deviceToken")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        if body.contains_key("endpoint")
            || body.contains_key("keys")
            || !valid_device_token(platform, token)
        {
            return Err(invalid());
        }
        let (platform, token) = if platform == "apns" {
            ("apns", token.to_ascii_lowercase())
        } else {
            ("fcm", token.to_owned())
        };
        Ok(PushTarget {
            platform,
            endpoint: None,
            device_token: Some(token),
            user_agent: String::new(),
            keys: PushKeysInput {
                p256dh: "-".into(),
                auth: "-".into(),
            },
        })
    }
}

struct StoredSubscription {
    target: PushTarget,
    record: PushSubscriptionRecord,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PushKeysInput {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPrefs {
    pub user_id: u64,
    pub mentions: bool,
    pub replies: bool,
    pub likes: bool,
    pub follows: bool,
    pub direct_messages: bool,
    pub group_events: bool,
    pub push_enabled: bool,
    pub quiet_hours_enabled: bool,
    pub quiet_start: String,
    pub quiet_end: String,
    pub timezone: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPrefsPatch {
    pub mentions: Option<bool>,
    pub replies: Option<bool>,
    pub likes: Option<bool>,
    pub follows: Option<bool>,
    pub direct_messages: Option<bool>,
    pub group_events: Option<bool>,
    pub push_enabled: Option<bool>,
    pub quiet_hours_enabled: Option<bool>,
    pub quiet_start: Option<String>,
    pub quiet_end: Option<String>,
    pub timezone: Option<String>,
}

impl NotificationPrefs {
    pub fn default_for(user_id: u64) -> Self {
        Self {
            user_id,
            mentions: true,
            replies: true,
            likes: true,
            follows: true,
            direct_messages: true,
            group_events: true,
            push_enabled: true,
            quiet_hours_enabled: false,
            quiet_start: "22:00".into(),
            quiet_end: "07:00".into(),
            timezone: "UTC".into(),
            updated_at: "1970-01-01T00:00:00Z".into(),
        }
    }
}

#[derive(Default)]
pub struct PushPrefsStore {
    subs: HashMap<String, StoredSubscription>,
    prefs: HashMap<u64, NotificationPrefs>,
}

fn is_valid_dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    if bytes.is_empty() || bytes.len() > 63 {
        return false;
    }
    bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

pub fn validate_push_endpoint(raw: &str) -> Result<String, ApiError> {
    let err = |msg: &str| ApiError::unprocessable(msg);
    if raw.is_empty() || raw.len() > MAX_PUSH_ENDPOINT_BYTES {
        return Err(err("Push endpoint 无效或过长"));
    }
    if raw.bytes().any(|b| b <= 0x20 || b == 0x7f || b == b'\\') {
        return Err(err("Push endpoint 包含非法字符"));
    }
    let lower = raw.to_ascii_lowercase();
    if !lower.starts_with("https://") {
        return Err(err("Push endpoint 必须为 HTTPS"));
    }
    let rest = &raw["https://".len()..];
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains('%')
        || authority.ends_with(':')
    {
        return Err(err("Push endpoint 禁止内嵌凭据或非法权威段"));
    }
    let mut parsed = Url::parse(raw).map_err(|_| err("Push endpoint URL 格式错误"))?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(err("Push endpoint 必须为无凭据 HTTPS URL"));
    }
    if parsed.port().is_some_and(|p| p != 443) {
        return Err(err("Push endpoint 仅允许默认 443 端口"));
    }
    let host_raw = parsed.host_str().ok_or_else(|| err("缺少主机名"))?;
    let host = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 || host.parse::<IpAddr>().is_ok() || !host.contains('.')
    {
        return Err(err("Push endpoint 禁止裸 IP 或单标签主机"));
    }
    if BLOCKED_SUFFIXES
        .iter()
        .any(|s| host == *s || host.ends_with(&format!(".{s}")))
    {
        return Err(err("Push endpoint 主机受 SSRF 策略禁止"));
    }
    if !host.split('.').all(is_valid_dns_label) {
        return Err(err("Push endpoint 主机名格式错误"));
    }
    parsed
        .set_host(Some(&host))
        .map_err(|_| err("Push endpoint 主机名格式错误"))?;
    parsed.set_fragment(None);
    if parsed.as_str().len() > MAX_PUSH_ENDPOINT_BYTES {
        return Err(err("Push endpoint 过长"));
    }
    Ok(parsed.into())
}

pub fn validate_push_keys(keys: &PushKeysInput) -> Result<(), ApiError> {
    let valid_b64 = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    if !valid_b64(&keys.p256dh) || !valid_b64(&keys.auth) {
        return Err(ApiError::unprocessable("Push key 必须为无填充 Base64URL"));
    }
    let p_bytes = URL_SAFE_NO_PAD
        .decode(&keys.p256dh)
        .map_err(|_| ApiError::unprocessable("keys.p256dh Base64URL 无效"))?;
    if p_bytes.len() != 65 || p_bytes[0] != 0x04 {
        return Err(ApiError::unprocessable(
            "keys.p256dh 必须为 65 字节未压缩 P-256 公钥",
        ));
    }
    let a_bytes = URL_SAFE_NO_PAD
        .decode(&keys.auth)
        .map_err(|_| ApiError::unprocessable("keys.auth Base64URL 无效"))?;
    if a_bytes.len() != 16 {
        return Err(ApiError::unprocessable("keys.auth 必须为 16 字节"));
    }
    Ok(())
}

pub fn parse_hh_mm_minutes(raw: &str) -> Result<u32, ApiError> {
    let bytes = raw.as_bytes();
    if bytes.len() != 5
        || bytes[2] != b':'
        || !bytes[..2].iter().chain(&bytes[3..]).all(u8::is_ascii_digit)
    {
        return Err(ApiError::unprocessable("时间格式必须为 HH:MM"));
    }
    let h: u32 = raw[0..2]
        .parse()
        .map_err(|_| ApiError::unprocessable("时间格式必须为 HH:MM"))?;
    let m: u32 = raw[3..5]
        .parse()
        .map_err(|_| ApiError::unprocessable("时间格式必须为 HH:MM"))?;
    if h > 23 || m > 59 {
        return Err(ApiError::unprocessable("时间超出 00:00-23:59"));
    }
    Ok(h * 60 + m)
}

pub fn resolve_iana_timezone(tz: &str) -> Option<jiff::tz::TimeZone> {
    if tz.is_empty() || tz.len() > 64 || tz == "Local" {
        return None;
    }
    jiff::tz::TimeZone::get(tz)
        .ok()
        .filter(|zone| !zone.is_unknown())
}

pub fn is_in_quiet_hours(
    utc_time: DateTime<Utc>,
    prefs: &NotificationPrefs,
) -> Result<bool, ApiError> {
    if !prefs.quiet_hours_enabled {
        return Ok(false);
    }
    let zone = resolve_iana_timezone(&prefs.timezone)
        .ok_or_else(|| ApiError::unprocessable("timezone 必须为合法 IANA 时区标识"))?;
    let stamp = jiff::Timestamp::from_second(utc_time.timestamp())
        .map_err(|_| ApiError::unprocessable("无效时间戳"))?;
    let local = zone.to_datetime(stamp);
    let now_min = local.hour() as u32 * 60 + local.minute() as u32;
    let start = parse_hh_mm_minutes(&prefs.quiet_start)?;
    let end = parse_hh_mm_minutes(&prefs.quiet_end)?;
    if start == end {
        return Ok(true);
    }
    if start < end {
        Ok(now_min >= start && now_min < end)
    } else {
        Ok(now_min >= start || now_min < end)
    }
}

impl PushPrefsStore {
    pub fn list_subs(&self, user_id: u64) -> Vec<PushSubscriptionRecord> {
        let mut items: Vec<_> = self
            .subs
            .values()
            .map(|s| &s.record)
            .filter(|s| s.user_id == user_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        items
    }

    pub fn upsert_sub(
        &mut self,
        user_id: u64,
        input: PushSubscriptionInput,
        ua_header: &str,
    ) -> Result<PushSubscriptionRecord, ApiError> {
        let mut target = input.validate(ua_header)?;
        let now = Utc::now().to_rfc3339();
        if let Some(existing) = self.subs.values_mut().find(|s| {
            if target.device_token.is_some() {
                s.target.device_token == target.device_token
            } else {
                s.target.endpoint == target.endpoint
            }
        }) {
            if existing.record.user_id != user_id || existing.target.platform != target.platform {
                return Err(ApiError::unprocessable("请先解除原订阅，再重新登记"));
            }
            if target.user_agent.is_empty() {
                target.user_agent.clone_from(&existing.record.user_agent);
            }
            existing.record.user_agent.clone_from(&target.user_agent);
            existing.record.updated_at = now;
            existing.target = target;
            return Ok(existing.record.clone());
        }
        if self
            .subs
            .values()
            .filter(|s| s.record.user_id == user_id)
            .count()
            >= MAX_PUSH_SUBSCRIPTIONS_PER_USER
        {
            return Err(ApiError::unprocessable("单个用户最多绑定 10 个 Push 订阅"));
        }
        let id = Uuid::new_v4().simple().to_string();
        let record = PushSubscriptionRecord::public(
            id.clone(),
            user_id,
            target.platform,
            target.endpoint.as_deref().unwrap_or_default(),
            target.user_agent.clone(),
            now.clone(),
            now,
        )?;
        self.subs.insert(
            id,
            StoredSubscription {
                target,
                record: record.clone(),
            },
        );
        Ok(record)
    }

    pub fn remove_sub(&mut self, user_id: u64, id: &str) -> Result<Value, ApiError> {
        let owned = self
            .subs
            .get(id)
            .is_some_and(|s| s.record.user_id == user_id);
        if !owned {
            return Err(ApiError::not_found("Push 订阅不存在"));
        }
        self.subs.remove(id);
        Ok(json!({ "deleted": true, "id": id }))
    }

    pub fn get_prefs(&self, user_id: u64) -> NotificationPrefs {
        self.prefs
            .get(&user_id)
            .cloned()
            .unwrap_or_else(|| NotificationPrefs::default_for(user_id))
    }

    pub fn patch_prefs(
        &mut self,
        user_id: u64,
        patch: NotificationPrefsPatch,
    ) -> Result<NotificationPrefs, ApiError> {
        let mut next = self.get_prefs(user_id);
        if let Some(v) = patch.mentions {
            next.mentions = v;
        }
        if let Some(v) = patch.replies {
            next.replies = v;
        }
        if let Some(v) = patch.likes {
            next.likes = v;
        }
        if let Some(v) = patch.follows {
            next.follows = v;
        }
        if let Some(v) = patch.direct_messages {
            next.direct_messages = v;
        }
        if let Some(v) = patch.group_events {
            next.group_events = v;
        }
        if let Some(v) = patch.push_enabled {
            next.push_enabled = v;
        }
        if let Some(v) = patch.quiet_hours_enabled {
            next.quiet_hours_enabled = v;
        }
        if let Some(ref s) = patch.quiet_start {
            parse_hh_mm_minutes(s)?;
            next.quiet_start = s.clone();
        }
        if let Some(ref s) = patch.quiet_end {
            parse_hh_mm_minutes(s)?;
            next.quiet_end = s.clone();
        }
        if let Some(ref tz) = patch.timezone {
            if resolve_iana_timezone(tz).is_none() {
                return Err(ApiError::unprocessable("timezone 必须为合法 IANA 时区标识"));
            }
            next.timezone = tz.clone();
        }
        next.updated_at = Utc::now().to_rfc3339();
        self.prefs.insert(user_id, next.clone());
        Ok(next)
    }
}

pub(crate) fn router() -> Router<NativeState> {
    Router::new()
        .route(
            "/api/v2/push/subscriptions",
            get(list_push).post(upsert_push),
        )
        .route("/api/v2/push/subscriptions/{id}", delete(delete_push))
        .route(
            "/api/v2/notifications/preferences",
            get(get_prefs).patch(patch_prefs),
        )
}

async fn list_push(
    State(state): State<NativeState>,
    headers: HeaderMap,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    execute_json(&state, B31OracleOp::ListPushSubs { user }).await
}

async fn upsert_push(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(input): Json<PushSubscriptionInput>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let ua = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    execute_json(
        &state,
        B31OracleOp::UpsertPushSub {
            user,
            input,
            fallback_ua: ua,
        },
    )
    .await
}

async fn delete_push(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    execute_json(&state, B31OracleOp::DeletePushSub { user, id }).await
}

async fn get_prefs(
    State(state): State<NativeState>,
    headers: HeaderMap,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    execute_json(&state, B31OracleOp::GetNotifPrefs { user }).await
}

async fn patch_prefs(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(patch): Json<NotificationPrefsPatch>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    execute_json(&state, B31OracleOp::PatchNotifPrefs { user, patch }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_keys() -> PushKeysInput {
        PushKeysInput {
            p256dh: "BBERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE".into(),
            auth: "IiIiIiIiIiIiIiIiIiIiIg".into(),
        }
    }

    #[test]
    fn ssrf_and_key_validation_match_contract() {
        assert!(validate_push_endpoint("https://fcm.googleapis.com/fcm/send/ok-1").is_ok());
        assert!(validate_push_endpoint("https://web.push.apple.com:443/ok-2").is_ok());
        for bad in [
            "http://fcm.googleapis.com/fcm/send/insecure",
            "https://user:pass@fcm.googleapis.com/fcm/send/creds",
            "https://127.0.0.1/push",
            "https://10.0.0.5/push",
            "https://169.254.169.254/latest/meta-data",
            "https://[::1]/push",
            "https://[::ffff:127.0.0.1]/push",
            "https://localhost/push",
            "https://push.service.local/notify",
            "https://push.cluster.internal/notify",
            "https://8.8.8.8/push",
            "https://fcm.googleapis.com:8443/fcm/send/custom",
        ] {
            assert_eq!(
                validate_push_endpoint(bad).unwrap_err().status(),
                axum::http::StatusCode::UNPROCESSABLE_ENTITY,
                "{bad}"
            );
        }
        assert!(validate_push_keys(&valid_keys()).is_ok());
        assert_eq!(
            validate_push_keys(&PushKeysInput {
                p256dh: "AxERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE".into(),
                auth: "IiIiIiIiIiIiIiIiIiIiIg".into(),
            }).unwrap_err().status(),
            axum::http::StatusCode::UNPROCESSABLE_ENTITY
        );
    }

    fn web(endpoint: &str) -> PushSubscriptionInput {
        let keys = valid_keys();
        PushSubscriptionInput(
            json!({"endpoint": endpoint, "keys": {"p256dh": keys.p256dh, "auth": keys.auth}}),
        )
    }

    #[test]
    fn endpoint_ownership_survives_aliases_and_changes_only_after_removal() {
        let mut store = PushPrefsStore::default();
        let canonical = "https://push.example.org/Device?a=B";
        let first = store
            .upsert_sub(
                7,
                web("https://PUSH.example.org.:443/tmp/%2e%2e/Device?a=B#ignore"),
                "original",
            )
            .unwrap();
        assert_eq!(first.endpoint, "https://push.example.org");
        assert_eq!(
            first.endpoint_hash.as_deref(),
            Some("d48c41cd25af2db1e201eef7011a4e6fc99225806d3811c4af3e6c393fdddcf5")
        );
        assert_eq!(
            store
                .upsert_sub(8, web(canonical), "other")
                .unwrap_err()
                .body()
                .code,
            42201
        );
        let list = serde_json::to_value(store.list_subs(7)).unwrap();
        assert_eq!(list[0]["platform"], "web_push");
        assert_eq!(list[0]["userAgent"], "original");
        assert!(list[0].get("hasDeviceToken").is_none());
        for secret in [
            "Device?",
            "p256dh",
            "auth",
            "deviceToken",
            &valid_keys().auth,
        ] {
            assert!(!list.to_string().contains(secret));
        }
        assert_eq!(
            store.upsert_sub(7, web(canonical), "owner").unwrap().id,
            first.id
        );
        store.remove_sub(7, &first.id).unwrap();
        assert_ne!(
            store.upsert_sub(8, web(canonical), "new").unwrap().id,
            first.id
        );
    }

    #[test]
    fn mobile_validation_rejects_mixed_targets_and_invalid_tokens() {
        assert!(valid_device_token("fcm", "x"));
        assert!(valid_device_token("fcm", &"Aa_:-09z".repeat(500)));
        for raw in ["", "a b", "x\n", "a.b", "令牌", &"x".repeat(4001)] {
            assert!(!valid_device_token("fcm", raw));
        }
        for raw in ["a".repeat(63), "a".repeat(65), "g".repeat(64)] {
            assert!(!valid_device_token("apns", &raw));
        }
        for body in [
            json!({"platform":"fcm","deviceToken":"token","keys":null}),
            json!({"platform":"apns","deviceToken":"A".repeat(64),"endpoint":null}),
            json!({"platform":"fcm","deviceToken":123}),
            json!({"platform":"apns","deviceToken":"x"}),
            json!({"platform":"unknown","deviceToken":"token"}),
            json!({"platform":null}),
            json!({"platform":"web_push","deviceToken":null}),
        ] {
            assert_eq!(
                PushSubscriptionInput(body)
                    .validate("")
                    .err()
                    .unwrap()
                    .body()
                    .code,
                42201
            );
        }
    }

    #[test]
    fn native_owner_platform_and_quota_are_global_across_targets() {
        let mut store = PushPrefsStore::default();
        let mobile = |platform: &str, token: &str| {
            PushSubscriptionInput(json!({
                "platform":platform, "deviceToken":token, "userAgent":token
            }))
        };
        let token = "AB".repeat(32);
        let lower = token.to_ascii_lowercase();
        let first = store.upsert_sub(1, mobile("apns", &token), &token).unwrap();
        let public = serde_json::to_value(&first).unwrap();
        assert_eq!(public["platform"], "apns");
        assert_eq!(public["hasDeviceToken"], true);
        assert_eq!(public["endpoint"], "");
        assert_eq!(public["endpointHash"], Value::Null);
        assert_eq!(public["userAgent"], "");
        assert!(!public.to_string().contains(&token));
        assert!(!public.to_string().contains(&lower));
        assert_eq!(
            store
                .upsert_sub(2, mobile("apns", &lower), "")
                .unwrap_err()
                .body()
                .code,
            42201
        );
        assert_eq!(
            store
                .upsert_sub(1, mobile("fcm", &lower), "")
                .unwrap_err()
                .body()
                .code,
            42201
        );
        for i in 1..10 {
            store
                .upsert_sub(1, mobile("fcm", &format!("fcm:device-{i}")), "")
                .unwrap();
        }
        assert_eq!(
            store.upsert_sub(1, mobile("apns", &lower), "").unwrap().id,
            first.id
        );
        assert_eq!(
            store
                .upsert_sub(1, web("https://push.example.org/new"), "")
                .unwrap_err()
                .body()
                .code,
            42201
        );
        let list = serde_json::to_string(&store.list_subs(1)).unwrap();
        assert!(!list.contains("fcm:device"));
        assert!(!list.contains("deviceToken"));
        store.remove_sub(1, &first.id).unwrap();
        assert!(store.upsert_sub(2, mobile("apns", &lower), "").is_ok());
    }

    #[test]
    fn quota_upsert_owner_delete_and_quiet_hours() {
        let mut store = PushPrefsStore::default();
        let first = store
            .upsert_sub(1, web("https://fcm.googleapis.com/fcm/send/ep-0"), "")
            .unwrap();
        for i in 1..10 {
            store
                .upsert_sub(
                    1,
                    web(&format!("https://fcm.googleapis.com/fcm/send/ep-{i}")),
                    "",
                )
                .unwrap();
        }
        assert_eq!(
            store
                .upsert_sub(1, web("https://fcm.googleapis.com/fcm/send/ep-10"), "")
                .unwrap_err()
                .status(),
            axum::http::StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            store.remove_sub(2, &first.id).unwrap_err().status(),
            axum::http::StatusCode::NOT_FOUND
        );
        assert!(store.remove_sub(1, &first.id).is_ok());

        let prefs = store
            .patch_prefs(
                7,
                NotificationPrefsPatch {
                    quiet_hours_enabled: Some(true),
                    quiet_start: Some("22:00".into()),
                    quiet_end: Some("07:00".into()),
                    timezone: Some("Asia/Shanghai".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(is_in_quiet_hours(
            "2026-12-01T15:30:00Z".parse::<DateTime<Utc>>().unwrap(),
            &prefs
        )
        .unwrap());
        assert!(is_in_quiet_hours(
            "2026-12-01T22:59:00Z".parse::<DateTime<Utc>>().unwrap(),
            &prefs
        )
        .unwrap());
        assert!(!is_in_quiet_hours(
            "2026-12-01T23:00:00Z".parse::<DateTime<Utc>>().unwrap(),
            &prefs
        )
        .unwrap());
    }
}
