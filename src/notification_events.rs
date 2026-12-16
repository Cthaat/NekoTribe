// 实时通知与即时通信事件发布模块。
// 职责：定义统一的事件发布抽象（NotificationPublisher）、各类实时帧的编码与安全校验逻辑，
// 以及基于 Redis Pub/Sub 的多实例发布实现（RedisNotificationPublisher / UserEventPublisher）。
// 关键不变量：所有 ID 与毫秒时间戳均限制在 JS 安全整数上限（2^53 - 1）内；每条发布帧附带
// 节点唯一 server_id；包含原始元数据标记的通知会无损序列化 RawValue 并剥离内部键。

use crate::cache::{redis::RedisPool, tags::REDIS_CHANNELS};
use serde_json::{json, Map, Value};
use std::{future::Future, pin::Pin, time::Duration};

/// 实时事件编码或发布失败时的统一不透明错误，向上游屏蔽底层 Redis 细节以便执行降级或返回 503。
#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("notification event unavailable")]
pub struct EventError;

/// 通知对象内部暂存原始 JSON 元数据的保留字段名；出站前必须剥离，严禁透出到客户端或消息总线。
pub(crate) const RAW_METADATA_KEY: &str = "__nekotribe_metadata_raw";

/// Serialize a notification while preserving otherwise valid JSON containing
/// JavaScript's unpaired UTF-16 escapes. The internal marker never leaves the server.
/// 将通知值序列化为原始 JSON 片段：若存在 `RAW_METADATA_KEY`，则将其作为 `RawValue`
/// 原样替换 `metadata` 字段并移除内部标记，避免重新解析破坏未配对 UTF-16 转义序列。
pub(crate) fn notification_json_raw(
    value: &Value,
) -> Result<Box<serde_json::value::RawValue>, EventError> {
    let mut fields = value.as_object().ok_or(EventError)?.clone();
    let raw = fields.remove(RAW_METADATA_KEY);
    if let Some(raw) = raw {
        // 以原始 JSON 片段承载 metadata，防止标准 serde_json::Value 往返导致非规范转义失真。
        let metadata =
            serde_json::value::RawValue::from_string(raw.as_str().ok_or(EventError)?.to_owned())
                .map_err(|_| EventError)?;
        fields.remove("metadata");
        #[derive(serde::Serialize)]
        struct Notification<'a> {
            #[serde(flatten)]
            fields: Map<String, Value>,
            metadata: &'a serde_json::value::RawValue,
        }
        let text = serde_json::to_string(&Notification {
            fields,
            metadata: &metadata,
        })
        .map_err(|_| EventError)?;
        return serde_json::value::RawValue::from_string(text).map_err(|_| EventError);
    }
    serde_json::value::RawValue::from_string(serde_json::to_string(value).map_err(|_| EventError)?)
        .map_err(|_| EventError)
}

/// 异步事件发布操作的装箱 Future 类型，用于支持 `NotificationPublisher` 对象安全（dyn trait）。
pub type PublishFuture<'a> = Pin<Box<dyn Future<Output = Result<(), EventError>> + Send + 'a>>;

/// 正在输入（typing）状态的作用域：私信会话定向发给对端用户，或群聊频道内广播。
#[derive(Clone, Copy)]
pub enum TypingScope {
    Direct { conversation: u64, recipient: u64 },
    Channel(u64),
}

/// 将输入状态事件名收口到静态白名单，仅允许 `typing_start` 与 `typing_stop`。
pub(crate) fn typing_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "typing_start" => Some("typing_start"),
        "typing_stop" => Some("typing_stop"),
        _ => None,
    }
}

