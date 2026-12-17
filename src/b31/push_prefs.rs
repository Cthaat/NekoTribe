use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex, OnceLock};

use axum::{
    extract::{Path, State},
    http::HeaderMap,
    routing::{delete, get},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, FixedOffset, Timelike, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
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
    pub endpoint: String,
    pub user_agent: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip)]
    p256dh: String,
    #[serde(skip)]
    auth: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionInput {
    pub endpoint: String,
    pub keys: PushKeysInput,
    pub user_agent: Option<String>,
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
    subs: HashMap<String, PushSubscriptionRecord>,
    prefs: HashMap<u64, NotificationPrefs>,
}

fn shared_store() -> &'static Arc<Mutex<PushPrefsStore>> {
    static STORE: OnceLock<Arc<Mutex<PushPrefsStore>>> = OnceLock::new();
    STORE.get_or_init(|| Arc::new(Mutex::new(PushPrefsStore::default())))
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
    parsed.set_fragment(None);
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
    if bytes.len() != 5 || bytes[2] != b':' {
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

pub fn resolve_iana_offset_seconds(tz: &str) -> Option<i32> {
    match tz {
        "UTC" | "Etc/UTC" | "GMT" | "Europe/London" => Some(0),
        "Europe/Paris" | "Europe/Berlin" => Some(3600),
        "Asia/Kolkata" => Some(5 * 3600 + 1800),
        "Asia/Bangkok" => Some(7 * 3600),
        "Asia/Shanghai" | "Asia/Singapore" | "Asia/Taipei" | "Asia/Hong_Kong" => Some(8 * 3600),
        "Asia/Tokyo" | "Asia/Seoul" => Some(9 * 3600),
        "Australia/Sydney" => Some(10 * 3600),
        "America/New_York" => Some(-5 * 3600),
        "America/Chicago" => Some(-6 * 3600),
        "America/Denver" => Some(-7 * 3600),
        "America/Los_Angeles" => Some(-8 * 3600),
        _ => None,
    }
}

pub fn is_in_quiet_hours(
    utc_time: DateTime<Utc>,
    prefs: &NotificationPrefs,
) -> Result<bool, ApiError> {
    if !prefs.quiet_hours_enabled {
        return Ok(false);
    }
    let offset_sec = resolve_iana_offset_seconds(&prefs.timezone)
        .ok_or_else(|| ApiError::unprocessable("timezone 必须为合法 IANA 时区标识"))?;
    let offset =
        FixedOffset::east_opt(offset_sec).ok_or_else(|| ApiError::unprocessable("无效时区偏移"))?;
    let local = utc_time.with_timezone(&offset);
    let now_min = local.hour() * 60 + local.minute();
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
        let endpoint = validate_push_endpoint(&input.endpoint)?;
        validate_push_keys(&input.keys)?;
        let ua = input
            .user_agent
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ua_header.to_owned())
            .chars()
            .take(256)
            .collect::<String>();
        let now = Utc::now().to_rfc3339();

        if let Some(existing) = self
            .subs
            .values_mut()
            .find(|s| s.user_id == user_id && s.endpoint == endpoint)
        {
            existing.p256dh = input.keys.p256dh;
            existing.auth = input.keys.auth;
            if !ua.is_empty() {
                existing.user_agent = ua;
            }
            existing.updated_at = now;
            return Ok(existing.clone());
        }

        let count = self.subs.values().filter(|s| s.user_id == user_id).count();
        if count >= MAX_PUSH_SUBSCRIPTIONS_PER_USER {
            return Err(ApiError::unprocessable("单个用户最多绑定 10 个 Push 订阅"));
        }

        let id = Uuid::new_v4().simple().to_string();
        let rec = PushSubscriptionRecord {
            id: id.clone(),
            user_id,
            endpoint,
            user_agent: ua,
            created_at: now.clone(),
            updated_at: now,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
        };
        self.subs.insert(id, rec.clone());
        Ok(rec)
    }

    pub fn remove_sub(&mut self, user_id: u64, id: &str) -> Result<Value, ApiError> {
        let owned = self.subs.get(id).is_some_and(|s| s.user_id == user_id);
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
            if resolve_iana_offset_seconds(tz).is_none() {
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
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::ListPushSubs { user })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(guard.list_subs(user)).unwrap_or_else(|_| json!([])),
    )))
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
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::UpsertPushSub {
            user,
            input: input.clone(),
            fallback_ua: ua.clone(),
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(guard.upsert_sub(user, input, &ua)?).unwrap_or(Value::Null),
    )))
}

async fn delete_push(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::DeletePushSub {
            user,
            id: id.clone(),
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(guard.remove_sub(user, &id)?)))
}

async fn get_prefs(
    State(state): State<NativeState>,
    headers: HeaderMap,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::GetNotifPrefs { user })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(guard.get_prefs(user)).unwrap_or(Value::Null),
    )))
}

async fn patch_prefs(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(patch): Json<NotificationPrefsPatch>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    if let Ok(crate::b31::oracle_store::B31OracleOutcome::Json(res)) = state
        .repository
        .run_b31_oracle(crate::b31::oracle_store::B31OracleOp::PatchNotifPrefs {
            user,
            patch: patch.clone(),
        })
        .await
    {
        return Ok(Json(V2Response::ok(res?)));
    }
    let mut guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(
        serde_json::to_value(guard.patch_prefs(user, patch)?).unwrap_or(Value::Null),
    )))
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

    #[test]
    fn quota_upsert_owner_delete_and_quiet_hours() {
        let mut store = PushPrefsStore::default();
        let first = store
            .upsert_sub(
                1,
                PushSubscriptionInput {
                    endpoint: "https://fcm.googleapis.com/fcm/send/ep-0".into(),
                    keys: valid_keys(),
                    user_agent: None,
                },
                "",
            )
            .unwrap();
        for i in 1..10 {
            store
                .upsert_sub(
                    1,
                    PushSubscriptionInput {
                        endpoint: format!("https://fcm.googleapis.com/fcm/send/ep-{i}"),
                        keys: valid_keys(),
                        user_agent: None,
                    },
                    "",
                )
                .unwrap();
        }
        assert_eq!(
            store
                .upsert_sub(
                    1,
                    PushSubscriptionInput {
                        endpoint: "https://fcm.googleapis.com/fcm/send/ep-10".into(),
                        keys: valid_keys(),
                        user_agent: None,
                    },
                    ""
                )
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
