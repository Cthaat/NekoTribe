// 实时通知与即时通信 WebSocket 接入、协议守门与双向路由模块。
// 职责：承载 WebSocket 握手鉴权（Origin/Token/会话保活）、Redis 广播帧准入校验，以及单连接内
// 客户端指令处理、多群聊房间订阅转发、私信/已读回执/正在输入/在线状态与 WebRTC 通话信令的并发调度。
// 关键不变量：所有来自 broker 的事件均先经频道隔离与严格字段白名单校验；下发任何业务消息前均复核
// 会话存活性与数据库读取权限；单连接最多订阅 64 个群聊频道，房间中继缓冲溢出立即断连防止客户端漏帧。

use crate::{
    auth::{
        sessions::{named_cookie, CorsPolicy, NativeState},
        TokenKind,
    },
    db::pool::OraclePool,
    httpx::errors::ApiError,
    notification_events::{typing_kind, TypingScope},
};
use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        OriginalUri, State,
    },
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
    Extension,
};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

/// 与 JavaScript `Number.MAX_SAFE_INTEGER`（2^53 - 1）对齐的安全 ID 上限。
pub(crate) const MAX_SOCKET_ID: u64 = 9_007_199_254_740_991;
/// 单条 WebSocket 连接允许同时加入的群聊频道上限，防止单连接占用过多订阅槽位。
const MAX_CHAT_CHANNELS: usize = 64;

/// 实时总线通用信封结构：`data` 保持借用 `RawValue`，便于先校验外层与频道再按需解析，并兼容非标准 UTF-16 转义。
#[derive(serde::Deserialize)]
struct NotificationEnvelope<'a> {
    #[serde(rename = "type")]
    kind: String,
    #[serde(borrow)]
    data: &'a serde_json::value::RawValue,
    timestamp: serde_json::Number,
    #[serde(default)]
    room: Option<String>,
}

/// 校验 JSON 数值是否为 `1..=MAX_SOCKET_ID` 范围内的精确整数。
fn positive_socket_id(value: &Value) -> Option<u64> {
    let id = value.as_f64()?;
    ((1.0..=MAX_SOCKET_ID as f64).contains(&id) && id.fract() == 0.0).then_some(id as u64)
}

/// 从客户端房间指令中提取频道 ID：同时兼容 `channelId` 与 `channel_id`，并接受数字或纯数字字符串。
fn command_channel_id(data: &Value) -> Option<u64> {
    let primary = &data["channelId"];
    let value = if primary.is_null() {
        &data["channel_id"]
    } else {
        primary
    };
    positive_socket_id(value).or_else(|| {
        value
            .as_str()?
            .parse()
            .ok()
            .filter(|id| (1..=MAX_SOCKET_ID).contains(id))
    })
}

/// 校验私信类事件帧并提取 `(conversation_id, message_id, is_deleted)`。
/// 编辑/删除分支强制仅允许三个白名单字段；新消息分支核验外层与内嵌 `direct_message` 的会话 ID 一致。
fn direct_message_ids(event: &NotificationEnvelope<'_>) -> Option<(u64, u64, bool)> {
    let deleted = event.kind == "direct_message_deleted";
    let receipt_refresh = deleted || event.kind == "direct_message_updated";
    if (!receipt_refresh && event.kind != "direct_message") || !valid_timestamp(&event.timestamp) {
        return None;
    }
    let data = serde_json::from_str::<Value>(event.data.get()).ok()?;
    let conversation = positive_socket_id(&data["conversation_id"])?;
    if receipt_refresh {
        let fields = data.as_object()?;
        if fields.keys().any(|key| !matches!(key.as_str(), "conversation_id" | "message_id" | "server_id")) { return None; }
        if fields.get("server_id").is_some_and(|value| value.as_str().is_none_or(str::is_empty)) { return None; }
        let message = positive_socket_id(&data["message_id"])?;
        return Some((conversation, message, deleted));
    }
    let message = &data["direct_message"];
    let message_id = positive_socket_id(&message["message_id"])?;
    (positive_socket_id(&message["conversation_id"]) == Some(conversation))
        .then_some((conversation, message_id, false))
}

/// 校验可选字段 `server_id` 若存在则必须为非空字符串。
fn valid_server_id(fields: &serde_json::Map<String, Value>) -> bool {
    fields
        .get("server_id")
        .is_none_or(|id| id.as_str().is_some_and(|id| !id.is_empty()))
}

/// 正在输入状态的目标作用域（私信会话或群聊频道）。
#[derive(Clone, Copy)]
enum TypingTarget {
    Direct(u64),
    Channel(u64),
}

/// 提取互斥的输入状态目标：仅当 `conversation_id` 与 `channel_id` 恰好出现其一且为合法正整数时通过。
fn typing_target(data: &Value) -> Option<TypingTarget> {
    match (data.get("conversation_id"), data.get("channel_id")) {
        (Some(id), None) => positive_socket_id(id).map(TypingTarget::Direct),
        (None, Some(id)) => positive_socket_id(id).map(TypingTarget::Channel),
        _ => None,
    }
}

