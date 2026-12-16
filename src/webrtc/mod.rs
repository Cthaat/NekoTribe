// WebRTC 1v1 音视频通话信令编排主模块。
// 职责：聚合 ICE 配置、信令协议解析、通话状态存储、持久化与历史查询子模块，
//       并为每条 WebSocket 连接提供 `Socket` 状态跟踪、上行信令处理、断连/超时清理与下行投递门禁。
// 交互：通过 `Store` 驱动 Redis 原子状态机，经 `NotificationPublisher` 在用户频道广播信令帧，
//       并复用私聊 `typing_peer` 校验会话有效性与拉黑关系。

pub(crate) mod ice;
pub mod persistence;
pub(crate) mod history;
pub(crate) mod durable;
mod protocol;
mod store;
#[cfg(test)]
mod tests;

use crate::{auth::sessions::NativeState, notification_events::NotificationPublisher};
pub use protocol::{Action, Metadata, Mode};
use protocol::{Event, command, timestamp_ms};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};
pub(crate) use store::RedisStore;
pub use store::{Outcome, Record, Stage, Store, StoreError, StoreFuture, Transition};
use tokio::time::Instant;

/// 共享契约中声明的 ICE 相关环境变量名称映射。
#[derive(Deserialize)]
struct Environment {
    stun_urls: String,
    turn_urls: String,
    turn_shared_secret: String,
}

/// 前后端共享的 WebRTC 通话契约（超时阈值、载荷上限、Redis 键前缀及环境变量配置）。
#[derive(Deserialize)]
struct Contract {
    ring_ms: u64,
    active_ms: u64,
    turn_ttl_seconds: u64,
    max_sdp_bytes: usize,
    max_ice_candidates: usize,
    max_ice_candidate_bytes: usize,
    redis_key_prefix: String,
    environment: Environment,
}

/// 惰性加载并缓存内嵌的 `webrtc-calls.json` 共享契约。
fn contract() -> &'static Contract {
    static SPEC: OnceLock<Contract> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/webrtc-calls.json"
        ))
        .expect("valid shared WebRTC contract")
    })
}

/// 进程级 WebRTC 运行时上下文，挂载于 `NativeState` 供 HTTP 端点与 WebSocket 连接共享。
#[derive(Clone)]
pub(crate) struct Runtime {
    /// 启动期解析后的 ICE 配置；若环境配置不合法则保留 `Err(())` 并在 `/ice` 接口返回 503。
    ice: Arc<Result<ice::Config, ()>>,
    /// 底层通话状态机存储句柄（通常由 `RedisStore` 提供）；缺失时所有信令安全降级为不可用。
    store: Option<Arc<dyn Store>>,
}

impl Runtime {
    /// 读取环境变量初始化 ICE 配置，并从通知发布器提取共享的通话状态存储实例。
    pub(crate) fn new(publisher: Option<&dyn NotificationPublisher>) -> Self {
        Self {
            ice: Arc::new(ice::Config::from_lookup(|key| std::env::var(key).ok())),
            store: publisher.and_then(NotificationPublisher::call_store),
        }
    }
}

/// 判断 WebSocket 客户端传入的消息 `type` 是否属于 WebRTC 通话控制帧。
pub(crate) fn control(kind: &str) -> bool {
    Action::from_input(kind).is_some()
}

/// 校验投递到 `ws:user:{user_id}` 频道的 Pub/Sub 载荷是否为合法通话事件，且频道归属用户确为通话双方之一。
pub(crate) fn valid_on_user_channel(channel: &str, body: &[u8]) -> bool {
    let user = channel
        .strip_prefix("ws:user:")
        .and_then(|raw| raw.parse::<u64>().ok());
    user.is_some_and(|user| {
        Event::parse(body).is_some_and(|event| event.metadata.peer(user).is_some())
    })
}

/// 复用私聊 typing 权限查询当前会话中 `user` 对应的有效对端（含会话存活、账号活跃与拉黑拦截）。
async fn current_peer(state: &NativeState, user: u64, conversation: u64) -> Option<u64> {
    crate::notification_websocket::typing_peer(state, user, conversation).await
}

