// 本地进程内实时事件枢纽与远端事件源桥接模块。
// 同时实现 `NotificationSource`（供本地 WebSocket 订阅用户/房间频道）与 `NotificationPublisher`
// （供业务层广播在线状态、私信、群聊房间事件、正在输入提示、未读汇总及 WebRTC 信令）。
// 通过“本地优先直投 + 远端发布同步 + server_id/SHA-256 回声去重”保证同节点低延迟并避免多实例折返重复推送。

use crate::{
    notification_events::{
        encode_chat_room_event, encode_presence_event, encode_typing, typing_kind, EventError, NotificationPublisher, PublishFuture, TypingScope,
    },
    notification_source::{NotificationSource, SubscriptionFuture},
    notification_websocket::event_matches_channel,
};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, watch};

/// 单个本地用户级 WebSocket 订阅者上下文。
struct Subscriber {
    /// 指向本地转发协程的有界下行队列（满载时视为慢消费者触发断连保护）。
    input: mpsc::Sender<Vec<u8>>,
    /// 主动取消信号，用于枢纽关闭或背压淘汰时立即唤醒并终止转发协程。
    cancel: watch::Sender<bool>,
    /// 该订阅所属用户 ID。
    user: u64,
    /// 最近通过本地直投下发的消息 SHA-256 摘要及其过期时间，用于过滤远端事件源折返的重复帧。
    echoes: HashMap<[u8; 32], Instant>,
}
/// 进程内实时订阅注册表（受互斥锁保护）。
#[derive(Default)]
struct Registry {
    /// 关闭标志：置为 true 后拒绝一切新订阅与本地事件投递。
    closed: bool,
    /// 单调递增的订阅者唯一句柄分配器。
    next: u64,
    /// 用户级订阅表（键为订阅句柄，值为订阅者状态）。
    subscribers: HashMap<u64, Subscriber>,
    /// 聊天室频道订阅表（channel_id -> { 订阅句柄 -> 下行通道 }）。
    rooms: HashMap<u64, HashMap<u64, mpsc::Sender<Vec<u8>>>>,
}
/// `LocalPresenceEvents` 的跨任务共享内核。
struct Inner {
    /// 可选远端实时事件订阅源（如 Redis Pub/Sub）。
    source: Option<Arc<dyn NotificationSource>>,
    /// 可选远端实时事件发布器。
    publisher: Option<Arc<dyn NotificationPublisher>>,
    /// 当前服务实例唯一标识，写入广播载荷以区分本节点回声与跨节点事件。
    server_id: String,
    registry: Mutex<Registry>,
}

/// One instance serves both HTTP presence publication and local sockets.
/// Direct-message events also use a participant-scoped local queue.
/// 本地与远端双通道实时事件枢纽，统一承接本节点 WebSocket 订阅与跨节点事件广播。
pub struct LocalPresenceEvents {
    inner: Arc<Inner>,
}
/// 用户级订阅的 RAII 注销守卫，转发协程结束时自动从 `subscribers` 移除。
struct Registration {
    inner: Arc<Inner>,
    id: u64,
}

/// 聊天室频道订阅的 RAII 注销守卫，退出时移除句柄并在频道空置时回收空桶。
struct RoomRegistration {
    inner: Arc<Inner>,
    channel: u64,
    id: u64,
}

