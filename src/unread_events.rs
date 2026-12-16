// 未读摘要失效提示（unread_summary_invalidated）调度与受众查询模块。
// 职责：通过 `tokio::task_local!` 将实时事件发布器与仓储绑定到请求或后台作业作用域内，
// 当未读计数源数据发生变更时，以非阻塞、有界并发的方式向受影响用户扇出失效提示。
// 核心流程：中间件 `scope` / `background` 注入上下文 -> 仓储写操作提交后触发 `owner_changed` 或 `audience_changed` ->
// 后台任务按游标（每次 128 人）分页查询受众并发布轻量失效事件，由客户端自行调用权威 GET 接口刷新摘要。
// 关键不变量：失效提示属尽力而为（best-effort），受全局 32 并发信号量与 5 秒单任务超时约束，绝不阻塞或失败主写链路。

use crate::auth::sessions::SessionRepository;
use crate::notification_events::NotificationPublisher;
use axum::{
    extract::{Request, State},
    middleware::Next,
    response::Response,
};
use std::sync::{Arc, OnceLock};
use tokio::sync::Semaphore;

/// 推送给 WebSocket 客户端的未读摘要失效事件类型名。
pub(crate) const KIND: &str = "unread_summary_invalidated";
type Publisher = Arc<dyn NotificationPublisher>;

// Repository writes can commit before a later hydration, item, or HTTP operation fails.
// Scope the publisher to this router/request, including its awaited repository calls.
// 仓储写事务可能早于后续水合或 HTTP 拼装步骤提交，因此通过 task_local 将投递上下文绑定到整个请求链路上。
type Routes = (Option<Publisher>, Arc<dyn SessionRepository>);
struct Delivery {
    publisher: Publisher,
    repository: Arc<dyn SessionRepository>,
}

tokio::task_local! { static DELIVERY: Delivery; }

/// Axum 中间件：在启用事件发布器时为当前请求及其下游所有仓储异步调用建立 `DELIVERY` 任务局部作用域。
pub(crate) async fn scope(
    State((publisher, repository)): State<Routes>,
    request: Request,
    next: Next,
) -> Response {
    match publisher {
        Some(publisher) => {
            DELIVERY
                .scope(
                    Delivery {
                        publisher,
                        repository,
                    },
                    next.run(request),
                )
                .await
        }
        None => next.run(request).await,
    }
}

/// 在受限的后台协程中异步调度失效通知任务：无活跃作用域或并发槽位（上限 32）已满时直接丢弃，
/// 单个任务统一施加 5 秒超时防慢查询或 Redis 抖动堆积。
fn schedule<F, Fut>(build: F)
where
    F: FnOnce(Publisher) -> Fut,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let Ok(publisher) = DELIVERY.try_with(|d| d.publisher.clone()) else {
        return;
    };
    static JOBS: OnceLock<Arc<Semaphore>> = OnceLock::new();
    let Ok(slot) = JOBS
        .get_or_init(|| Arc::new(Semaphore::new(32)))
        .clone()
        .try_acquire_owned()
    else {
        return; // best-effort hints; the next authoritative GET remains fresh
    };
    let job = build(publisher);
    tokio::spawn(async move {
        // 信号量许可随任务生命周期自动释放，确保并发上限精确维持在 32。
        let _slot = slot;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), job).await;
    });
}

/// 单用户自身未读状态变化后触发的定向摘要失效提示。
pub(crate) fn owner_changed(owner: u64) {
    schedule(move |publisher| async move {
        let _ = publisher.publish_summary(owner).await;
    });
}

/// 未读摘要广播受众分类，决定 `recipients` 执行哪条受众分页查询 SQL。
#[derive(Clone)]
pub enum Audience {
    /// 指定频道产生新消息：`(channel_id, message_id)`，通知已读游标落后的成员。
    ChannelMessage(u64, u64),
    /// 指定用户资料变更或停用，通知与其存在未读私信的会话对端。
    DirectPeers(u64),
    /// 指定频道被软删除，补偿通知此前在该频道仍有未读消息的成员。
    RemovedChannel(u64),
    /// 公开频道被改为私密，补偿通知原本可见且存在未读消息的普通成员。
    PublicChannelVisibility(u64),
    /// 群组解散或停用，通知群内有未读频道消息的成员及持有待处理邀请的被邀请人。
    DissolvedGroup(u64),
    /// 审核队列状态变化，通知当前生效审核员名单内的所有活跃管理员。
    Moderators(Arc<crate::ai::conversation_store::ModerationPolicy>),
}

