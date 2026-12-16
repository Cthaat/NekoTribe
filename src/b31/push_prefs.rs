// B3.1 Web Push 订阅管理与用户通知偏好设置模块。
// 提供订阅列表/幂等写入/属主删除及通知开关、免打扰时段（含跨午夜与 IANA 时区换算）的读写接口。
// 安全不变量：严格校验 Push Endpoint 防范 SSRF（强制 443 端口 HTTPS、禁裸 IP 与内网保留后缀），
// 严格校验未压缩 P-256 公钥与 16 字节认证密钥，且敏感密钥字段在序列化响应时始终跳过不回传。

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

/// 单个用户最多允许绑定的 Web Push 订阅设备数。
pub const MAX_PUSH_SUBSCRIPTIONS_PER_USER: usize = 10;
/// Push Endpoint URL 允许的最大字节长度。
pub const MAX_PUSH_ENDPOINT_BYTES: usize = 2048;
/// 受 SSRF 防护策略禁止的内网及保留顶级域名后缀清单。
const BLOCKED_SUFFIXES: &[&str] = &["localhost", "local", "internal", "home.arpa", "onion"];

/// 存储并对外返回的 Web Push 订阅记录；敏感加密密钥字段已标记 `#[serde(skip)]` 防止泄露。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionRecord {
    pub id: String,
    pub user_id: u64,
    pub endpoint: String,
    pub user_agent: String,
    pub created_at: String,
    pub updated_at: String,
    /// 客户端未压缩 P-256 公钥（Base64URL），仅服务端留存不随响应序列化。
    #[serde(skip)]
    p256dh: String,
    /// 客户端 16 字节认证密钥（Base64URL），仅服务端留存不随响应序列化。
    #[serde(skip)]
    auth: String,
}

/// 创建或更新 Web Push 订阅的请求体。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushSubscriptionInput {
    pub endpoint: String,
    pub keys: PushKeysInput,
    pub user_agent: Option<String>,
}

/// Web Push 加密协商所需的密钥对输入。
#[derive(Debug, Clone, Deserialize)]
pub struct PushKeysInput {
    pub p256dh: String,
    pub auth: String,
}

/// 用户的通知渠道开关与免打扰时段配置。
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
    /// 免打扰开始时间（`HH:MM`，按 `timezone` 解释）。
    pub quiet_start: String,
    /// 免打扰结束时间（`HH:MM`，按 `timezone` 解释）。
    pub quiet_end: String,
    /// IANA 时区标识，用于将 UTC 时间换算为本地时间判断免打扰窗口。
    pub timezone: String,
    pub updated_at: String,
}

/// 通知偏好局部更新（PATCH）载荷，仅应用传入的非 `None` 字段。
#[derive(Debug, Default, Deserialize)]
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
    /// 构造指定用户的默认通知偏好：开启全部常规提醒、关闭免打扰（预设 22:00-07:00 UTC）。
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

/// 进程内 Push 订阅与通知偏好存储仓库。
#[derive(Default)]
pub struct PushPrefsStore {
    subs: HashMap<String, PushSubscriptionRecord>,
    prefs: HashMap<u64, NotificationPrefs>,
}

/// 获取全局共享的 `PushPrefsStore` 互斥单例。
fn shared_store() -> &'static Arc<Mutex<PushPrefsStore>> {
    static STORE: OnceLock<Arc<Mutex<PushPrefsStore>>> = OnceLock::new();
    STORE.get_or_init(|| Arc::new(Mutex::new(PushPrefsStore::default())))
}

/// 校验单个 DNS 标签是否符合 RFC 规范：1-63 字节、首尾为 ASCII 字母或数字、中间允许连字符。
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