/// 通过应用态中的 `NotificationPublisher` 广播或定向发送通话信令帧。
async fn publish(
    state: &NativeState,
    meta: &Metadata,
    kind: &str,
    media: Option<(&str, &Value)>,
    target: Option<u64>,
) {
    if let Some(publisher) = &state.notification_publisher {
        publish_via(publisher.as_ref(), meta, kind, media, target).await;
    }
}

/// 序列化标准信令帧（附带当前节点 `server_id`）：
/// - `target = Some(user)` 时仅发给指定对端（用于 SDP Offer/Answer 与 ICE 候选）；
/// - `target = None` 时并发广播给主叫与被叫双方（用于呼叫、接听、拒接、取消、挂断与超时状态同步）。
async fn publish_via(
    publisher: &dyn NotificationPublisher,
    meta: &Metadata,
    kind: &str,
    media: Option<(&str, &Value)>,
    target: Option<u64>,
) {
    let bytes = meta
        .frame(kind, media, publisher.presence_server_id())
        .to_string()
        .into_bytes();
    if let Some(user) = target {
        let _ = publisher.publish_call_wire(user, &bytes).await;
    } else {
        let _ = tokio::join!(
            publisher.publish_call_wire(meta.caller_id, &bytes),
            publisher.publish_call_wire(meta.callee_id, &bytes)
        );
    }
}

/// 构造统一的通用信令无效错误帧，直接回传给当前发送方连接。
fn error() -> Value {
    json!({"type":"error","data":{"message":"通话操作无效"},"timestamp":timestamp_ms()})
}

/// 单条 WebSocket 连接持有的 WebRTC 通话上下文，跟踪本连接唯一 ID、当前绑定的通话记录及主叫响铃超时点。
pub(crate) struct Socket {
    connection: String,
    bound: Option<Record>,
    ring_at: Option<Instant>,
}

impl Socket {
    /// 为新建立的 WebSocket 连接分配唯一 `ws_<uuid>` 连接标识并初始化空绑定状态。
    pub(crate) fn new() -> Self {
        Self {
            connection: format!("ws_{}", uuid::Uuid::new_v4()),
            bound: None,
            ring_at: None,
        }
    }

    /// 返回当前 WebSocket 连接的唯一标识，用于存储层校验连接绑定。
    pub(crate) fn id(&self) -> &str {
        &self.connection
    }

    /// 返回主叫响铃本地定时器的到期时刻（供外部连接事件循环驱动 `ring_timer`）。
    pub(crate) fn deadline(&self) -> Option<Instant> {
        self.ring_at
    }

    /// 仅当本地绑定记录恰好指向指定 `call_id` 时清理绑定与响铃计时器，避免误清后续新通话。
    fn clear(&mut self, call_id: &str) {
        if self
            .bound
            .as_ref()
            .is_some_and(|call| call.metadata.call_id == call_id)
        {
            self.bound = None;
            self.ring_at = None;
        }
    }

