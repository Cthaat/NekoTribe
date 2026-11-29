use crate::auth::sessions::SessionRepository;
use crate::notification_events::NotificationPublisher;
use axum::{
    extract::{Request, State},
    middleware::Next,
    response::Response,
};
use std::sync::{Arc, OnceLock};
use tokio::sync::Semaphore;

pub(crate) const KIND: &str = "unread_summary_invalidated";
type Publisher = Arc<dyn NotificationPublisher>;

// Repository writes can commit before a later hydration, item, or HTTP operation fails.
// Scope the publisher to this router/request, including its awaited repository calls.
type Routes = (Option<Publisher>, Arc<dyn SessionRepository>);
struct Delivery {
    publisher: Publisher,
    repository: Arc<dyn SessionRepository>,
}

tokio::task_local! { static DELIVERY: Delivery; }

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
        let _slot = slot;
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), job).await;
    });
}

pub(crate) fn owner_changed(owner: u64) {
    schedule(move |publisher| async move {
        let _ = publisher.publish_summary(owner).await;
    });
}

#[derive(Clone)]
pub enum Audience {
    ChannelMessage(u64, u64),
    DirectPeers(u64),
    RemovedChannel(u64),
    PublicChannelVisibility(u64),
    DissolvedGroup(u64),
    Moderators(Arc<crate::ai::conversation_store::ModerationPolicy>),
}

pub(crate) fn profile_changed(user: u64) {
    owner_changed(user);
    audience_changed(Audience::DirectPeers(user));
}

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

pub(crate) fn moderators_changed(
    settings: Option<&crate::ai::conversation_http::ModerationSettings>,
) {
    if let Some(settings) = settings {
        audience_changed(Audience::Moderators(Arc::new(settings.policy())));
    }
}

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
                if owner <= after {
                    return;
                }
                after = owner;
                let _ = publisher.publish_summary(owner).await;
            }
        }
    });
}

pub(crate) async fn recipients<E: crate::auth::session_repository::SessionExecutor>(
    executor: &E,
    audience: Audience,
    after: u64,
) -> Result<Vec<u64>, crate::auth::sessions::SessionStoreError> {
    use crate::auth::sessions::SessionStoreError;
    use crate::db::{oracle::BindMap, value::DbValue};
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
    const PEERS: &str = "WITH peers AS (
        SELECT conversation_id,CASE WHEN user_low_id=:id THEN user_high_id ELSE user_low_id END AS user_id
        FROM n_direct_conversations WHERE :id IN (user_low_id,user_high_id) AND is_deleted=0)
        SELECT p.user_id FROM peers p
        LEFT JOIN n_direct_conversation_reads r ON r.conversation_id=p.conversation_id AND r.user_id=p.user_id
        WHERE p.user_id>:after_id AND EXISTS (SELECT 1 FROM n_direct_messages m
            WHERE m.conversation_id=p.conversation_id AND m.sender_id=:id
            AND m.is_deleted=0 AND m.message_id>NVL(r.last_read_message_id,0))
        ORDER BY p.user_id FETCH FIRST 128 ROWS ONLY";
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