/// 校验并规范化 Web Push 推送端点 URL，执行多层 SSRF 防护并返回剥离 fragment 后的 URL。
pub fn validate_push_endpoint(raw: &str) -> Result<String, ApiError> {
    let err = |msg: &str| ApiError::unprocessable(msg);
    if raw.is_empty() || raw.len() > MAX_PUSH_ENDPOINT_BYTES {
        return Err(err("Push endpoint 无效或过长"));
    }
    // 拦截空白符、控制字符与反斜杠，避免不同 HTTP 客户端解析差异引入走私风险。
    if raw.bytes().any(|b| b <= 0x20 || b == 0x7f || b == b'\\') {
        return Err(err("Push endpoint 包含非法字符"));
    }
    let lower = raw.to_ascii_lowercase();
    if !lower.starts_with("https://") {
        return Err(err("Push endpoint 必须为 HTTPS"));
    }
    // 在 URL 解析前对原始 authority 段做预检查，拒绝内嵌 userinfo、百分号编码或空端口尾冒号。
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
    // 仅允许默认 443 端口，阻止探测内网非标服务端口。
    if parsed.port().is_some_and(|p| p != 443) {
        return Err(err("Push endpoint 仅允许默认 443 端口"));
    }
    let host_raw = parsed.host_str().ok_or_else(|| err("缺少主机名"))?;
    // 去除 IPv6 方括号及 FQDN 末尾根点后统一转小写，防止以点号或大小写绕过黑名单。
    let host = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    // 禁止裸 IP（IPv4/IPv6）和无点号的单标签内网主机名。
    if host.is_empty() || host.len() > 253 || host.parse::<IpAddr>().is_ok() || !host.contains('.')
    {
        return Err(err("Push endpoint 禁止裸 IP 或单标签主机"));
    }
    // 拦截保留/内网后缀（如 `.local`、`.internal`、`localhost`、`.onion`）。
    if BLOCKED_SUFFIXES
        .iter()
        .any(|s| host == *s || host.ends_with(&format!(".{s}")))
    {
        return Err(err("Push endpoint 主机受 SSRF 策略禁止"));
    }
    if !host.split('.').all(is_valid_dns_label) {
        return Err(err("Push endpoint 主机名格式错误"));
    }
    // 清除对服务端投递无意义的 fragment 片段以规范化去重键。
    parsed.set_fragment(None);
    Ok(parsed.into())
}

/// 校验 Web Push 加密密钥对：`p256dh` 须为 65 字节未压缩 P-256 公钥，`auth` 须为 16 字节，均为无填充 Base64URL。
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
    // 未压缩 SEC1 椭圆曲线点格式：首字节固定为 0x04，后跟 32 字节 X 与 32 字节 Y 坐标。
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

/// 解析 `HH:MM` 格式时间为当日自零点起的分钟数（`0..=1439`）。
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

/// 将受支持的 IANA 时区标识映射为相对 UTC 的固定秒偏移量；不受支持的标识返回 `None`。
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

/// 判断给定 UTC 时刻是否落入用户配置的免打扰时段内。
///
/// 支持同日窗口（`start < end`，左闭右开）与跨午夜窗口（`start > end`），起止相同则视作全天免打扰。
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
    // 起止时刻相等表示全天 24 小时免打扰。
    if start == end {
        return Ok(true);
    }
    if start < end {
        // 同日区间：`[start, end)`。
        Ok(now_min >= start && now_min < end)
    } else {
        // 跨午夜区间：`[start, 24:00) ∪ [00:00, end)`。
        Ok(now_min >= start || now_min < end)
    }
}

impl PushPrefsStore {
    /// 列出指定用户的全部 Push 订阅，按创建时间升序排列。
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

    /// 幂等新增或更新用户的 Web Push 订阅。
    ///
    /// 若同一用户已存在相同规范化 `endpoint`，原地刷新密钥与 UA 而不占用新配额；
    /// 否则校验单用户 10 条订阅上限后分配新 UUID 写入。
    pub fn upsert_sub(
        &mut self,
        user_id: u64,
        input: PushSubscriptionInput,
        ua_header: &str,
    ) -> Result<PushSubscriptionRecord, ApiError> {
        let endpoint = validate_push_endpoint(&input.endpoint)?;
        validate_push_keys(&input.keys)?;
        // 优先采纳请求体显式传入的 user_agent，否则回退到 HTTP 请求头，并限制最大 256 字符。
        let ua = input
            .user_agent
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ua_header.to_owned())
            .chars()
            .take(256)
            .collect::<String>();
        let now = Utc::now().to_rfc3339();