/// 校验客户端上行 typing 指令的 `data` 负载：严禁携带目标 ID 以外的任何额外字段（防伪造 `user_id`）。
fn typing_command(data: &Value) -> Option<TypingTarget> {
    if data.as_object()?.len() != 1 {
        return None;
    }
    typing_target(data)
}

/// 严格校验精简协议帧的顶层结构：只允许 `type`、`timestamp`、`data` 三个键，防止附加 `room` 等意外字段。
fn strict_detail_data(event: &NotificationEnvelope<'_>, body: &[u8]) -> Option<Value> {
    if !valid_timestamp(&event.timestamp) {
        return None;
    }
    let mut frame = serde_json::from_slice::<Value>(body).ok()?;
    let fields = frame.as_object_mut()?;
    if fields.len() != 3 || !fields.contains_key("type") || !fields.contains_key("timestamp") {
        return None;
    }
    fields.remove("data")
}

/// 解析并严格校验总线上的 typing 事件，返回 `(目标作用域, 触发用户 ID)`。
fn typing_event(event: &NotificationEnvelope<'_>, body: &[u8]) -> Option<(TypingTarget, u64)> {
    typing_kind(&event.kind)?;
    let data = strict_detail_data(event, body)?;
    let fields = data.as_object()?;
    if !valid_server_id(fields)
        || fields.keys().any(|key| !matches!(key.as_str(), "user_id" | "conversation_id" | "channel_id" | "server_id"))
    {
        return None;
    }
    Some((typing_target(&data)?, positive_socket_id(&data["user_id"])?))
}

/// 解析并严格校验私信已读游标更新事件，返回 `(conversation_id, reader_id, last_read_message_id)`。
fn direct_read_ids(event: &NotificationEnvelope<'_>, body: &[u8]) -> Option<(u64, u64, u64)> {
    if event.kind != "direct_read_updated" {
        return None;
    }
    let data = strict_detail_data(event, body)?;
    let fields = data.as_object()?;
    if !valid_server_id(fields)
        || fields.keys().any(|key| !matches!(key.as_str(), "conversation_id" | "reader_id" | "last_read_message_id" | "server_id"))
    {
        return None;
    }
    Some((
        positive_socket_id(&data["conversation_id"])?,
        positive_socket_id(&data["reader_id"])?,
        positive_socket_id(&data["last_read_message_id"])?,
    ))
}

/// 群聊频道订阅帧准入校验：核对可选 `room` 匹配目标频道，分别放行频道 typing 事件与 6 类合法群聊消息事件。
pub(crate) fn valid_chat_event(channel_id: u64, body: &[u8]) -> bool {
    let Ok(event) = serde_json::from_slice::<NotificationEnvelope<'_>>(body) else {
        return false;
    };
    if event.room.as_deref().is_some_and(|room| room != format!("chat:channel:{channel_id}")) {
        return false;
    }
    // 群聊 typing 事件走严格三键顶层结构，且作用域必须精确命中当前频道 ID。
    if typing_kind(&event.kind).is_some() {
        return matches!(typing_event(&event, body), Some((TypingTarget::Channel(id), _)) if id == channel_id);
    }
    if !matches!(
        event.kind.as_str(),
        "chat_message"
            | "chat_message_updated"
            | "chat_message_deleted"
            | "chat_reaction_updated"
            | "chat_channel_updated"
            | "room_message"
    ) || !valid_timestamp(&event.timestamp)
    {
        return false;
    }
    serde_json::from_str::<Value>(event.data.get())
        .is_ok_and(|data| positive_socket_id(&data["channel_id"]) == Some(channel_id))
}

/// 校验未读摘要失效提示帧：要求顶层严格三键且 `data` 仅含非空 `server_id`（拒绝未知字段）。
fn summary_hint(event: &NotificationEnvelope<'_>, body: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Source {
        server_id: String,
    }
    event.kind == crate::unread_events::KIND
        && strict_detail_data(event, body).is_some()
        && serde_json::from_str::<Source>(event.data.get())
            .is_ok_and(|source| !source.server_id.is_empty())
}

/// 判断事件类型是否属于五类标准通知生命周期事件。
fn is_notification(kind: &str) -> bool {
    matches!(
        kind,
        "notification_created"
            | "notification_read_status_updated"
            | "notifications_read_status_updated"
            | "notification_deleted"
            | "notification_restored"
    )
}

/// 严格校验在线状态 `data` 对象：必须恰好包含 4 个合法字段，且 `hidden` 状态强制要求 `last_seen_at` 为 `null`。
fn valid_presence(raw: &str) -> bool {
    let Ok(data) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    if !data.as_object().is_some_and(|fields| fields.len() == 4) {
        return false;
    }
    let Some(id) = data.get("user_id").and_then(Value::as_u64) else {
        return false;
    };
    if id == 0
        || id > 9_007_199_254_740_991
        || data
            .get("server_id")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
    {
        return false;
    }
    let Some(status) = data.get("online_status").and_then(Value::as_str) else {
        return false;
    };
    let Some(last_seen) = data.get("last_seen_at") else {
        return false;
    };
    // 隐身状态绝不允许透出 last_seen_at，防止跨节点广播泄露用户最后活跃时间。
    match status {
        "hidden" => last_seen.is_null(),
        "online" | "offline" => last_seen.is_null() || last_seen.is_string(),
        _ => false,
    }
}

