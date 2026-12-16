// 实时通知与聊天频道的事件订阅源模块。
// 职责：定义 WebSocket 下行事件订阅抽象（NotificationSource）及基于 Redis Pub/Sub 的实现（RedisNotificationSource）。
// 核心流程：为用户连接订阅个人频道与全局在线状态频道，或按需订阅群聊频道；后台独立协程持续过滤并转发原始帧。
// 关键不变量：全进程通过 Semaphore(1024) 限制并发 PubSub 订阅连接数防资源耗尽；单帧超过 256 KiB 或未通过
// 频道白名单校验即丢弃；有界通道（容量 16）溢出或下游关闭时立即终止后台任务并归还许可，交由 WebSocket 断连恢复。

use crate::{
    cache::tags::REDIS_CHANNELS, config::env::RedisConfig, notification_events::EventError,
};
use futures_util::StreamExt;
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio::sync::{mpsc, Semaphore};

/// 订阅结果装箱 Future，成功时返回承载原始 JSON 字节帧的有界接收端。
pub type SubscriptionFuture<'a> =
    Pin<Box<dyn Future<Output = Result<mpsc::Receiver<Vec<u8>>, EventError>> + Send + 'a>>;

/// WebSocket 实时事件订阅源端口抽象，便于生产接入 Redis 与测试替换内存桩。
pub trait NotificationSource: Send + Sync {
    /// 订阅指定用户的个人事件流（包含用户通知/私信/通话与全局在线状态）。
    fn subscribe(&self, user: u64) -> SubscriptionFuture<'_>;
    /// 订阅指定群聊频道的房间广播事件流，默认实现返回不可用错误。
    fn subscribe_chat_channel(&self, _channel_id: u64) -> SubscriptionFuture<'_> {
        Box::pin(async { Err(EventError) })
    }
}

/// 基于 Redis Pub/Sub 的事件订阅源，内置全局 1024 并发订阅槽位保护。
pub struct RedisNotificationSource {
    client: redis::Client,
    slots: Arc<Semaphore>,
}
impl RedisNotificationSource {
    /// 校验配置并创建惰性 Redis 客户端，同时初始化 1024 个并发订阅许可。
    pub fn new(config: &RedisConfig) -> Result<Self, EventError> {
        let client = redis::Client::open(config.connection_url()).map_err(|_| EventError)?;
        Ok(Self {
            client,
            slots: Arc::new(Semaphore::new(1024)),
        })
    }
    /// 建立独占异步 PubSub 连接并订阅一组频道，随后启动后台任务按 `matches` 过滤并写入有界通道。
    async fn subscribe_channels(
        &self,
        channels: Vec<String>,
        matches: impl Fn(&str, &[u8]) -> bool + Send + 'static,
    ) -> Result<mpsc::Receiver<Vec<u8>>, EventError> {
        // 非阻塞抢占并发订阅许可，避免突发连接耗尽 Redis 连接数或文件描述符。
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| EventError)?;
        let mut pubsub =
            tokio::time::timeout(Duration::from_millis(1500), self.client.get_async_pubsub())
                .await
                .map_err(|_| EventError)?
                .map_err(|_| EventError)?;
        for channel in channels {
            tokio::time::timeout(Duration::from_millis(1500), pubsub.subscribe(channel))
                .await
                .map_err(|_| EventError)?
                .map_err(|_| EventError)?;
        }
        // 使用容量 16 的有界通道实现背压，避免慢消费者在内存中无界堆积消息。
        let (tx, rx) = mpsc::channel(16);
        tokio::spawn(async move {
            // 将信号量许可移入后台任务生命周期，任务退出时通过 Drop 自动释放槽位。
            let _permit = permit;
            let mut stream = pubsub.on_message();
            loop {
                tokio::select! {
                    // 下游 WebSocket 已关闭接收端时立即退出，释放 Redis PubSub 连接。
                    _=tx.closed()=>break,
                    message=stream.next()=>{
                        let Some(message)=message else {break};
                        // 丢弃超过 256 KiB 或与频道契约不匹配的非法载荷，防止脏数据进入连接循环。
                        let payload=message.get_payload_bytes();if payload.len()>262144 || !matches(message.get_channel_name(), payload) {continue;}
                        // 缓冲区满说明下游消费严重落后，直接退出流以触发上层关闭或重连，避免无声丢帧导致状态不一致。
                        if tx.try_send(payload.to_vec()).is_err(){break;}
                    }
                }
            }
        });
        Ok(rx)
    }
}
impl NotificationSource for RedisNotificationSource {
    fn subscribe(&self, user: u64) -> SubscriptionFuture<'_> {
        Box::pin(async move {
            if user == 0 || user > crate::notification_websocket::MAX_SOCKET_ID {
                return Err(EventError);
            }
            let channel = format!("{}{user}", REDIS_CHANNELS.user_prefix);
            // 同一 PubSub 连接合并订阅个人频道与全局 ws:presence，并按频道归属严格隔离合法事件类型。
            self.subscribe_channels(
                vec![channel.clone(), "ws:presence".into()],
                move |received, payload| {
                    crate::notification_websocket::event_matches_channel(
                        received, &channel, payload,
                    )
                },
            )
            .await
        })
    }
    fn subscribe_chat_channel(&self, channel_id: u64) -> SubscriptionFuture<'_> {
        Box::pin(async move {
            if channel_id == 0 || channel_id > crate::notification_websocket::MAX_SOCKET_ID {
                return Err(EventError);
            }
            let channel = format!("{}{channel_id}", REDIS_CHANNELS.chat_channel_prefix);
            // 仅放行来自目标群聊频道且满足群聊事件契约的帧。
            self.subscribe_channels(vec![channel.clone()], move |received, payload| {
                received == channel
                    && crate::notification_websocket::valid_chat_event(channel_id, payload)
            })
            .await
        })
    }
}