impl Drop for RoomRegistration {
    fn drop(&mut self) {
        // 即使锁曾因其他线程 panic 中毒，仍通过 `into_inner` 完成注销避免内存泄漏。
        let mut registry = self.inner.registry.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(room) = registry.rooms.get_mut(&self.channel) {
            room.remove(&self.id);
            if room.is_empty() {
                registry.rooms.remove(&self.channel);
            }
        }
    }
}
impl Drop for Registration {
    fn drop(&mut self) {
        self.inner
            .registry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .subscribers
            .remove(&self.id);
    }
}
impl LocalPresenceEvents {
    /// 构造实时事件枢纽：若存在远端 `publisher`，强制复用其提供的非空 `server_id` 以保证回声识别一致；
    /// 否则在纯本地模式下生成 `rust_<uuid>` 实例标识。
    pub fn new(
        source: Option<Arc<dyn NotificationSource>>,
        publisher: Option<Arc<dyn NotificationPublisher>>,
    ) -> Result<Self, EventError> {
        let server_id = match &publisher {
            Some(remote) => remote
                .presence_server_id()
                .filter(|id| !id.is_empty())
                .ok_or(EventError)?
                .to_owned(),
            None => format!("rust_{}", uuid::Uuid::new_v4()),
        };
        Ok(Self {
            inner: Arc::new(Inner {
                source,
                publisher,
                server_id,
                registry: Mutex::new(Registry::default()),
            }),
        })
    }
    /// 关闭本地事件枢纽：拒绝后续读写、清空房间映射，并向全部活跃订阅者广播取消信号促使连接退出。
    pub fn close(&self) {
        let mut registry = self
            .inner
            .registry
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        registry.closed = true;
        registry.rooms.clear();
        for (_, subscriber) in registry.subscribers.drain() {
            let _ = subscriber.cancel.send(true);
        }
    }
    /// 向指定参与用户列表的所有本地连接直投事件帧：
    /// 队列满载或已关闭时立刻触发取消并淘汰该慢消费者，同时记录 60 秒有效的 SHA-256 摘要（上限 128 条）防远端回声。
    fn enqueue_direct(&self, participants: &[u64], payload: &[u8]) -> Result<(), EventError> {
        let mut registry = self.inner.registry.lock().map_err(|_| EventError)?;
        if registry.closed { return Err(EventError); }
        let digest: [u8; 32] = Sha256::digest(payload).into();
        let now = Instant::now();
        registry.subscribers.retain(|_, sub| {
            if !participants.contains(&sub.user) { return true; }
            if sub.input.try_send(payload.to_vec()).is_err() {
                let _ = sub.cancel.send(true);
                return false;
            }
            // 先清理过期摘要，若仍达到 128 条上限则淘汰最早过期项以限制单连接内存占用。
            sub.echoes.retain(|_, until| *until > now);
            if sub.echoes.len() >= 128 {
                if let Some(oldest) = sub.echoes.iter().min_by_key(|(_, until)| **until).map(|(key, _)| *key) {
                    sub.echoes.remove(&oldest);
                }
            }
            sub.echoes.insert(digest, now + Duration::from_secs(60));
            true
        });
        Ok(())
    }
}
impl Drop for LocalPresenceEvents {
    fn drop(&mut self) {
        self.close();
    }
}
/// 构造 `realtime_status` 系统能力通知帧，向客户端通告当前节点 ID 及远端事件通道连接状态。
fn status(inner: &Inner, user: u64, state: &str) -> Vec<u8> {
    json!({"type":"system_notification", "data":{"code":"realtime_status","user_id":user,"server_id":inner.server_id,"local_presence":true,"remote_events":state},"timestamp":chrono::Utc::now().timestamp_millis()}).to_string().into_bytes()
}

/// 远端事件轻量信封结构，零拷贝借用 `data` 原始 JSON 以便按事件类型按需解析。
#[derive(serde::Deserialize)]
struct RemoteEnvelope<'a> {
    #[serde(rename = "type")]
    kind: String,
    #[serde(borrow)]
    data: &'a serde_json::value::RawValue,
}
/// 判断远端事件载荷中的 `data.server_id` 是否等于本节点 ID。
fn same_server(event: &RemoteEnvelope<'_>, server_id: &str) -> bool {
    serde_json::from_str::<Value>(event.data.get())
        .is_ok_and(|data| data["server_id"].as_str() == Some(server_id))
}