/// 校验事件时间戳是否为 `0..=MAX_SOCKET_ID` 范围内的精确整数。
fn valid_timestamp(timestamp: &serde_json::Number) -> bool {
    timestamp
        .as_f64()
        .is_some_and(|n| (0.0..=9_007_199_254_740_991.0).contains(&n) && n.fract() == 0.0)
}

/// 校验完整的 `presence_update` 广播帧。
fn valid_presence_frame(event: &NotificationEnvelope<'_>) -> bool {
    event.kind == "presence_update"
        && valid_presence(event.data.get())
        && valid_timestamp(&event.timestamp)
}

/// 校验本地签发的 `realtime_status` 系统通知结构：核对全部 5 个字段、归属用户及远端事件状态枚举。
/// 注意：此类型绝不允许经由 Redis broker 通道进入（由 `event_matches_channel` 阻断），仅在连接内本地状态通知使用。
fn valid_realtime_status(event: &NotificationEnvelope<'_>, user: u64) -> bool {
    if event.kind != "system_notification" || !valid_timestamp(&event.timestamp) {
        return false;
    }
    let Ok(data) = serde_json::from_str::<Value>(event.data.get()) else {
        return false;
    };
    data.as_object().is_some_and(|map| map.len() == 5)
        && data["code"] == "realtime_status"
        && user > 0
        && user <= 9_007_199_254_740_991
        && data["user_id"].as_u64() == Some(user)
        && data["server_id"].as_str().is_some_and(|v| !v.is_empty())
        && data["local_presence"] == true
        && matches!(
            data["remote_events"].as_str(),
            Some("connecting" | "connected" | "unavailable")
        )
}

/// 用户级订阅连接的 Redis 频道准入守门：
/// 严格隔离个人频道（通话/未读提示/通知/私信/已读/私信 typing）与全局在线状态频道（`ws:presence`），
/// 防止通过广播频道向用户注入伪造的系统通知或个人事件。
pub(crate) fn event_matches_channel(channel: &str, user_channel: &str, body: &[u8]) -> bool {
    let Ok(event) = serde_json::from_slice::<NotificationEnvelope<'_>>(body) else {
        return false;
    };
    // 快速验证 data 为 JSON 对象（不反序列化全文以保留原始通知转义）且时间戳有效。
    if !event.data.get().trim_start().starts_with('{') || !valid_timestamp(&event.timestamp) {
        return false;
    }
    if event.kind.starts_with("call_") {
        return channel == user_channel && crate::webrtc::valid_on_user_channel(channel, body);
    }
    (channel == user_channel && (summary_hint(&event, body) || is_notification(&event.kind) || direct_message_ids(&event).is_some()
        || direct_read_ids(&event, body).is_some() || matches!(typing_event(&event, body), Some((TypingTarget::Direct(_), _)))))
        || (channel == "ws:presence" && valid_presence_frame(&event))
}

/// 从 WebSocket 握手请求中按优先级提取访问令牌：Query `token` -> `Authorization: Bearer` -> `access_token` Cookie。
fn access_token(uri: &Uri, headers: &HeaderMap) -> String {
    let query = reqwest::Url::parse(&format!(
        "http://localhost/?{}",
        uri.query().unwrap_or_default()
    ))
    .expect("fixed URL");
    if let Some((_, token)) = query.query_pairs().find(|(key, _)| key == "token") {
        if !token.is_empty() {
            return token.into_owned();
        }
    }
    let header = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    static BEARER: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let bearer = BEARER
        .get_or_init(|| regex::Regex::new(r"(?i)^Bearer\s+").expect("fixed regex"))
        .replace(header, "")
        .trim()
        .to_owned();
    if !bearer.is_empty() {
        return bearer;
    }
    named_cookie(headers, "access_token").unwrap_or_default()
}

/// 校验 WebSocket 握手 `Origin` 头以抵御跨站 WebSocket 劫持（CSWSH）。
/// 无 `Origin` 头（非浏览器客户端）默认放行；否则依次匹配显式 CORS 白名单、规范化 HTTPS `site_base_url` 或同 Host 的 HTTP 源。
fn origin_allowed(headers: &HeaderMap, policy: &CorsPolicy, site_base_url: &str) -> bool {
    let Some(header) = headers.get("origin") else {
        return true;
    };
    let Ok(origin) = header.to_str() else {
        return false;
    };
    if policy.allows(origin) {
        return true;
    }
    let Ok(url) = reqwest::Url::parse(origin) else {
        return false;
    };
    // 拒绝附带路径/查询串或尾部斜杠的非规范 Origin 字符串。
    if url.origin().ascii_serialization() != origin {
        return false;
    }
    // 反向代理场景下 HTTPS 源仅允许严格匹配配置的公开站点根地址，不信任可伪造的代理头。
    if url.scheme() == "https" {
        return origin == site_base_url;
    }
    let host = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    url.scheme() == "http" && origin == format!("http://{host}")
}