/// 编码正在输入状态帧：校验操作者、目标 ID 均在安全整数范围内（且私信接收方不能是本人），
/// 并附加当前服务实例 `server_id` 与 UTC 毫秒时间戳。
pub(crate) fn encode_typing(scope: TypingScope, user: u64, kind: &'static str, server_id: &str) -> Result<Vec<u8>, EventError> {
    let safe = |id| (1..=crate::notification_websocket::MAX_SOCKET_ID).contains(&id);
    if typing_kind(kind).is_none() || !safe(user) || server_id.is_empty() {
        return Err(EventError);
    }
    let mut data = json!({"user_id":user,"server_id":server_id});
    match scope {
        // 私信场景只允许发往会话另一方，禁止向自身回环广播。
        TypingScope::Direct { conversation, recipient } if safe(conversation) && safe(recipient) && user != recipient => {
            data["conversation_id"] = conversation.into();
        }
        TypingScope::Channel(channel) if safe(channel) => {
            data["channel_id"] = channel.into();
        }
        _ => return Err(EventError),
    }
    let frame = json!({"type":kind,"timestamp":chrono::Utc::now().timestamp_millis(),"data":data});
    Ok(frame.to_string().into_bytes())
}

/// 频道广播前擦除消息中与特定查看者相关的权限及交互标记，保证公共总线载荷保持视角中性。
pub(crate) fn neutral_room_message(message: &mut Value) {
    message["can_delete"] = false.into();
    message["can_pin"] = false.into();
    message["author"]["relationship"] = json!({
        "relation":"none","is_self":false,"is_following":false,"is_blocked":false,"is_blocking":false
    });
    if let Some(reactions) = message["reactions"].as_array_mut() {
        for reaction in reactions {
            reaction["reacted_by_me"] = false.into();
        }
    }
}

/// 编码群聊房间事件帧：核对事件类型与载荷内 ID 一致性、对非删除消息执行视角中性化处理，
/// 并强制总字节数不超过 256 KiB 上限。
pub(crate) fn encode_chat_room_event(
    channel: u64, kind: &str, id: u64, message: &Value, server_id: &str,
) -> Result<Vec<u8>, EventError> {
    let max = crate::notification_websocket::MAX_SOCKET_ID;
    if !(1..=max).contains(&channel) || !(1..=max).contains(&id) {
        return Err(EventError);
    }
    let mut data = json!({"channel_id":channel,"server_id":server_id});
    match kind {
        // 删除事件只携带 message_id，不允许附带残留消息体。
        "chat_message_deleted" if message.is_null() => data["message_id"] = id.into(),
        // 消息创建/更新/反应事件必须与目标频道及消息 ID 严格一致，并打上 viewer_neutral 标记供接收端二次授权渲染。
        "chat_message" | "chat_message_updated" | "chat_reaction_updated"
            if message["channel_id"].as_u64() == Some(channel)
                && message["message_id"].as_u64() == Some(id) =>
        {
            let mut message = message.clone();
            neutral_room_message(&mut message);
            data["message"] = message;
            data["viewer_neutral"] = true.into();
        }
        _ => return Err(EventError),
    }
    let payload = json!({
        "type":kind,"room":format!("chat:channel:{channel}"),
        "timestamp":chrono::Utc::now().timestamp_millis(),"data":data
    }).to_string().into_bytes();
    // 与 WebSocket 订阅端一致，拒绝超过 256 KiB 的超大房间事件帧。
    if payload.len() > 262144 {
        return Err(EventError);
    }
    Ok(payload)
}

