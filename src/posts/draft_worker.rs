// 定时帖子草稿后台扫描与自动发布 worker 模块。
// 核心流程：服务在 `BackendMode::Native` 模式下启动 Tokio 周期循环，按 `post-drafts` 契约间隔扫描到期草稿 ID 批次，逐条在独立阻塞事务中加锁认领发布，并在发布成功后异步派发对应普通帖或群组帖通知。
// 关键不变量：单轮扫描、单条发布或通知投递失败仅记录告警日志而不中断常驻 worker；使用 `MissedTickBehavior::Skip` 防止慢周期导致重复积压触发。

use super::{
    create_notification::{self, NotificationContext},
    draft_input::Post,
    draft_store::{self, Notice},
};
use crate::{
    auth::session_repository::OracleSessions,
    config::env::{AppConfig, BackendMode},
    db::pool::OraclePool,
    group_post_write,
    notification_events::{NotificationPublisher, RedisNotificationPublisher},
};
use std::time::Duration;
use tokio::{
    task::JoinHandle,
    time::{interval_at, Instant, MissedTickBehavior},
};

/// 启动定时草稿后台发布协程；仅在原生后端模式且具备原生存储配置时生效，否则返回 `None`。
pub fn start(config: &AppConfig) -> Option<JoinHandle<()>> {
    if config.backend_mode != BackendMode::Native {
        return None;
    }
    let storage = config.native.as_ref()?.storage_urls.clone();
    let pool = OraclePool::new(config.oracle.clone());
    let repository = OracleSessions {
        executor: pool.clone(),
    };
    // Redis 发布器初始化失败时优雅降级为 `None`，仍继续执行草稿发布与站内通知入库。
    let publisher = RedisNotificationPublisher::new(&config.redis).ok();
    Some(tokio::spawn(async move {
        let period = Duration::from_secs(draft_store::contract().sweep_interval_seconds);
        let mut ticks = interval_at(Instant::now() + period, period);
        // 若上一轮发布耗时超出间隔，直接跳过积压 tick 避免连续突刺扫描数据库。
        ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let context = NotificationContext {
            repository: &repository,
            storage: &storage,
            publisher: publisher
                .as_ref()
                .map(|publisher| publisher as &dyn NotificationPublisher),
        };
        loop {
            ticks.tick().await;
            // 拉取本轮到期草稿候选 ID；数据库不可用时记录告警并等待下一周期。
            let ids = match pool.run_blocking(draft_store::candidates).await {
                Ok(ids) => ids,
                Err(_) => {
                    tracing::warn!("post draft scan incomplete");
                    continue;
                }
            };
            // 逐条在独立事务中认领发布，隔离单条草稿失败对同批次其余草稿的影响。
            for id in ids {
                let post_storage = storage.clone();
                match pool
                    .run_blocking(move |connection| {
                        draft_store::publish_due(connection, id, &post_storage)
                    })
                    .await
                {
                    Ok(Some(notice)) => notify(&context, notice).await,
                    Ok(None) => {}
                    Err(_) => tracing::warn!("scheduled post draft publication incomplete"),
                }
            }
        }
    }))
}

/// 在草稿成功发布为正式帖子后，按普通帖或群组帖路径派发通知；失败仅记录告警不阻断流程。
pub(super) async fn notify(context: &NotificationContext<'_>, notice: Notice) {
    let delivered = match notice.post {
        Post::Regular(input) => {
            create_notification::notify_created_with(context, notice.owner, notice.post_id, &input)
                .await
                .is_ok()
        }
        Post::Group { group, input } => group_post_write::notify_with(
            context,
            notice.owner,
            group,
            notice.post_id,
            &input.content,
        )
        .await
        .is_ok(),
    };
    if !delivered {
        tracing::warn!("post draft notification unavailable");
    }
}