/// WebSocket 升级入口：完成 Origin 防护、Token 鉴权、会话 `touch` 活跃校验及初始事件流订阅，
/// 限制单帧/单消息不超过 64 KiB 后移交全双工 `handle` 事件循环。
pub(crate) async fn upgrade(
    ws: WebSocketUpgrade,
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    pool: Option<Extension<OraclePool>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if !origin_allowed(&headers, &state.cors, state.storage_urls.site_base_url()) {
        return Err(ApiError::forbidden("Forbidden"));
    }
    let token = access_token(&uri, &headers);
    if token.is_empty() {
        return Err(ApiError::unauthorized("请先登录"));
    }
    let claims = state
        .codec
        .verify(&token, TokenKind::Access, (state.clock)())
        .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
    if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    let source = state.notification_source.as_ref().ok_or_else(|| {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    })?;
    // 握手阶段先建立个人事件订阅，若 Redis 不可用或槽位耗尽则直接以 503 拒绝升级。
    let events = source.subscribe(claims.user_id).await.map_err(|_| {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    })?;
    Ok(ws
        .max_message_size(65536)
        .max_frame_size(65536)
        .on_upgrade(move |socket| {
            handle(
                socket,
                state,
                token,
                claims.user_id,
                claims.session_id,
                events,
                pool.map(|Extension(pool)| pool),
            )
        }))
}

/// 复核长连接绑定的 Access Token 尚未过期、归属未漂移且服务端会话仍在库中有效。
async fn alive(state: &NativeState, token: &str, user: u64, session: &str) -> bool {
    let Ok(claims) = state
        .codec
        .verify(token, TokenKind::Access, (state.clock)())
    else {
        return false;
    };
    if claims.user_id != user || claims.session_id != session {
        return false;
    }
    state.repository.touch(&claims).await.is_ok_and(|n| n == 1)
}

/// 将 JSON 值序列化并附带 5 秒发送超时下发至 WebSocket 客户端。
async fn send(socket: &mut WebSocket, value: Value) -> bool {
    send_text(socket, value.to_string()).await
}

/// 带 5 秒写超时的文本帧发送辅助函数，防止半开连接无限阻塞主事件循环。
async fn send_text(socket: &mut WebSocket, text: String) -> bool {
    tokio::time::timeout(
        Duration::from_secs(5),
        socket.send(Message::Text(text.into())),
    )
    .await
    .is_ok_and(|r| r.is_ok())
}

/// 房间中继任务投递给主循环的内部消息：`membership` 标识订阅代际，`body == None` 表示频道刚订阅就绪。
struct RoomDelivery {
    channel: u64,
    membership: Arc<()>,
    body: Option<Vec<u8>>,
}

/// 单连接中某个已加入群聊房间的生命周期句柄，含代际标记、任务取消句柄与可观测性计数 RAII 守卫。
struct RoomMembership {
    marker: Arc<()>,
    task: tokio::task::AbortHandle,
    _observation: crate::observability::RoomObservation<'static>,
}