/// 跨进程实时事件发布端口抽象。
/// 由 HTTP 路由、WebSocket 控制器与未读摘要失效调度器统一调用；除核心 `publish` 外其余方法均提供
/// 返回 `EventError` 的默认实现，方便测试桩或精简发布器按需覆写。
pub trait NotificationPublisher: Send + Sync {
    /// 向指定用户发布未读摘要失效提示（空数据载荷），驱动客户端主动拉取最新聚合计数。
    fn publish_summary(&self, user: u64) -> PublishFuture<'_> {
        Box::pin(async move {
            self.publish(user, crate::unread_events::KIND, &Map::new())
                .await
        })
    }

    /// 返回用于 WebRTC 通话状态协调的共享存储句柄（如基于 Redis 的通话注册表）。
    fn call_store(&self) -> Option<std::sync::Arc<dyn crate::webrtc::Store>> {
        None
    }
    /// 直接向目标用户频道推送已编码的 WebRTC 通话信令帧。
    fn publish_call_wire<'a>(&'a self, _user: u64, _payload: &'a [u8]) -> PublishFuture<'a> {
        Box::pin(async { Err(EventError) })
    }
    /// 快捷广播新产生的群聊消息，默认提取 `message.message_id` 后转交 `publish_chat_room_event`。
    fn publish_chat_message<'a>(&'a self, channel: u64, message: &'a Value) -> PublishFuture<'a> {
        self.publish_chat_room_event(
            channel,
            "chat_message",
            message["message_id"].as_u64().unwrap_or(0),
            message,
        )
    }
    /// 向指定群聊频道广播消息创建、编辑、删除或表情反应变更事件。
    fn publish_chat_room_event<'a>(
        &'a self,
        _channel: u64,
        _kind: &'a str,
        _id: u64,
        _message: &'a Value,
    ) -> PublishFuture<'a> {
        Box::pin(async { Err(EventError) })
    }
    /// 推送私信新消息事件给会话双方（支持发送方多端同步与接收方实时收信）。
    fn publish_direct<'a>(
        &'a self,
        sender: u64,
        recipient: u64,
        message: &'a Value,
    ) -> PublishFuture<'a> {
        self.publish_direct_event(sender, recipient, "direct_message", serde_json::json!({
            "conversation_id":message["conversation_id"], "direct_message":message
        }))
    }
    /// 推送私信删除事件，通知会话双方移除或刷新对应消息记录。
    fn publish_direct_deleted(&self, sender: u64, recipient: u64, conversation: u64, message: u64) -> PublishFuture<'_> {
        self.publish_direct_event(sender, recipient, "direct_message_deleted", serde_json::json!({
            "conversation_id":conversation, "message_id":message
        }))
    }
    /// 推送私信编辑/状态更新事件，通知会话双方刷新指定消息。
    fn publish_direct_updated(&self, sender: u64, recipient: u64, conversation: u64, message: u64) -> PublishFuture<'_> {
        self.publish_direct_event(sender, recipient, "direct_message_updated", serde_json::json!({
            "conversation_id":conversation, "message_id":message
        }))
    }
    /// 推送私信已读游标更新回执，同步阅读者与对端会话的已读状态。
    fn publish_direct_read(&self, reader: u64, recipient: u64, conversation: u64, message: u64) -> PublishFuture<'_> {
        self.publish_direct_event(reader, recipient, "direct_read_updated", json!({
            "conversation_id":conversation, "reader_id":reader, "last_read_message_id":message
        }))
    }
    /// 发布正在输入状态（定向至私信对端用户频道或群聊频道）。
    fn publish_typing(&self, _scope: TypingScope, _user: u64, _kind: &'static str) -> PublishFuture<'_> {
        Box::pin(async { Err(EventError) })
    }
    /// 发布结构化私信事件（由外层适配器补充帧格式后落到双端用户频道）。
    fn publish_direct_event(&self, _sender: u64, _recipient: u64, _kind: &'static str, _data: Value) -> PublishFuture<'_> {
        Box::pin(async { Err(EventError) })
    }
    /// 将预编码的私信事件字节帧同时扇出到发送方与接收方各自的用户频道。
    fn publish_direct_wire<'a>(
        &'a self,
        _sender: u64,
        _recipient: u64,
        _payload: &'a [u8],
    ) -> PublishFuture<'a> {
        Box::pin(async { Err(EventError) })
    }
    /// 返回当前发布器关联的实例标识 `server_id`，供在线状态同步组件标记事件来源。
    fn presence_server_id(&self) -> Option<&str> {
        None
    }
    /// 向全局在线状态频道发布用户的上下线/隐身变更事件。
    fn publish_presence<'a>(&'a self, _data: &'a Map<String, Value>) -> PublishFuture<'a> {
        Box::pin(async { Err(EventError) })
    }
    /// 向指定用户的专属频道发布标准通知或未读摘要失效事件。
    fn publish<'a>(
        &'a self,
        user: u64,
        kind: &'a str,
        data: &'a Map<String, Value>,
    ) -> PublishFuture<'a>;
}

