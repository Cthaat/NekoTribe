// 全局搜索热词事件存储模块（基于 Redis 有序集合 ZSET）。
// 记录附带公开命中实体溯源的搜索事件，并按 24 小时 / 7 天滑动窗口聚合为 `Events`，
// 供上游 `http.rs` 与 `sources::recheck` 在响应热搜榜时实时复核内容公开性与访问者权限。

use super::{
    protocol::{valid_folded_key, TYPES},
    sources::Events,
};
use redis::{aio::ConnectionManager, Client, RedisError};
use std::{sync::Arc, time::Duration};
use tokio::sync::OnceCell;
use uuid::Uuid;

/// 热搜事件 ZSET 的 Redis 键名，score 为 Redis 服务端毫秒时间戳。
const KEY: &str = "neko:v2:search:trending:1";
/// 7 天滑动窗口时长（毫秒），同时也是 ZSET 过期事件的清理保留阈值。
const WEEK: i64 = 604_800_000;
/// 24 小时滑动窗口时长（毫秒）。
const DAY: i64 = 86_400_000;

/// 热搜事件读写客户端，通过 `OnceCell` 懒初始化并复用具备自动重连能力的 `ConnectionManager`。
#[derive(Clone)]
pub struct Trends {
    client: Client,
    connection: Arc<OnceCell<ConnectionManager>>,
}
impl Trends {
    /// 构造热搜客户端；实际 Redis 连接延迟到首次读写时建立。
    pub fn new(client: Client) -> Self {
        Self {
            client,
            connection: Arc::default(),
        }
    }
    /// 获取或懒初始化可并发克隆复用的异步 Redis 连接管理器。
    async fn connection(&self) -> Result<ConnectionManager, RedisError> {
        self.connection
            .get_or_try_init(|| self.client.get_connection_manager())
            .await
            .cloned()
    }
    /// 读取 Redis 服务端 `TIME` 并换算为毫秒时间戳，避免多应用节点时钟漂移导致时间窗口错位。
    async fn now(con: &mut ConnectionManager) -> Result<i64, RedisError> {
        let (s, us): (i64, i64) = redis::cmd("TIME").query_async(con).await?;
        Ok(s * 1000 + us / 1000)
    }
    /// 异步尽力写入一条搜索热词事件及溯源实体 `(kind, id)`。
    /// 设有 2 秒超时且吞掉异常，确保热搜埋点故障不会阻塞或打断主搜索请求。
    pub async fn record(&self, term: &str, source: (String, String)) {
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let mut con = self.connection().await?;
            let now = Self::now(&mut con).await?;
            // 附加唯一 UUIDv4 防止同一关键词的多次搜索在 ZSET 中被去重覆盖。
            let member = serde_json::json!([Uuid::new_v4().to_string(), term, source.0, source.1])
                .to_string();
            // 使用原子事务管线先清理超过 7 天的旧事件，再以 `ZADD NX` 写入本次事件（重试重放时保持原始分数不变）。
            // A replay of this pipeline uses the original score and bytes.
            redis::pipe()
                .atomic()
                .cmd("ZREMRANGEBYSCORE")
                .arg(KEY)
                .arg("-inf")
                .arg(now - WEEK)
                .ignore()
                .cmd("ZADD")
                .arg(KEY)
                .arg("NX")
                .arg(now)
                .arg(member)
                .ignore()
                .query_async::<()>(&mut con)
                .await
        })
        .await;
    }
    /// 读取指定滑动窗口（`week=true` 为 7 天，`false` 为 24 小时）内的热搜事件并按 `(kind, id)` 归并计数。
    /// 设有 4 秒超时，连接超时或 Redis 异常统一映射为 `Unavailable` 供上层返回 503。
    pub async fn read(&self, week: bool) -> Result<Events, super::Unavailable> {
        tokio::time::timeout(Duration::from_secs(4), async {
            let mut con = self.connection().await?;
            let now = Self::now(&mut con).await?;
            // 使用左开右闭区间 `(now - window, now]` 提取当前有效时间窗内的原始事件。
            let rows: Vec<String> = redis::cmd("ZRANGEBYSCORE")
                .arg(KEY)
                .arg(format!("({}", now - if week { WEEK } else { DAY }))
                .arg(now)
                .query_async(&mut con)
                .await?;
            let mut events = Events::new();
            for raw in rows {
                // 静默跳过格式损坏或不符合协议约束的脏成员，避免单条脏数据导致整个热搜接口不可用。
                let Ok((uuid, term, kind, id)) =
                    serde_json::from_str::<(String, String, String, String)>(&raw)
                else {
                    continue;
                };
                if !Uuid::parse_str(&uuid).is_ok_and(|u| u.to_string() == uuid)
                    || !valid_folded_key(&term)
                    || !TYPES.contains(&kind.as_str())
                    || id.is_empty()
                {
                    continue;
                }
                // 按溯源实体 `(kind, id)` 归并同一实体下各搜索词的触发次数，便于后续批量回表复核。
                *events
                    .entry((kind, id))
                    .or_default()
                    .entry(term)
                    .or_default() += 1;
            }
            Ok::<_, RedisError>(events)
        })
        .await
        .map_err(|_| super::Unavailable)?
        .map_err(|_| super::Unavailable)
    }
}