/// 用户资料/可用状态变更时，同时使本人及其有未读私信的对端用户摘要失效。
pub(crate) fn profile_changed(user: u64) {
    owner_changed(user);
    audience_changed(Audience::DirectPeers(user));
}

/// 为非 HTTP 触发的后台任务手动建立 `DELIVERY` 作用域，使其内部仓储写操作同样能发出摘要失效提示。
pub(crate) async fn background(
    publisher: Publisher,
    repository: Arc<dyn SessionRepository>,
    work: impl std::future::Future<Output = ()>,
) {
    DELIVERY
        .scope(
            Delivery {
                publisher,
                repository,
            },
            work,
        )
        .await;
}

/// 待审工单数量变更时触发：按实例审核上限策略向当前在任审核员广播摘要失效。
pub(crate) fn moderators_changed(
    settings: Option<&crate::ai::conversation_http::ModerationSettings>,
) {
    if let Some(settings) = settings {
        audience_changed(Audience::Moderators(Arc::new(settings.policy())));
    }
}

/// 启动后台游标分页循环，按 `user_id` 升序分批拉取受影响用户并逐一推送未读摘要失效提示。
pub(crate) fn audience_changed(audience: Audience) {
    let Ok(repository) = DELIVERY.try_with(|d| d.repository.clone()) else {
        return;
    };
    schedule(move |publisher| async move {
        let mut after = 0;
        loop {
            let Ok(users) = repository.summary_recipients(audience.clone(), after).await else {
                return;
            };
            if users.is_empty() {
                return;
            }
            for owner in users {
                // 守卫游标严格单调递增，防止异常或重复行引发无限分页循环。
                if owner <= after {
                    return;
                }
                after = owner;
                let _ = publisher.publish_summary(owner).await;
            }
        }
    });
}