/// Lazy Redis publisher; creation validates configuration but does not connect.
/// 基于 `redis::Client` 的惰性实时事件发布器：构造时仅解析配置并生成唯一 `server_id`，
/// 实际连接延迟到首次发布时按需建立，并统一施加 1.5 秒发布超时防止阻塞业务请求。
pub struct RedisNotificationPublisher {
    client: redis::Client,
    server_id: String,
}
impl RedisNotificationPublisher {
    /// 校验 Redis 连接 URL 并初始化发布器实例，分配带 `rust_` 前缀的随机节点标识。
    pub fn new(config: &crate::config::env::RedisConfig) -> Result<Self, EventError> {
        Ok(Self {
            client: redis::Client::open(config.connection_url()).map_err(|_| EventError)?,
            server_id: format!("rust_{}", uuid::Uuid::new_v4()),
        })
    }
    /// 底层辅助：获取多路复用异步连接并将原始字节帧发布到 `ws:user:{user}`。
    async fn publish_user_wire(&self, user: u64, payload: &[u8]) -> Result<(), EventError> {
        let mut conn = self.client.get_multiplexed_async_connection().await.map_err(|_| EventError)?;
        redis::cmd("PUBLISH").arg(format!("{}{user}", REDIS_CHANNELS.user_prefix))
            .arg(payload).query_async::<usize>(&mut conn).await.map_err(|_| EventError)?;
        Ok(())
    }
}
impl NotificationPublisher for RedisNotificationPublisher {
    fn call_store(&self) -> Option<std::sync::Arc<dyn crate::webrtc::Store>> {
        Some(std::sync::Arc::new(crate::webrtc::RedisStore(self.client.clone())))
    }
    fn publish_call_wire<'a>(&'a self, user: u64, payload: &'a [u8]) -> PublishFuture<'a> {
        Box::pin(async move {
            let channel = format!("{}{user}", REDIS_CHANNELS.user_prefix);
            // 通话信令进入用户总线前先做体积上限与 WebRTC 帧白名单兜底，防止非法帧污染用户频道。
            if payload.len() > 262144 || !crate::webrtc::valid_on_user_channel(&channel, payload) {
                return Err(EventError);
            }
            tokio::time::timeout(Duration::from_millis(1500), self.publish_user_wire(user, payload))
                .await.map_err(|_| EventError)?
        })
    }
    fn publish_typing(&self, scope: TypingScope, user: u64, kind: &'static str) -> PublishFuture<'_> {
        Box::pin(async move {
            let payload = encode_typing(scope, user, kind, &self.server_id)?;
            // 私信输入状态仅投递到对端个人频道；群聊输入状态广播到对应频道总线。
            let channel = match scope {
                TypingScope::Direct { recipient, .. } => format!("{}{recipient}", REDIS_CHANNELS.user_prefix),
                TypingScope::Channel(id) => format!("{}{id}", REDIS_CHANNELS.chat_channel_prefix),
            };
            tokio::time::timeout(Duration::from_millis(1500), async {
                let mut conn = self.client.get_multiplexed_async_connection().await.map_err(|_| EventError)?;
                redis::cmd("PUBLISH").arg(channel).arg(payload).query_async::<usize>(&mut conn).await.map_err(|_| EventError)?;
                Ok(())
            }).await.map_err(|_| EventError)?
        })
    }
    fn publish_chat_room_event<'a>(
        &'a self,
        channel: u64,
        kind: &'a str,
        id: u64,
        message: &'a Value,
    ) -> PublishFuture<'a> {
        Box::pin(async move {
            let payload = encode_chat_room_event(channel, kind, id, message, &self.server_id)?;
            tokio::time::timeout(Duration::from_millis(1500), async {
                let mut conn = self
                    .client
                    .get_multiplexed_async_connection()
                    .await
                    .map_err(|_| EventError)?;
                redis::cmd("PUBLISH")
                    .arg(format!("ws:chat:channel:{channel}"))
                    .arg(payload)
                    .query_async::<usize>(&mut conn)
                    .await
                    .map_err(|_| EventError)?;
                Ok(())
            })
            .await
            .map_err(|_| EventError)?
        })
    }
    fn publish_direct_wire<'a>(
        &'a self,
        sender: u64,
        recipient: u64,
        payload: &'a [u8],
    ) -> PublishFuture<'a> {
        Box::pin(async move {
            tokio::time::timeout(Duration::from_millis(1500), async {
                // 并发推送给发送方与接收方以同步发送方其他终端；任一端失败均视为投递失败。
                let (first, second) = tokio::join!(self.publish_user_wire(sender, payload), self.publish_user_wire(recipient, payload));
                first.and(second)
            })
            .await
            .map_err(|_| EventError)?
        })
    }
    fn presence_server_id(&self) -> Option<&str> {
        Some(&self.server_id)
    }
    fn publish_presence<'a>(&'a self, data: &'a Map<String, Value>) -> PublishFuture<'a> {
        Box::pin(async move {
            let payload = encode_presence_event(
                data,
                &self.server_id,
                chrono::Utc::now().timestamp_millis(),
            )?;
            tokio::time::timeout(Duration::from_millis(1500), async {
                let mut conn = self
                    .client
                    .get_multiplexed_async_connection()
                    .await
                    .map_err(|_| EventError)?;
                redis::cmd("PUBLISH")
                    .arg("ws:presence")
                    .arg(payload)
                    .query_async::<usize>(&mut conn)
                    .await
                    .map_err(|_| EventError)?;
                Ok(())
            })
            .await
            .map_err(|_| EventError)?
        })
    }
    fn publish<'a>(
        &'a self,
        user: u64,
        kind: &'a str,
        data: &'a Map<String, Value>,
    ) -> PublishFuture<'a> {
        Box::pin(async move {
            let (channel, payload) = encode_notification_event(
                user,
                kind,
                data,
                &self.server_id,
                chrono::Utc::now().timestamp_millis(),
            )?;
            tokio::time::timeout(Duration::from_millis(1500), async {
                let mut conn = self
                    .client
                    .get_multiplexed_async_connection()
                    .await
                    .map_err(|_| EventError)?;
                redis::cmd("PUBLISH")
                    .arg(channel)
                    .arg(payload)
                    .query_async::<usize>(&mut conn)
                    .await
                    .map_err(|_| EventError)?;
                Ok(())
            })
            .await
            .map_err(|_| EventError)?
        })
    }
}

