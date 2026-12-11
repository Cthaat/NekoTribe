use super::*;
use crate::{
    auth::{
        session_repository::{OracleSessions, SessionExecutor},
        sessions::{SessionStoreError, StoreFuture},
    },
    db::oracle::BindMap,
    notification_events::{encode_notification_event, EventError, PublishFuture},
    notification_websocket::event_matches_channel,
};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn summary_frame_is_owner_only_and_has_no_business_payload() {
    let (channel, frame) = encode_notification_event(42, KIND, &Map::new(), "source", 123).unwrap();
    assert_eq!(channel, "ws:user:42");
    assert_eq!(
        serde_json::from_str::<Value>(&frame).unwrap(),
        json!({"type":KIND,"data":{"server_id":"source"},"timestamp":123})
    );
    assert!(event_matches_channel(&channel, &channel, frame.as_bytes()));
    for wrong in ["ws:user:7", "ws:presence", "ws:chat:channel:9"] {
        assert!(!event_matches_channel(wrong, &channel, frame.as_bytes()));
    }
    let mut extra = Map::new();
    extra.insert("moderation_pending".into(), 2.into());
    assert!(encode_notification_event(42, KIND, &extra, "source", 123).is_err());
    let extra_data = json!({"type":KIND,"data":{"server_id":"source","total":2},"timestamp":123});
    assert!(!event_matches_channel(
        &channel,
        &channel,
        extra_data.to_string().as_bytes()
    ));
}

struct Writes {
    fail_at: usize,
    commits: AtomicUsize,
}
impl SessionExecutor for Writes {
    fn execute(&self, sql: &'static str, _: BindMap) -> StoreFuture<'_, u64> {
        assert!(sql.starts_with("UPDATE n_notifications SET is_read="));
        let successful = self.commits.load(Ordering::SeqCst);
        let result = if successful == self.fail_at {
            Err(SessionStoreError)
        } else {
            self.commits.fetch_add(1, Ordering::SeqCst);
            Ok(1)
        };
        Box::pin(async move { result })
    }
    fn preflight(&self, _: &'static str) -> StoreFuture<'_, ()> {
        panic!("notification write should not run schema setup")
    }
}

struct Sink(tokio::sync::mpsc::UnboundedSender<u64>);
impl NotificationPublisher for Sink {
    fn publish<'a>(
        &'a self,
        user: u64,
        kind: &'a str,
        data: &'a Map<String, Value>,
    ) -> PublishFuture<'a> {
        assert_eq!(kind, KIND);
        assert!(data.is_empty());
        Box::pin(async move { self.0.send(user).map_err(|_| EventError) })
    }
}

#[tokio::test]
async fn independently_committed_notification_survives_later_batch_failure() {
    for fail_at in [0, 1] {
        let repository = Arc::new(OracleSessions {
            executor: Writes {
                fail_at,
                commits: AtomicUsize::new(0),
            },
        });
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        background(Arc::new(Sink(tx)), repository.clone(), async {
            assert!(repository
                .batch_set_notification_read(42, &[10, 11], true)
                .await
                .is_err());
        })
        .await;
        // Draining to channel closure also waits for any queued best-effort publication.
        let mut hints = Vec::new();
        while let Some(user) = rx.recv().await {
            hints.push(user);
        }
        assert_eq!(hints, vec![42; fail_at]);
    }
}