/// 按受众类型与游标 `after` 分页查询下一批（最多 128 名）需刷新未读摘要的用户 ID。
/// 所有分支 SQL 均保证按 `user_id` 升序返回，与 `unread_summary.sql` 中的未读口径保持一致。
pub(crate) async fn recipients<E: crate::auth::session_repository::SessionExecutor>(
    executor: &E,
    audience: Audience,
    after: u64,
) -> Result<Vec<u64>, crate::auth::sessions::SessionStoreError> {
    use crate::auth::sessions::SessionStoreError;
    use crate::db::{oracle::BindMap, value::DbValue};
    // 频道场景：筛选活跃群内处于 active/muted 的成员，按新消息 ID 或未读存在性匹配，并处理频道删除/公开转私密补偿。
    const CHANNEL: &str = "SELECT gm.user_id FROM n_chat_channels c
        JOIN n_groups g ON g.group_id=c.group_id AND g.is_deleted=0 AND g.is_active=1
        JOIN n_group_members gm ON gm.group_id=g.group_id AND gm.status IN ('active','muted')
        LEFT JOIN n_chat_channel_reads r ON r.channel_id=c.channel_id AND r.user_id=gm.user_id
        WHERE c.channel_id=:id AND (c.is_deleted=0 OR :removed=1)
        AND ((:message_id>0 AND :message_id>NVL(r.last_read_message_id,0))
            OR (:message_id=0 AND EXISTS (SELECT 1 FROM n_chat_messages m WHERE m.channel_id=c.channel_id
                AND m.is_deleted=0 AND m.message_id>NVL(r.last_read_message_id,0))))
        AND (c.is_private=0 OR :was_public=1 OR gm.role IN ('owner','admin','moderator'))
        AND gm.user_id>:after_id ORDER BY gm.user_id FETCH FIRST 128 ROWS ONLY";
    // 私信对端场景：定位存在来自 :id 且超过对端已读游标的未删除私信的所有对话另一方。
    const PEERS: &str = "WITH peers AS (
        SELECT conversation_id,CASE WHEN user_low_id=:id THEN user_high_id ELSE user_low_id END AS user_id
        FROM n_direct_conversations WHERE :id IN (user_low_id,user_high_id) AND is_deleted=0)
        SELECT p.user_id FROM peers p
        LEFT JOIN n_direct_conversation_reads r ON r.conversation_id=p.conversation_id AND r.user_id=p.user_id
        WHERE p.user_id>:after_id AND EXISTS (SELECT 1 FROM n_direct_messages m
            WHERE m.conversation_id=p.conversation_id AND m.sender_id=:id
            AND m.is_deleted=0 AND m.message_id>NVL(r.last_read_message_id,0))
        ORDER BY p.user_id FETCH FIRST 128 ROWS ONLY";
    // 群组解散场景：合并有未读频道消息的成员与持有未过期且未用尽待处理群邀请的被邀请人（UNION 自动去重）。
    const GROUP: &str = "SELECT user_id FROM (
        SELECT gm.user_id FROM n_group_members gm
        JOIN n_chat_channels c ON c.group_id=gm.group_id AND c.is_deleted=0
        LEFT JOIN n_chat_channel_reads r ON r.channel_id=c.channel_id AND r.user_id=gm.user_id
        WHERE gm.group_id=:id AND gm.status IN ('active','muted')
            AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))
            AND EXISTS (SELECT 1 FROM n_chat_messages m WHERE m.channel_id=c.channel_id AND m.is_deleted=0
                AND m.message_id>NVL(r.last_read_message_id,0))
        UNION SELECT invitee_id FROM n_group_invites WHERE group_id=:id AND status='pending'
            AND invitee_id IS NOT NULL AND (max_uses IS NULL OR NVL(used_count,0)<max_uses)
            AND (expires_at IS NULL OR expires_at>=TO_TIMESTAMP(
                TO_CHAR(SYSTIMESTAMP,'YYYY-MM-DD HH24:MI:SS.FF9'),'YYYY-MM-DD HH24:MI:SS.FF9')))
        WHERE user_id>:after_id ORDER BY user_id FETCH FIRST 128 ROWS ONLY";
    // 审核员场景：通过 JSON_TABLE 解析实时加载的审核账号列表，匹配活跃用户的用户名或邮箱（统一小写）。
    const MODERATORS: &str = "SELECT u.user_id FROM n_users u
        WHERE u.is_active=1 AND u.status='active' AND u.user_id>:after_id
        AND EXISTS (SELECT 1 FROM JSON_TABLE(:admins,'$[*]' COLUMNS (account VARCHAR2(4000) PATH '$')) cfg
            WHERE cfg.account IN (LOWER(u.username),LOWER(u.email)))
        ORDER BY u.user_id FETCH FIRST 128 ROWS ONLY";
    let mut binds = BindMap::from([(
        "after_id".into(),
        DbValue::I64(after.try_into().map_err(|_| SessionStoreError)?),
    )]);
    let sql = match audience {
        Audience::ChannelMessage(id, _)
        | Audience::RemovedChannel(id)
        | Audience::PublicChannelVisibility(id) => {
            // message_id 为 0 时切换至 EXISTS 扫描任意未读消息，适用于频道删除与公开性变更补偿。
            let message = if let Audience::ChannelMessage(_, message) = audience {
                message
            } else {
                0
            };
            binds.insert(
                "message_id".into(),
                DbValue::I64(message.try_into().map_err(|_| SessionStoreError)?),
            );
            binds.insert(
                "id".into(),
                DbValue::I64(id.try_into().map_err(|_| SessionStoreError)?),
            );
            binds.insert(
                "removed".into(),
                DbValue::I64(i64::from(matches!(audience, Audience::RemovedChannel(_)))),
            );
            binds.insert(
                "was_public".into(),
                DbValue::I64(i64::from(matches!(
                    audience,
                    Audience::PublicChannelVisibility(_)
                ))),
            );
            CHANNEL
        }
        Audience::DirectPeers(id) => {
            binds.insert(
                "id".into(),
                DbValue::I64(id.try_into().map_err(|_| SessionStoreError)?),
            );
            PEERS
        }
        Audience::DissolvedGroup(id) => {
            binds.insert(
                "id".into(),
                DbValue::I64(id.try_into().map_err(|_| SessionStoreError)?),
            );
            GROUP
        }
        Audience::Moderators(ceiling) => {
            // 与权威未读查询保持一致：每次实时读取平台审核员策略文件，避免使用过期内存名单。
            let accounts = crate::unread_summary::current_admins(&ceiling).await?;
            binds.insert("admins".into(), DbValue::String(accounts));
            MODERATORS
        }
    };
    executor
        .query(sql, binds)
        .await?
        .iter()
        .map(|row| {
            // 校验返回的每个 USER_ID 都在 JS 安全正整数范围内。
            row.get("USER_ID")
                .and_then(DbValue::as_i64)
                .and_then(|id| u64::try_from(id).ok())
                .filter(|id| (1..=9_007_199_254_740_991).contains(id))
                .ok_or(SessionStoreError)
        })
        .collect()
}

#[cfg(test)]
mod tests;