/// 编码全局在线状态变更帧（`presence_update`）。
/// 校验 `user_id`、`timestamp`、状态枚举及 `last_seen_at` 类型，并在 `hidden` 状态下强制抹除 `last_seen_at` 以保护隐私。
pub fn encode_presence_event(
    data: &Map<String, Value>,
    server_id: &str,
    timestamp: i64,
) -> Result<String, EventError> {
    let user = data
        .get("user_id")
        .and_then(Value::as_u64)
        .filter(|v| *v > 0 && *v <= 9_007_199_254_740_991)
        .ok_or(EventError)?;
    let status = data
        .get("online_status")
        .and_then(Value::as_str)
        .ok_or(EventError)?;
    if server_id.is_empty()
        || !(0..=9_007_199_254_740_991).contains(&timestamp)
        || !matches!(status, "online" | "offline" | "hidden")
    {
        return Err(EventError);
    }
    // 非隐身状态必须显式提供 null 或字符串类型的 last_seen_at，防止缺失或脏类型进入广播频道。
    if status != "hidden"
        && !data
            .get("last_seen_at")
            .is_some_and(|v| v.is_null() || v.is_string())
    {
        return Err(EventError);
    }
    serde_json::to_string(&json!({
        "type": "presence_update",
        "data": {
            "user_id": user,
            "online_status": status,
            "last_seen_at": if status == "hidden" { Value::Null } else { data["last_seen_at"].clone() },
            "server_id": server_id,
        },
        "timestamp": timestamp,
    })).map_err(|_| EventError)
}