/// 单个群聊频道的订阅中继协程：断流后按 1 秒间隔自动重连，每次订阅成功后先投递 `body: None` 就绪信号，
/// 随后转发通过 `valid_chat_event` 校验的帧；若主循环通道满则直接退出，由主循环 `JoinSet` 监督并关闭连接。
async fn relay_room(
    channel: u64,
    membership: Arc<()>,
    source: Arc<dyn crate::notification_source::NotificationSource>,
    out: mpsc::Sender<RoomDelivery>,
) {
    loop {
        if let Ok(mut events) = source.subscribe_chat_channel(channel).await {
            // 发送就绪标记，通知主循环向客户端推送 `chat_channel_ready` 以便前端执行增量补拉。
            if out.try_send(RoomDelivery { channel, membership: membership.clone(), body: None }).is_err() {
                return;
            }
            while let Some(body) = events.recv().await {
                if body.len() <= 262144
                    && valid_chat_event(channel, &body)
                    && out
                        .try_send(RoomDelivery {
                            channel,
                            membership: membership.clone(),
                            body: Some(body),
                        })
                        .is_err()
                {
                    // The socket supervises each room task and closes on overflow.
                    // 主循环通过 JoinSet 监管房间任务，溢出退出将触发整条 WebSocket 连接关闭。
                    return;
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// 带 5 秒超时的群聊频道读权限复核，超时或仓储异常统一返回 `Err(())` 以便上层采取保守策略。
async fn room_access(state: &NativeState, user: u64, channel: u64) -> Result<bool, ()> {
    tokio::time::timeout(
        Duration::from_secs(5),
        state.repository.can_read_chat_channel(user, channel),
    )
    .await
    .map_err(|_| ())?
    .map_err(|_| ())
}

/// 带 5 秒超时查询私信会话的对端用户 ID，并过滤掉与自身相同的异常结果。
pub(crate) async fn typing_peer(state: &NativeState, user: u64, conversation: u64) -> Option<u64> {
    tokio::time::timeout(Duration::from_secs(5), state.repository.direct_typing_peer(user, conversation))
        .await.ok()?.ok()?.filter(|peer| *peer != user)
}

/// 按 `typing_start` 与 `typing_stop` 分别维护独立冷却时间的上行输入状态限流器。
#[derive(Default)]
struct TypingRate([Option<tokio::time::Instant>; 2]);

impl TypingRate {
    /// 检查指定类型输入事件是否已过契约最小间隔（`typing_min_interval_ms`），放行时刷新该槽位时间戳。
    fn take(&mut self, kind: &str, now: tokio::time::Instant) -> bool {
        let slot = &mut self.0[usize::from(kind == "typing_stop")];
        let interval = Duration::from_millis(crate::direct_read::contract().typing_min_interval_ms);
        if slot.is_some_and(|previous| now.duration_since(previous) < interval) {
            return false;
        }
        *slot = Some(now);
        true
    }
}

/// WebSocket 全双工主事件循环：
/// 并发协调 WebRTC 振铃超时、房间中继任务监控、30 秒会话保活、客户端上行指令、
/// 群聊房间事件授权下发与个人频道事件权限复核；退出时统一清理挂起的通话状态。
async fn handle(
    mut socket: WebSocket,
    state: NativeState,
    token: String,
    user: u64,
    session: String,
    mut events: mpsc::Receiver<Vec<u8>>,
    pool: Option<OraclePool>,
) {
    let metrics = crate::observability::metrics();
    // 连接级 RAII 守卫，函数任意路径返回时自动扣减活跃 WebSocket 连接计数。
    let _socket = metrics.socket();
    let mut calls = crate::webrtc::Socket::new();
    let now = || chrono::Utc::now().timestamp_millis();
    // 建连后立即推送包含当前 WebRTC 会话 ID 与用户 ID 的欢迎系统通知。
    let welcome = json!({
        "type": "system_notification",
        "data": {
            "message": "WebSocket connected",
            "session_id": calls.id(),
            "user_id": user,
        },
        "timestamp": now(),
    });
    if !send(&mut socket, welcome).await {
        return;
    }
    let mut interval = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(30),
        Duration::from_secs(30),
    );
    let Some(source) = state.notification_source.clone() else {
        return;
    };
    let mut rooms: HashMap<u64, RoomMembership> = HashMap::new();
    let mut typing_rate = TypingRate::default();
    let (room_tx, mut room_rx) = mpsc::channel::<RoomDelivery>(16);
    let mut room_tasks = JoinSet::new();
    loop {
        let call_deadline = calls.deadline();
        tokio::select! {
            // 1) WebRTC 来电/外呼振铃超时：自动触发过期清理与信令通知。
            _ = crate::webrtc::ring_timer(call_deadline) => {
                calls.expire(&state, user).await;
            },
            // 2) 房间中继监督：主动退房（is_cancelled）忽略，其余非预期退出（如背压溢出）立即断开连接。
            result = room_tasks.join_next(), if !room_tasks.is_empty() => {
                if !result.is_some_and(|result| result.is_err_and(|error| error.is_cancelled())) {
                    break;
                }
            }
            // 3) 周期会话保活：每 30 秒复核令牌与数据库会话状态，失效即断开。
            _ = interval.tick() => {
                if !alive(&state, &token, user, &session).await { break; }
            },
            // 4) 客户端上行帧处理：心跳、群聊进退房、正在输入发布及 WebRTC 控制指令。
            incoming = socket.recv() => {
                let text = match incoming {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Binary(_))) => continue,
                    _ => break,
                };
                if !alive(&state, &token, user, &session).await { break; }
                // 兼容非标准 JSON 的纯文本 ping 探测，其余非法 JSON 归为 Null 统一返回格式错误。
                let value = match serde_json::from_str::<Value>(&text) {
                    Ok(value) => value,
                    Err(_) if text.contains("ping") => json!({"type":"ping"}),
                    Err(_) => Value::Null,
                };
                let (kind, data) = match value["type"].as_str() {
                    Some("ping") => ("pong", json!({"timestamp": now()})),
                    Some("chat_leave_channel") => {
                        if let Some(room) = command_channel_id(&value["data"]).and_then(|id| rooms.remove(&id)) {
                            room.task.abort();
                        }
                        continue;
                    }
                    Some("chat_join_channel") => {
                        let Some(channel) = command_channel_id(&value["data"]) else {
                            if !send(&mut socket, json!({"type":"error","data":{"message":"channelId 参数错误"},"timestamp":now()})).await { break; }
                            continue;
                        };
                        match room_access(&state, user, channel).await {
                            Ok(true) if rooms.contains_key(&channel) || rooms.len() < MAX_CHAT_CHANNELS => {
                                // 幂等加入：仅当尚未订阅该频道时派生中继任务并登记房间指标守卫。
                                rooms.entry(channel).or_insert_with(|| {
                                    let membership = Arc::new(());
                                    let task = room_tasks.spawn(relay_room(channel, membership.clone(), source.clone(), room_tx.clone()));
                                    RoomMembership { marker: membership, task, _observation: metrics.room(channel) }
                                });
                                ("system_notification", json!({"message":"chat channel joined","channel_id":channel,"room":format!("chat:channel:{channel}")}))
                            }
                            Ok(true) => ("error", json!({"message":"加入的聊天频道已达上限","channel_id":channel})),
                            Ok(false) => ("error", json!({"message":"无权访问该聊天频道","channel_id":channel})),
                            Err(()) => ("error", json!({"message":"服务暂不可用","channel_id":channel})),
                        }
                    }
                    Some(raw_kind @ ("typing_start" | "typing_stop")) => {
                        // 严格要求上行帧仅含 type 与 data 两键，且经类型独立限流与私信/频道权限校验后才发布。
                        if !value.as_object().is_some_and(|fields| fields.len() == 2 && fields.contains_key("data")) { continue; }
                        let (Some(kind), Some(target), Some(publisher)) = (
                            typing_kind(raw_kind), typing_command(&value["data"]), &state.notification_publisher,
                        ) else { continue; };
                        if !typing_rate.take(kind, tokio::time::Instant::now()) { continue; }
                        let scope = match target {
                            TypingTarget::Direct(conversation) => {
                                let Some(recipient) = typing_peer(&state, user, conversation).await else { continue; };
                                TypingScope::Direct { conversation, recipient }
                            }
                            TypingTarget::Channel(channel) => {
                                if !rooms.contains_key(&channel) || room_access(&state, user, channel).await != Ok(true) { continue; }
                                TypingScope::Channel(channel)
                            }
                        };
                        let _ = publisher.publish_typing(scope, user, kind).await;
                        continue;
                    }
                    Some(kind) if crate::webrtc::control(kind) => {
                        if let Some(reply) = calls.incoming(&state, user, &value).await {
                            if !send(&mut socket, reply).await { break; }
                        }
                        continue;
                    }
                    Some(other) => ("error", json!({"message":"不支持的 WebSocket 消息类型","type":other})),
                    None => ("error", json!({"message":"消息格式错误"})),
                };
                if !send(&mut socket, json!({"type": kind, "data": data, "timestamp": now()})).await { break; }
            },
            // 5) 群聊房间事件下行：核对订阅代际、复核实时权限并按查看者视角裁剪/授权后下发。
            Some(delivery) = room_rx.recv() => {
                // 借助 Arc::ptr_eq 丢弃已退房或重新入房前旧中继任务残留在队列中的陈旧投递。
                if !rooms.get(&delivery.channel).is_some_and(|room| Arc::ptr_eq(&room.marker, &delivery.membership)) {
                    continue;
                }
                if !alive(&state, &token, user, &session).await { break; }
                // 若用户被踢出群组或频道改为私密导致权限失效，立即撤销本地订阅并终止中继任务。
                if room_access(&state, user, delivery.channel).await != Ok(true) {
                    if let Some(room) = rooms.remove(&delivery.channel) {
                        room.task.abort();
                    }
                    continue;
                }
                let Some(body) = delivery.body else {
                    if !send(&mut socket, json!({"type":"system_notification","data":{
                        "code":"chat_channel_ready","channel_id":delivery.channel,
                        "room":format!("chat:channel:{}", delivery.channel)
                    },"timestamp":now()})).await { break; }
                    continue;
                };
                let Ok(event) = serde_json::from_slice::<NotificationEnvelope<'_>>(&body) else { continue; };
                let body = if let Some((TypingTarget::Channel(_), actor)) = typing_event(&event, &body) {
                    // 忽略自己发出的 typing 回环，并验证触发者同样具备该频道访问权限。
                    if actor == user || room_access(&state, actor, delivery.channel).await != Ok(true) { continue; }
                    body
                } else if let Some(pool) = pool.as_ref() {
                    // 按当前查看者重新执行可见性授权与个性化字段渲染，随后二次确认会话仍存活。
                    let Some(checked) = crate::chat_room_delivery::authorize(
                        pool, &state.storage_urls, user, delivery.channel, body,
                    ).await else { continue; };
                    if !alive(&state, &token, user, &session).await { break; }
                    checked
                } else if crate::chat_visibility::candidate_enabled() {
                    // 启用候选可见性策略却无数据库连接池时，采用 fail-closed 丢弃以防越权泄露。
                    continue;
                } else {
                    body
                };
                let Ok(text) = String::from_utf8(body) else { continue };
                if !send_text(&mut socket, text).await { break; }
            },
            // 6) 个人订阅流下行：处理 WebRTC 通话信令、通知、在线状态、私信/已读回执、私信 typing 与未读摘要提示。
            event = events.recv() => {
                let Some(body) = event else { break };
                if body.len() > 262144 { continue; }
                let Ok(value) = serde_json::from_slice::<NotificationEnvelope<'_>>(&body) else { continue };
                if value.kind.starts_with("call_") {
                    if !alive(&state, &token, user, &session).await { break; }
                    if calls.can_receive(&state, user, &body).await {
                        let Ok(text) = String::from_utf8(body) else { continue };
                        if !send_text(&mut socket, text).await { break; }
                    }
                    continue;
                }
                let direct = direct_message_ids(&value);
                let receipt = direct_read_ids(&value, &body);
                let typing = match typing_event(&value, &body) {
                    Some((TypingTarget::Direct(conversation), actor)) => Some((conversation, actor)),
                    _ => None,
                };
                // 再次校验事件白名单、时间戳、data 对象形态以及未读摘要特性开关，形成端到端纵深防御。
                if !valid_timestamp(&value.timestamp)
                    || !((crate::unread_summary::enabled() && summary_hint(&value, &body))
                        || is_notification(&value.kind) || valid_presence_frame(&value) || direct.is_some()
                        || receipt.is_some() || typing.is_some() || valid_realtime_status(&value, user))
                    || !value.data.get().trim_start().starts_with('{') { continue; }
                if !alive(&state, &token, user, &session).await { break; }
                // 私信事件投递前经仓储复核可见性与拉黑/删除约束，超时或失败保守丢弃。
                if let Some((conversation, message, deleted)) = direct {
                    if !matches!(tokio::time::timeout(Duration::from_secs(5),
                        state.repository.can_deliver_direct_message(user, conversation, message, deleted)).await, Ok(Ok(true))) {
                        continue;
                    }
                }
                // 已读回执投递前复核当前用户有权观测目标会话与阅读者的已读游标。
                if let Some((conversation, reader, cursor)) = receipt {
                    if !matches!(tokio::time::timeout(Duration::from_secs(5),
                        state.repository.can_deliver_direct_read(user, conversation, reader, cursor)).await, Ok(Ok(true))) {
                        continue;
                    }
                }
                // 私信 typing 需排除本人回环并核实触发者确为该会话的合法对端。
                if let Some((conversation, actor)) = typing {
                    if actor == user || typing_peer(&state, user, conversation).await != Some(actor) { continue; }
                }
                let Ok(text) = String::from_utf8(body) else { continue };
                if !send_text(&mut socket, text).await { break; }
            }
        }
    }
    // 连接结束时向 WebRTC 模块报告断连，释放当前连接持有的通话挂起或振铃状态。
    calls.disconnect(&state, user).await;
}

/// WebSocket 协议守门单元测试：覆盖 typing 限流与作用域隔离、跨端契约 broker 准入、
/// 代理后 Origin 校验、在线状态隐身防泄露及本地 realtime_status 严禁经 broker 注入等核心不变量。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typing_commands_have_one_scope_and_per_type_throttle() {
        assert!(typing_command(&json!({"conversation_id":9})).is_some());
        assert!(typing_command(&json!({"channel_id":9})).is_some());
        for data in [json!({"channel_id":"9"}), json!({"channel_id":9,"user_id":42}), json!({"channel_id":9,"conversation_id":1}), json!({"conversation_id":0})] {
            assert!(typing_command(&data).is_none());
        }
        let now = tokio::time::Instant::now();
        let mut limiter = TypingRate::default();
        assert!(limiter.take("typing_start", now));
        assert!(limiter.take("typing_stop", now));
        assert!(!limiter.take("typing_start", now + Duration::from_millis(1199)));
        assert!(limiter.take("typing_start", now + Duration::from_millis(1200)));
    }

    #[test]
    fn typing_and_receipts_only_admit_their_scoped_broker_channels() {
        let input = |kind, data| json!({"type":kind,"data":data,"timestamp":1}).to_string();
        let typing = |data| input("typing_start", data);
        let direct = typing(json!({"conversation_id":11,"user_id":9}));
        let room = typing(json!({"channel_id":7,"user_id":9}));
        let receipt = input("direct_read_updated", json!({"conversation_id":11,"reader_id":9,"last_read_message_id":13}));
        for frame in [&direct, &receipt] {
            assert!(event_matches_channel("ws:user:42", "ws:user:42", frame.as_bytes()));
            assert!(!event_matches_channel("ws:user:9", "ws:user:42", frame.as_bytes()));
            assert!(!event_matches_channel("ws:presence", "ws:user:42", frame.as_bytes()));
            assert!(!valid_chat_event(7, frame.as_bytes()));
        }
        assert!(valid_chat_event(7, room.as_bytes()));
        assert!(!valid_chat_event(9, room.as_bytes()));
        assert!(!event_matches_channel("ws:user:42", "ws:user:42", room.as_bytes()));
        let extra = input("direct_read_updated", json!({"conversation_id":11,"reader_id":9,"last_read_message_id":13,"unread_count":8}));
        assert!(!event_matches_channel("ws:user:42", "ws:user:42", extra.as_bytes()));
        let extra = br#"{"type":"typing_start","data":{"channel_id":7,"user_id":9},"timestamp":1,"room":"chat:channel:7"}"#;
        assert!(!valid_chat_event(7, extra));
    }
    #[test]
    fn broker_event_admission_follows_shared_contract() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../contracts/scenarios/notification-websocket.json"
        ))
        .unwrap();
        let cases = fixture["brokerCases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for entry in cases {
            let raw = entry["raw"].as_str().unwrap().as_bytes();
            let accepted = match entry["channel_id"].as_u64() {
                Some(channel) => valid_chat_event(channel, raw),
                None => event_matches_channel(entry["channel"].as_str().unwrap(), "ws:user:42", raw),
            };
            assert_eq!(accepted, entry["valid"].as_bool().unwrap(), "{}", entry["id"]);
        }
    }

    #[test]
    fn shared_remote_presence_rejects_extra_fields_and_invalid_clocks() {
        let fixture: Value =
            serde_json::from_str(include_str!("../contracts/scenarios/local-presence.json"))
                .unwrap();
        for case in fixture["remoteCases"].as_array().unwrap() {
            let body = case["frame"].to_string();
            assert_eq!(
                event_matches_channel("ws:presence", "ws:user:42", body.as_bytes()),
                case["valid"].as_bool().unwrap(),
                "{}",
                case["id"]
            );
        }
    }
    #[test]
    fn only_configured_public_https_origin_is_allowed_behind_proxy() {
        let mut headers = HeaderMap::new();
        headers.insert("host", "backend.internal:8080".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        let policy = CorsPolicy::default();
        let public = "https://neko.example:8443";
        for (origin, allowed) in [
            (public, true),
            ("https://neko.example", false),
            ("https://neko.example:8443/path", false),
            ("https://backend.internal:8080", false),
            ("http://backend.internal:8080", true),
        ] {
            headers.insert("origin", origin.parse().unwrap());
            assert_eq!(origin_allowed(&headers, &policy, public), allowed, "{origin}");
        }
    }

    #[test]
    fn channel_checks_preserve_notification_json_and_hide_last_seen() {
        let raw = br#"{"type":"notification_created","data":{"text":"\ud83d"},"timestamp":1}"#;
        let valid = br#"{"type":"presence_update","data":{"user_id":9,"online_status":"hidden","last_seen_at":null,"server_id":"peer"},"timestamp":1}"#;
        let leaked = br#"{"type":"presence_update","data":{"user_id":9,"online_status":"hidden","last_seen_at":"secret","server_id":"peer"},"timestamp":1}"#;
        assert!(event_matches_channel("ws:user:42", "ws:user:42", raw));
        assert!(!event_matches_channel("ws:presence", "ws:user:42", raw));
        assert!(event_matches_channel("ws:presence", "ws:user:42", valid));
        assert!(!event_matches_channel("ws:user:42", "ws:user:42", valid));
        assert!(!event_matches_channel("ws:presence", "ws:user:42", leaked));
        let dm = br#"{"type":"direct_message","data":{"conversation_id":12,"direct_message":{"conversation_id":12,"message_id":1}},"timestamp":1}"#;
        assert!(event_matches_channel("ws:user:42", "ws:user:42", dm));
        assert!(!event_matches_channel("ws:user:9", "ws:user:42", dm));
        assert!(!event_matches_channel("ws:presence", "ws:user:42", dm));
    }

    #[test]
    fn shared_local_presence_status_is_strict_and_never_accepted_from_broker() {
        let fixture: Value =
            serde_json::from_str(include_str!("../contracts/scenarios/local-presence.json"))
                .unwrap();
        for case in fixture["statusCases"].as_array().unwrap() {
            let body = json!({"type":"system_notification", "data":{"code":"realtime_status","user_id":42,"server_id":"instance","local_presence":case["local_presence"],"remote_events":case["remote_events"]},"timestamp":1234}).to_string();
            let event = serde_json::from_str::<NotificationEnvelope<'_>>(&body).unwrap();
            assert_eq!(
                valid_realtime_status(&event, 42),
                case["valid"].as_bool().unwrap(),
                "{}",
                case["id"]
            );
            assert!(!valid_realtime_status(&event, 9));
            assert!(!event_matches_channel(
                "ws:user:42",
                "ws:user:42",
                body.as_bytes()
            ));
            assert!(!event_matches_channel(
                "ws:presence",
                "ws:user:42",
                body.as_bytes()
            ));
        }
        for timestamp in [-1.0, 0.5, 9_007_199_254_740_992.0] {
            let body = json!({"type":"system_notification", "data":{"code":"realtime_status","user_id":42,"server_id":"instance","local_presence":true,"remote_events":"connected"},"timestamp":timestamp}).to_string();
            let event = serde_json::from_str::<NotificationEnvelope<'_>>(&body).unwrap();
            assert!(!valid_realtime_status(&event, 42));
        }
    }
}