    /// 处理来自客户端 WebSocket 的上行通话信令帧。
    /// 返回 `Some(Value)` 表示需立即直接回发给发送方的单播响应（如错误、`call_busy`、`call_unavailable`）；
    /// 返回 `None` 表示已交由 Pub/Sub 通道异步分发。
    pub(crate) async fn incoming(
        &mut self,
        state: &NativeState,
        user: u64,
        value: &Value,
    ) -> Option<Value> {
        let Some(command) = command(value) else {
            return Some(error());
        };
        // 每次上行信令都实时核验私聊对端权限，防止拉黑或删除会话后继续交互。
        let Some(peer) = current_peer(state, user, command.conversation).await else {
            return Some(error());
        };
        // 仅 Invite 携带 mode；预构元数据以便在存储故障或对端占线时回送特定业务事件帧。
        let invite_meta = command.mode.map(|mode| Metadata {
            call_id: command.call_id.into(),
            conversation_id: command.conversation,
            caller_id: user,
            callee_id: peer,
            mode,
            caller_client_id: command.client.into(),
            callee_client_id: None,
        });
        let unavailable = || {
            invite_meta
                .as_ref()
                .map(|meta| meta.frame("call_unavailable", None, None))
                .unwrap_or_else(error)
        };
        let Some(store) = &state.calls.store else {
            return Some(unavailable());
        };
        let transition = Transition {
            action: command.action,
            call_id: command.call_id.into(),
            conversation: command.conversation,
            actor: user,
            peer,
            client: command.client.into(),
            connection: self.connection.clone(),
            mode: command.mode,
        };
        match store.transition(transition).await {
            Err(_) => Some(unavailable()),
            Ok(Outcome::Busy) => Some(
                invite_meta
                    .as_ref()
                    .map(|meta| meta.frame("call_busy", None, None))
                    .unwrap_or_else(error),
            ),
            Ok(Outcome::Missing | Outcome::Denied) => Some(error()),
            Ok(Outcome::Timeout(record)) => {
                // 响铃阶段已超时：清理本地绑定并向双方广播 call_timeout。
                self.clear(&record.metadata.call_id);
                publish(state, &record.metadata, "call_timeout", None, None).await;
                None
            }
            Ok(Outcome::Expired(record)) => {
                // 已接通/协商阶段超限：清理本地绑定并向双方广播 call_hangup。
                self.clear(&record.metadata.call_id);
                publish(state, &record.metadata, "call_hangup", None, None).await;
                None
            }
            Ok(Outcome::Ok(record)) => {
                match command.action {
                    Action::Invite | Action::Accept => {
                        // 二次核验状态机确已将当前 `(connection, client)` 绑定为通话参与者，避免异常覆盖。
                        if record.connection(user)
                            != Some((self.connection.as_str(), command.client))
                        {
                            return Some(error());
                        }
                        // 主叫发起呼叫时按存储返回的 deadline 设置本地响铃超时点；被叫接听不设响铃定时。
                        self.ring_at = (command.action == Action::Invite).then(|| {
                            Instant::now()
                                + Duration::from_millis(
                                    record.deadline.saturating_sub(timestamp_ms()),
                                )
                        });
                        self.bound = Some(record.clone());
                    }
                    Action::Reject | Action::Cancel | Action::Hangup => self.clear(command.call_id),
                    _ => {}
                }
                // 携带媒体载荷（SDP/ICE）的信令仅定向发给对端；状态控制帧广播给双方（含多端同步）。
                let target = command.media.is_some().then_some(peer);
                publish(state, &record.metadata, command.kind, command.media, target).await;
                None
            }
        }
    }

    /// 对当前连接已绑定的通话执行内部收尾动作（`Expire` 或 `Disconnect`），并在终结时广播对应事件。
    async fn close_bound(&mut self, state: &NativeState, user: u64, action: Action) {
        self.ring_at = None;
        let (Some(store), Some(bound)) = (&state.calls.store, self.bound.as_ref()) else {
            return;
        };
        let (Some(peer), Some((_, client))) = (bound.metadata.peer(user), bound.connection(user))
        else {
            return;
        };
        // A revoked participant still releases the binding. Deliveries are fenced separately.
        // 不再依赖当前会话权限检查，保证即使用户已被拉黑或移除仍能释放 Redis 占线锁；消息投递另由 `can_receive` 拦截。
        let outcome = store
            .transition(Transition {
                action,
                call_id: bound.metadata.call_id.clone(),
                conversation: bound.metadata.conversation_id,
                actor: user,
                peer,
                client: client.to_owned(),
                connection: self.connection.clone(),
                mode: None,
            })
            .await;
        match outcome {
            Ok(Outcome::Timeout(record)) => {
                self.clear(&record.metadata.call_id);
                publish(state, &record.metadata, "call_timeout", None, None).await;
            }
            Ok(Outcome::Expired(record)) => {
                self.clear(&record.metadata.call_id);
                publish(state, &record.metadata, "call_hangup", None, None).await;
            }
            Ok(Outcome::Ok(record)) if action == Action::Disconnect => {
                // 断连收尾按断连前阶段对外映射事件：响铃中断连通知取消（call_cancel），接通后断连通知挂断（call_hangup）。
                self.clear(&record.metadata.call_id);
                let kind = if record.stage == Stage::Ringing {
                    "call_cancel"
                } else {
                    "call_hangup"
                };
                publish(state, &record.metadata, kind, None, None).await;
            }
            Ok(Outcome::Missing) => self.bound = None,
            _ => {}
        }
    }