/// 判断聊天室频道收到的远端事件是否为本节点已本地广播过的同源回声。
fn room_echo(event: &RemoteEnvelope<'_>, server_id: &str) -> bool {
    (typing_kind(&event.kind).is_some()
        || matches!(event.kind.as_str(),
            "chat_message" | "chat_message_updated" | "chat_message_deleted" | "chat_reaction_updated"))
        && same_server(event, server_id)
}
/// 校验从远端用户通道收到的帧是否允许转发给本地连接：
/// 限制帧大小 ≤ 256 KiB，屏蔽本节点发出的在线状态、typing 与未读汇总回声，并验证目标频道合法性。
fn remote_allowed(body: &[u8], user_channel: &str, server_id: &str) -> bool {
    if body.len() > 262144 {
        return false;
    }
    let Ok(event) = serde_json::from_slice::<RemoteEnvelope<'_>>(body) else {
        return false;
    };
    if event.kind == "presence_update" {
        let Ok(data) = serde_json::from_str::<Value>(event.data.get()) else {
            return false;
        };
        data["server_id"].as_str() != Some(server_id)
            && event_matches_channel("ws:presence", user_channel, body)
    } else {
        !((typing_kind(&event.kind).is_some() || event.kind == crate::unread_events::KIND)
            && same_server(&event, server_id))
            && event_matches_channel(user_channel, user_channel, body)
    }
}
/// 用户级远端事件桥接循环：自动重连远端 `NotificationSource`，状态切换时推送 `realtime_status`，
/// 并结合 `remote_allowed` 与 `echoes` 摘要表过滤同源回声后写入下游通道。
async fn remote(inner: Arc<Inner>, id: u64, user: u64, output: mpsc::Sender<Vec<u8>>) {
    let Some(source) = &inner.source else {
        // 无远端事件源时永久挂起，保持本地直投分支正常运行。
        std::future::pending::<()>().await;
        return;
    };
    let channel = format!("ws:user:{user}");
    let mut last = "connecting";
    // 仅在远端连接状态实际发生变化时发送状态帧，避免重连循环重复刷屏。
    let mut report = |state| {
        if last == state {
            return true;
        }
        last = state;
        output.try_send(status(&inner, user, state)).is_ok()
    };
    loop {
        if let Ok(mut events) = source.subscribe(user).await {
            if !report("connected") {
                return;
            }
            while let Some(body) = events.recv().await {
                if !remote_allowed(&body, &channel, &inner.server_id) {
                    continue;
                }
                // 核对本地直投记录的 SHA-256 摘要表，丢弃私信/WebRTC 等经远端折返的重复帧。
                let duplicate = inner.registry.lock().ok().is_some_and(|registry| {
                    registry.subscribers.get(&id).is_some_and(|sub| {
                        if sub.echoes.is_empty() {
                            return false;
                        }
                        let digest: [u8; 32] = Sha256::digest(&body).into();
                        sub.echoes
                            .get(&digest)
                            .is_some_and(|until| *until > Instant::now())
                    })
                });
                if !duplicate && output.try_send(body).is_err() {
                    return;
                }
            }
        }
        // 远端流中断或订阅失败后上报不可用，并在退避 1 秒后重试。
        if !report("unavailable") {
            return;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// 聊天室频道远端事件桥接循环：复用初始订阅并在断流后每秒重连，自动过滤本节点发出的房间事件回声。
async fn remote_room(
    inner: Arc<Inner>,
    channel: u64,
    output: mpsc::Sender<Vec<u8>>,
    initial: Option<mpsc::Receiver<Vec<u8>>>,
) {
    let Some(source) = &inner.source else {
        std::future::pending::<()>().await;
        return;
    };
    let mut incoming = initial;
    loop {
        if let Some(mut events) = incoming.take() {
            while let Some(body) = events.recv().await {
                let duplicate = serde_json::from_slice::<RemoteEnvelope<'_>>(&body)
                    .is_ok_and(|event| room_echo(&event, &inner.server_id));
                if !duplicate && output.try_send(body).is_err() {
                    return;
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
        incoming = source.subscribe_chat_channel(channel).await.ok();
    }
}

impl NotificationSource for LocalPresenceEvents {
    /// 订阅指定聊天室频道：注册本地房间句柄、尝试建立远端初始订阅，并派生协程多路合并本地与远端帧。
    fn subscribe_chat_channel(&self, channel_id: u64) -> SubscriptionFuture<'_> {
        Box::pin(async move {
            if !(1..=crate::notification_websocket::MAX_SOCKET_ID).contains(&channel_id) {
                return Err(EventError);
            }
            let inner = self.inner.clone();
            let (input, mut local) = mpsc::channel(16);
            let (output, receiver) = mpsc::channel(16);
            let id = {
                let mut registry = inner.registry.lock().map_err(|_| EventError)?;
                if registry.closed { return Err(EventError); }
                registry.next = registry.next.checked_add(1).ok_or(EventError)?;
                let id = registry.next;
                registry.rooms.entry(channel_id).or_default().insert(id, input);
                id
            };
            // 绑定 RAII 守卫至后台任务，确保下游断开或远端异常退出时自动清理房间注册表。
            let registration = RoomRegistration { inner: inner.clone(), channel: channel_id, id };
            let initial = match &inner.source {
                Some(source) => source.subscribe_chat_channel(channel_id).await.ok(),
                None => None,
            };
            tokio::spawn(async move {
                let _registration = registration;
                let remote = remote_room(inner, channel_id, output.clone(), initial);
                tokio::pin!(remote);
                loop {
                    tokio::select! {
                        _ = output.closed() => break,
                        _ = &mut remote => break,
                        frame = local.recv() => {
                            let Some(frame) = frame else { break; };
                            if output.try_send(frame).is_err() { break; }
                        }
                    }
                }
            });
            Ok(receiver)
        })
    }

    /// 订阅指定用户的实时事件流（单节点上限 1024 并发订阅）：立即推送初始能力帧，
    /// 并派生协程并发合流本地直投事件与远端事件源。
    fn subscribe(&self, user: u64) -> SubscriptionFuture<'_> {
        Box::pin(async move {
            if user == 0 || user > 9_007_199_254_740_991 {
                return Err(EventError);
            }
            let inner = self.inner.clone();
            let (input, mut local) = mpsc::channel(16);
            let (output, receiver) = mpsc::channel(16);
            let (cancel, mut cancelled) = watch::channel(false);
            let id = {
                let mut registry = inner.registry.lock().map_err(|_| EventError)?;
                if registry.closed || registry.subscribers.len() >= 1024 {
                    return Err(EventError);
                }
                registry.next = registry.next.checked_add(1).ok_or(EventError)?;
                let id = registry.next;
                registry.subscribers.insert(
                    id,
                    Subscriber {
                        input,
                        cancel,
                        user,
                        echoes: HashMap::new(),
                    },
                );
                id
            };
            let initial = if inner.source.is_some() {
                "connecting"
            } else {
                "unavailable"
            };
            // The fresh output queue always has room for its initial capability frame.
            let _ = output.try_send(status(&inner, user, initial));
            let registration = Registration {
                inner: inner.clone(),
                id,
            };
            tokio::spawn(async move {
                let _registration = registration;
                let remote = remote(inner, id, user, output.clone());
                tokio::pin!(remote);
                loop {
                    tokio::select! {
                        _ = output.closed() => break,
                        _ = cancelled.changed() => break,
                        _ = &mut remote => break,
                        body = local.recv() => {
                            let Some(body) = body else { break; };
                            if output.try_send(body).is_err() { break; }
                        }
                    }
                }
            });
            Ok(receiver)
        })
    }
}
impl NotificationPublisher for LocalPresenceEvents {
    /// 发布未读消息汇总刷新事件：先向目标用户本地连接直投，再委托远端发布器跨节点广播。
    fn publish_summary(&self, user: u64) -> PublishFuture<'_> {
        Box::pin(async move {
            let (_, body) = crate::notification_events::encode_notification_event(
                user,
                crate::unread_events::KIND,
                &Map::new(),
                &self.inner.server_id,
                chrono::Utc::now().timestamp_millis(),
            )?;
            self.enqueue_direct(&[user], body.as_bytes())?;
            self.inner
                .publisher
                .as_ref()
                .ok_or(EventError)?
                .publish_summary(user)
                .await
        })
    }

    /// 透传底层远端发布器关联的 WebRTC 通话状态存储。
    fn call_store(&self) -> Option<Arc<dyn crate::webrtc::Store>> {
        self.inner.publisher.as_deref()?.call_store()
    }
    /// 发布 WebRTC 通话信令原始载荷：校验 ≤ 256 KiB 与用户频道合法性后先本地直投，再按需转发远端。
    fn publish_call_wire<'a>(&'a self, user: u64, payload: &'a [u8]) -> PublishFuture<'a> {
        Box::pin(async move {
            if payload.len() > 262144 || !crate::webrtc::valid_on_user_channel(&format!("ws:user:{user}"), payload) {
                return Err(EventError);
            }
            self.enqueue_direct(&[user], payload)?;
            if let Some(publisher) = &self.inner.publisher {
                publisher.publish_call_wire(user, payload).await?;
            }
            Ok(())
        })
    }
    /// 发布正在输入状态（私聊发给对端，群聊发给房间内订阅者）；typing 属于瞬态提示，
    /// 队列短暂满载时仅丢弃该帧而不踢掉连接，仅清理已关闭通道。
    fn publish_typing(&self, scope: TypingScope, user: u64, kind: &'static str) -> PublishFuture<'_> {
        Box::pin(async move {
            let payload = encode_typing(scope, user, kind, &self.inner.server_id)?;
            {
                let mut registry = self.inner.registry.lock().map_err(|_| EventError)?;
                if registry.closed { return Err(EventError); }
                let enqueue = |sender: &mpsc::Sender<Vec<u8>>| {
                    !matches!(sender.try_send(payload.clone()), Err(mpsc::error::TrySendError::Closed(_)))
                };
                match scope {
                    TypingScope::Direct { recipient, .. } => registry.subscribers.retain(|_, sub| sub.user != recipient || enqueue(&sub.input)),
                    TypingScope::Channel(channel) => {
                        if let Some(room) = registry.rooms.get_mut(&channel) {
                            room.retain(|_, sender| enqueue(sender));
                        }
                    }
                }
            }
            if let Some(remote) = &self.inner.publisher {
                remote.publish_typing(scope, user, kind).await?;
            }
            Ok(())
        })
    }
    /// 发布聊天室房间事件：先推送给本地同频道订阅者（发送失败则移除），再透传远端跨实例同步。
    fn publish_chat_room_event<'a>(
        &'a self,
        channel: u64,
        kind: &'a str,
        id: u64,
        message: &'a Value,
    ) -> PublishFuture<'a> {
        Box::pin(async move {
            let payload = encode_chat_room_event(channel, kind, id, message, &self.inner.server_id)?;
            {
                let mut registry = self.inner.registry.lock().map_err(|_| EventError)?;
                if registry.closed {
                    return Err(EventError);
                }
                if let Some(room) = registry.rooms.get_mut(&channel) {
                    room.retain(|_, sender| sender.try_send(payload.clone()).is_ok());
                }
            }
            if let Some(publisher) = &self.inner.publisher {
                publisher.publish_chat_room_event(channel, kind, id, message).await?;
            }
            Ok(())
        })
    }
    /// 发布私信实时事件：校验收发双方 ID 合法且不同，注入本节点 `server_id` 并验证帧格式后，
    /// 先本地直投收发双方多端连接（并登记回声摘要），再经远端 `publish_direct_wire` 跨节点同步。
    fn publish_direct_event(
        &self,
        sender: u64,
        recipient: u64,
        kind: &'static str,
        mut data: Value,
    ) -> PublishFuture<'_> {
        Box::pin(async move {
            let max = crate::notification_websocket::MAX_SOCKET_ID;
            if sender == recipient
                || !(1..=max).contains(&sender)
                || !(1..=max).contains(&recipient)
            {
                return Err(EventError);
            }
            data.as_object_mut().ok_or(EventError)?.insert("server_id".into(), json!(self.inner.server_id));
            let payload = json!({
                "type":kind, "data":data,
                "timestamp":chrono::Utc::now().timestamp_millis()
            }).to_string().into_bytes();
            if payload.len() > 262144 || !event_matches_channel("ws:user", "ws:user", &payload) {
                return Err(EventError);
            }
            self.enqueue_direct(&[sender, recipient], &payload)?;
            self.inner
                .publisher
                .as_ref()
                .ok_or(EventError)?
                .publish_direct_wire(sender, recipient, &payload)
                .await
        })
    }
    /// 返回当前节点的在线状态服务实例标识。
    fn presence_server_id(&self) -> Option<&str> {
        Some(&self.inner.server_id)
    }
    /// 全量广播用户在线状态变更：先投递给本节点所有订阅者（队列满时断开慢消费者），
    /// 再在 1500ms 超时内推送至远端事件总线。
    fn publish_presence<'a>(&'a self, data: &'a Map<String, Value>) -> PublishFuture<'a> {
        Box::pin(async move {
            let payload = encode_presence_event(
                data,
                &self.inner.server_id,
                chrono::Utc::now().timestamp_millis(),
            )?
            .into_bytes();
            {
                let mut registry = self.inner.registry.lock().map_err(|_| EventError)?;
                if registry.closed {
                    return Err(EventError);
                }
                registry.subscribers.retain(|_, sub| {
                    if sub.input.try_send(payload.clone()).is_ok() {
                        true
                    } else {
                        let _ = sub.cancel.send(true);
                        false
                    }
                });
            }
            // 为远端 presence 广播设定 1.5 秒上限，防止底层 Redis 卡顿长期阻塞 HTTP 请求。
            tokio::time::timeout(
                Duration::from_millis(1500),
                self.inner
                    .publisher
                    .as_ref()
                    .ok_or(EventError)?
                    .publish_presence(data),
            )
            .await
            .map_err(|_| EventError)?
        })
    }
    /// 通用用户通知直接委托远端发布器投递。
    fn publish<'a>(
        &'a self,
        user: u64,
        kind: &'a str,
        data: &'a Map<String, Value>,
    ) -> PublishFuture<'a> {
        Box::pin(async move {
            self.inner
                .publisher
                .as_ref()
                .ok_or(EventError)?
                .publish(user, kind, data)
                .await
        })
    }
}