        // 同用户同端点命中时执行原地更新，避免重复绑定消耗配额。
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

    /// 删除指定用户的 Push 订阅；若订阅不存在或属于其他用户则统一返回 404。
    pub fn remove_sub(&mut self, user_id: u64, id: &str) -> Result<Value, ApiError> {
        let owned = self.subs.get(id).is_some_and(|s| s.user_id == user_id);
        if !owned {
            return Err(ApiError::not_found("Push 订阅不存在"));
        }
        self.subs.remove(id);
        Ok(json!({ "deleted": true, "id": id }))
    }

    /// 读取用户通知偏好，未曾配置时返回默认偏好快照。
    pub fn get_prefs(&self, user_id: u64) -> NotificationPrefs {
        self.prefs
            .get(&user_id)
            .cloned()
            .unwrap_or_else(|| NotificationPrefs::default_for(user_id))
    }

    /// 对用户通知偏好执行原子化局部更新：先在副本上校验并合并全部补丁字段，通过后再写回存储。
    pub fn patch_prefs(
        &mut self,
        user_id: u64,
        patch: NotificationPrefsPatch,
    ) -> Result<NotificationPrefs, ApiError> {
        // 基于副本应用补丁，确保任意时间/时区校验失败时原存储状态不受污染。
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

/// 构建 Web Push 订阅与通知偏好相关的 Axum 子路由。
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

/// `GET /api/v2/push/subscriptions`：获取当前用户的全部 Push 订阅列表。
async fn list_push(
    State(state): State<NativeState>,
    headers: HeaderMap,
) -> Result<Json<V2Response<Vec<PushSubscriptionRecord>>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(guard.list_subs(user))))
}

/// `POST /api/v2/push/subscriptions`：创建或刷新当前用户的 Push 订阅。
async fn upsert_push(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(input): Json<PushSubscriptionInput>,
) -> Result<Json<V2Response<PushSubscriptionRecord>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let ua = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let mut guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(guard.upsert_sub(user, input, ua)?)))
}

/// `DELETE /api/v2/push/subscriptions/{id}`：解绑当前用户指定的 Push 订阅。
async fn delete_push(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(guard.remove_sub(user, &id)?)))
}

/// `GET /api/v2/notifications/preferences`：获取当前用户的通知偏好设置。
async fn get_prefs(
    State(state): State<NativeState>,
    headers: HeaderMap,
) -> Result<Json<V2Response<NotificationPrefs>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(guard.get_prefs(user))))
}

/// `PATCH /api/v2/notifications/preferences`：局部修改当前用户的通知偏好与免打扰配置。
async fn patch_prefs(
    State(state): State<NativeState>,
    headers: HeaderMap,
    Json(patch): Json<NotificationPrefsPatch>,
) -> Result<Json<V2Response<NotificationPrefs>>, ApiError> {
    let user = interaction_actor(&state, &headers).await?;
    let mut guard = shared_store()
        .lock()
        .map_err(|_| ApiError::server_error("lock poisoned"))?;
    Ok(Json(V2Response::ok(guard.patch_prefs(user, patch)?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造测试用合法未压缩 P-256 公钥与 16 字节 auth 密钥输入。
    fn valid_keys() -> PushKeysInput {
        PushKeysInput {
            p256dh: "BBERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE".into(),
            auth: "IiIiIiIiIiIiIiIiIiIiIg".into(),
        }
    }

    /// 验证 Push 端点 SSRF 拦截规则与公钥/认证密钥格式校验契约。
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

    /// 验证订阅 10 条配额上限、跨用户删除隔离以及跨午夜东八区免打扰窗口边界判定。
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