/// 编码用户专属频道事件（未读摘要失效提示与五类通知生命周期事件），返回 `(Redis 频道名, JSON 载荷)`。
pub fn encode_notification_event(
    user: u64,
    kind: &str,
    data: &Map<String, Value>,
    server_id: &str,
    timestamp: i64,
) -> Result<(String, String), EventError> {
    if user == 0 || user > 9_007_199_254_740_991 || server_id.is_empty() {
        return Err(EventError);
    }
    // 未读摘要失效提示只携带 server_id 与合法非负时间戳，禁止夹带额外业务字段。
    if kind == crate::unread_events::KIND {
        if !data.is_empty() || !(0..=9_007_199_254_740_991).contains(&timestamp) {
            return Err(EventError);
        }
        let wire = json!({"type":kind, "data":{"server_id":server_id}, "timestamp":timestamp});
        return Ok((
            format!("{}{user}", REDIS_CHANNELS.user_prefix),
            wire.to_string(),
        ));
    }
    // 严格收口允许发布的通知事件类型，避免未知事件绕过下游消费校验。
    if !matches!(
        kind,
        "notification_created"
            | "notification_read_status_updated"
            | "notifications_read_status_updated"
            | "notification_deleted"
            | "notification_restored"
    ) {
        return Err(EventError);
    }
    let mut body = data.clone();
    body.insert("server_id".into(), server_id.into());
    // 若内嵌 notification 对象携带原始元数据标记，则走 RawValue 无损拼装分支，确保内部标记不外泄。
    if body
        .get("notification")
        .and_then(Value::as_object)
        .is_some_and(|v| v.contains_key(RAW_METADATA_KEY))
    {
        let notification =
            notification_json_raw(body.remove("notification").as_ref().ok_or(EventError)?)?;
        #[derive(serde::Serialize)]
        struct EventData<'a> {
            #[serde(flatten)]
            fields: Map<String, Value>,
            notification: &'a serde_json::value::RawValue,
        }
        #[derive(serde::Serialize)]
        struct Event<'a> {
            #[serde(rename = "type")]
            kind: &'a str,
            data: EventData<'a>,
            timestamp: i64,
        }
        let payload = serde_json::to_string(&Event {
            kind,
            data: EventData {
                fields: body,
                notification: &notification,
            },
            timestamp,
        })
        .map_err(|_| EventError)?;
        return Ok((format!("{}{user}", REDIS_CHANNELS.user_prefix), payload));
    }
    let payload = serde_json::to_string(&json!({"type":kind,"data":body,"timestamp":timestamp}))
        .map_err(|_| EventError)?;
    Ok((format!("{}{user}", REDIS_CHANNELS.user_prefix), payload))
}

/// 复用项目共享 `RedisPool` 的轻量用户通知发布器，与 `RedisNotificationPublisher` 共用编码与超时约束。
pub struct UserEventPublisher {
    pool: RedisPool,
    server_id: String,
}
impl UserEventPublisher {
    /// 使用既有 Redis 连接池构造发布器，并生成当前实例唯一的 `server_id`。
    pub fn new(pool: RedisPool) -> Self {
        Self {
            pool,
            server_id: format!("rust_{}", uuid::Uuid::new_v4()),
        }
    }
    /// 编码通知事件并在 1.5 秒超时内发布到对应用户 Redis 频道。
    pub async fn publish(
        &self,
        user: u64,
        kind: &str,
        data: &Map<String, Value>,
    ) -> Result<(), EventError> {
        let (channel, payload) = encode_notification_event(
            user,
            kind,
            data,
            &self.server_id,
            chrono::Utc::now().timestamp_millis(),
        )?;
        tokio::time::timeout(
            Duration::from_millis(1500),
            self.pool.publish(&channel, &payload),
        )
        .await
        .map_err(|_| EventError)?
        .map_err(|_| EventError)?;
        Ok(())
    }
}
