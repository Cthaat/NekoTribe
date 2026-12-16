// 异步 Redis 连接池封装模块，支持启动期优雅降级与缓存命中率指标上报。
// 基于 `redis::aio::ConnectionManager` 实现可克隆共享的多路复用连接与自动重连；
// 若连接初始化失败，不阻断服务启动，而是进入降级态并在调用时返回 `RedisError::Unavailable`。

use redis::{aio::ConnectionManager, AsyncCommands, Client};

use crate::config::env::RedisConfig;

/// Redis 缓存池操作错误类型，区分降级不可用与底层驱动通信故障。
#[derive(Debug, thiserror::Error)]
pub enum RedisError {
    /// Redis 连接池处于未初始化/降级状态，附带具体不可用原因。
    #[error("redis unavailable: {0}")]
    Unavailable(String),
    /// 底层 `redis` 驱动返回的协议或网络错误。
    #[error(transparent)]
    Driver(#[from] redis::RedisError),
}

/// 可廉价克隆共享的异步 Redis 客户端池包装器。
#[derive(Clone)]
pub struct RedisPool {
    /// 正常连接态下的多路复用连接管理器；降级态为 `None`。
    manager: Option<ConnectionManager>,
    /// 进入降级态时记录的错误原因，供健康检查与日志诊断使用。
    unavailable_reason: Option<String>,
}

impl RedisPool {
    /// 按配置异步连接 Redis；URL 解析或握手失败时自动降级为不可用实例而非中断进程启动。
    pub async fn connect(config: &RedisConfig) -> Self {
        let url = config.connection_url();
        match Client::open(url.as_str()) {
            Ok(client) => match client.get_connection_manager().await {
                Ok(manager) => Self {
                    manager: Some(manager),
                    unavailable_reason: None,
                },
                Err(error) => Self::degraded(error.to_string()),
            },
            Err(error) => Self::degraded(error.to_string()),
        }
    }

    /// 显式构造处于降级态的 `RedisPool`，用于禁用 Redis、连接失败或单元测试场景。
    pub fn degraded(reason: impl Into<String>) -> Self {
        Self {
            manager: None,
            unavailable_reason: Some(reason.into()),
        }
    }

    /// 返回当前是否持有活跃的 Redis 连接管理器。
    pub fn is_available(&self) -> bool {
        self.manager.is_some()
    }

    /// 返回降级不可用的原因说明；正常可用时为 `None`。
    pub fn unavailable_reason(&self) -> Option<&str> {
        self.unavailable_reason.as_deref()
    }

    /// 向 Redis 发送 `PING` 探测连通性，正常返回 `"PONG"`。
    pub async fn ping(&self) -> Result<String, RedisError> {
        let mut manager = self.manager()?;
        redis::cmd("PING")
            .query_async(&mut manager)
            .await
            .map_err(Into::into)
    }

    /// 读取指定键的字符串值，并向全局可观测性指标上报 `Hit`/`Miss`/`Degraded` 状态。
    pub async fn get(&self, key: &str) -> Result<Option<String>, RedisError> {
        use crate::observability::{metrics, CacheResult};
        let result = match self.manager() {
            Ok(mut manager) => manager.get(key).await.map_err(Into::into),
            Err(error) => Err(error),
        };
        // 将正常命中、空值未命中及降级/通信失败分别计入缓存观测指标。
        metrics().cache(match &result {
            Ok(Some(_)) => CacheResult::Hit,
            Ok(None) => CacheResult::Miss,
            Err(_) => CacheResult::Degraded,
        });
        result
    }

    /// 写入带过期时间（秒）的字符串缓存键值（`SETEX`）。
    pub async fn set_ex(&self, key: &str, value: &str, ttl_seconds: u64) -> Result<(), RedisError> {
        let mut manager = self.manager()?;
        manager
            .set_ex(key, value, ttl_seconds)
            .await
            .map_err(Into::into)
    }

    /// 原子递增缓存标签版本号并刷新该标签键的过期时间，返回递增后的最新版本号。
    pub async fn incr_tag(&self, key: &str, ttl_seconds: i64) -> Result<i64, RedisError> {
        let mut manager = self.manager()?;
        // 先 INCR 推进标签版本使关联旧缓存键自然失效，再续期 TTL 防止冷标签永久驻留内存。
        let value = manager.incr(key, 1).await?;
        let _: bool = manager.expire(key, ttl_seconds).await?;
        Ok(value)
    }

    /// 向指定 Redis Pub/Sub 频道发布消息，返回接收到该消息的订阅者数量。
    pub async fn publish(&self, channel: &str, payload: &str) -> Result<usize, RedisError> {
        let mut manager = self.manager()?;
        manager.publish(channel, payload).await.map_err(Into::into)
    }

    /// 克隆底层多路复用连接管理器；若当前处于降级态则携带记录原因返回 `RedisError::Unavailable`。
    fn manager(&self) -> Result<ConnectionManager, RedisError> {
        self.manager.clone().ok_or_else(|| {
            RedisError::Unavailable(
                self.unavailable_reason
                    .clone()
                    .unwrap_or_else(|| "connection manager missing".to_string()),
            )
        })
    }
}