    /// 本地响铃定时器到期触发：尝试在存储中以 `Expire` 结算超时通话。
    pub(crate) async fn expire(&mut self, state: &NativeState, user: u64) {
        self.close_bound(state, user, Action::Expire).await;
    }

    /// WebSocket 连接关闭触发：自动以 `Disconnect` 释放当前连接绑定的活跃通话。
    pub(crate) async fn disconnect(&mut self, state: &NativeState, user: u64) {
        self.close_bound(state, user, Action::Disconnect).await;
    }

    /// 下行投递门禁：在将 Pub/Sub 通话帧写入本 WebSocket 连接前执行权限、状态一致性与连接归属校验。
    /// 返回 `true` 才允许下发给客户端，同时同步更新本连接的 `bound` 与 `ring_at` 状态。
    pub(crate) async fn can_receive(
        &mut self,
        state: &NativeState,
        user: u64,
        body: &[u8],
    ) -> bool {
        let Some(event) = Event::parse(body) else {
            return false;
        };
        let Some(peer) = event.metadata.peer(user) else {
            return false;
        };
        // 下发前复核私聊会话与拉黑状态，阻断权限变更后的越权投递。
        if current_peer(state, user, event.metadata.conversation_id).await != Some(peer) {
            return false;
        }
        // 终态通知无需查库（此时活跃记录通常已删除），直接放行并清理本连接残留绑定。
        if matches!(
            event.kind.as_str(),
            "call_cancel" | "call_reject" | "call_hangup" | "call_timeout"
        ) {
            self.clear(&event.metadata.call_id);
            return true;
        }
        // 非终态事件必须反查当前存储记录，防止过期或伪造的旧 Pub/Sub 帧穿透。
        let Some(store) = &state.calls.store else {
            return false;
        };
        let Ok(Some(record)) = store.current(&event.metadata.call_id).await else {
            return false;
        };
        // durable 模式已在 `durable::current` 内基于 Redis 时钟过滤超时；非 durable 模式需在此按本地时钟校验 deadline。
        if record.metadata != event.metadata
            || (!durable::enabled() && record.deadline <= timestamp_ms())
        {
            return false;
        }
        if event.kind == "call_invite" {
            return record.stage == Stage::Ringing;
        }
        if event.kind == "call_accept" {
            // 若本连接就是发起该通话的主叫连接，收到接听事件后立即关闭响铃定时并刷新绑定记录。
            if self
                .bound
                .as_ref()
                .is_some_and(|old| old.metadata.call_id == record.metadata.call_id)
            {
                self.ring_at = None;
                self.bound = Some(record);
            }
            return true;
        }
        // 媒体协商帧（Offer/Answer/ICE）必须处于非响铃期，且仅投递给该用户在状态机中精确绑定的那条 WebSocket 连接。
        if !event.media() || record.stage == Stage::Ringing {
            return false;
        }
        let Some((connection, _)) = record.connection(user) else {
            return false;
        };
        if connection != self.connection {
            return false;
        }
        // 按媒体协商方向与阶段严格放行：Offer 仅发给被叫、Answer 仅发给主叫且需已推进至 Connected、ICE 双向放行。
        match event.kind.as_str() {
            "call_sdp_offer" => {
                user == event.metadata.callee_id && record.stage != Stage::AwaitOffer
            }
            "call_sdp_answer" => {
                user == event.metadata.caller_id && record.stage == Stage::Connected
            }
            "call_ice" => true,
            _ => false,
        }
    }
}

/// 供 WebSocket 事件循环 `tokio::select!` 使用的响铃定时器 Future；无截止时刻时永久挂起避免空转唤醒。
pub(crate) async fn ring_timer(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}
