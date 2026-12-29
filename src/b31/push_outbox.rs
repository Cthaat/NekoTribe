//! Best-effort push fan-out after the inbox transaction has committed.
//! Only identifiers cross the task boundary. No notification or device payloads.
use super::{
    alerts,
    push_prefs::{valid_device_token, validate_push_endpoint, validate_push_keys, PushKeysInput},
};
use crate::{
    auth::session_repository::{row_number, row_text},
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
};
use chrono::{DateTime, Utc};
use std::time::Duration;
use tokio::sync::Semaphore;

static CAPACITY: Semaphore = Semaphore::const_new(512);
static WORKERS: Semaphore = Semaphore::const_new(2);

const CANDIDATES: &str = "SELECT subscription_id,platform,endpoint,p256dh,auth_secret,device_token
    FROM n_push_subscriptions WHERE user_id=:user_id ORDER BY subscription_id FETCH FIRST 10 ROWS ONLY";

// delivery_id uses the schema's RAWTOHEX(SYS_GUID()) default. Ignore only
// duplicate notification/user/subscription triples, never unrelated SQL errors.
const INSERT: &str = "INSERT /*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_delivery_outbox, uq_push_delivery_target) */
    INTO n_push_delivery_outbox
    (notification_id,user_id,subscription_id,status,attempt_count,next_attempt_at,lease_until,
     expires_at,last_error_code,created_at,updated_at)
    SELECT n.notification_id,n.user_id,s.subscription_id,'pending',0,SYS_EXTRACT_UTC(SYSTIMESTAMP),NULL,
      SYS_EXTRACT_UTC(SYSTIMESTAMP)+INTERVAL '1' DAY,NULL,
      SYS_EXTRACT_UTC(SYSTIMESTAMP),SYS_EXTRACT_UTC(SYSTIMESTAMP)
    FROM n_notifications n
    JOIN n_users u ON u.user_id=n.user_id AND u.is_active=1 AND u.status='active'
    JOIN n_push_subscriptions s ON s.user_id=n.user_id AND s.subscription_id=:subscription_id
    LEFT JOIN n_user_settings us ON us.user_id=n.user_id
    LEFT JOIN n_notification_preferences np ON np.user_id=n.user_id AND np.notification_type=n.type
    WHERE n.notification_id=:notification_id AND n.user_id=:user_id AND n.type=:notification_type
      AND n.deleted_at IS NULL AND n.is_read=0 AND s.platform IN ('web_push','fcm','apns')
      AND NVL(us.push_notification_enabled,1)=1 AND NVL(np.is_enabled,1)=1";

struct Job {
    user: i64,
    notification: i64,
    kind: String,
}

fn enabled(flag: Option<&str>, b31: bool, kind: &str) -> bool {
    flag == Some("1") && b31 && alerts::channel(kind).is_some()
}

pub(crate) fn schedule(pool: &OraclePool, user: u64, notification: u64, kind: &str) {
    if !enabled(
        std::env::var("NEKO_PUSH_ENQUEUE").ok().as_deref(),
        super::enabled(),
        kind,
    ) {
        return;
    }
    let (Ok(user), Ok(notification)) = (i64::try_from(user), i64::try_from(notification)) else {
        return;
    };
    let Ok(slot) = CAPACITY.try_acquire() else {
        tracing::warn!("push outbox queue full");
        return;
    };
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        tracing::warn!("push outbox scheduling unavailable");
        return;
    };
    let job = Job {
        user,
        notification,
        kind: kind.to_owned(),
    };
    let pool = pool.clone();
    runtime.spawn(async move {
        let work = async move {
            let worker = WORKERS
                .acquire()
                .await
                .map_err(|_| DbError::SemaphoreClosed)?;
            pool.run_blocking(move |conn| {
                // Even if the async waiter times out, a running blocking operation
                // retains its concurrency permit until Oracle actually returns.
                let _permits = (slot, worker);
                job.enqueue(&OracleTx::new(conn), Utc::now())
            })
            .await
        };
        if !matches!(
            tokio::time::timeout(Duration::from_secs(5), work).await,
            Ok(Ok(()))
        ) {
            tracing::warn!("push outbox enqueue unavailable");
        }
    });
}

fn valid_subscription(row: &DbRow) -> bool {
    match row.get("PLATFORM").and_then(DbValue::as_str) {
        Some("web_push") => {
            validate_push_endpoint(&row_text(row, "ENDPOINT")).is_ok()
                && validate_push_keys(&PushKeysInput {
                    p256dh: row_text(row, "P256DH"),
                    auth: row_text(row, "AUTH_SECRET"),
                })
                .is_ok()
        }
        Some(platform) => valid_device_token(platform, &row_text(row, "DEVICE_TOKEN")),
        None => false,
    }
}

impl Job {
    fn enqueue(&self, tx: &impl Transaction, now: DateTime<Utc>) -> Result<(), DbError> {
        let result = self.insert(tx, now).and_then(|()| tx.commit());
        if result.is_err() {
            let _ = tx.rollback();
        }
        result
    }

    fn insert(&self, tx: &impl Transaction, now: DateTime<Utc>) -> Result<(), DbError> {
        let binds = BindMap::from([
            ("user_id".into(), DbValue::I64(self.user)),
            (
                "notification_type".into(),
                DbValue::String(self.kind.clone()),
            ),
        ]);
        // Never use the legacy fallback when preference data is unavailable.
        let preferences = tx.query(alerts::DELIVERY, binds.clone())?;
        let [row] = preferences.as_slice() else {
            return Ok(());
        };
        if alerts::channel(&self.kind).is_none()
            || row_number(row, "TYPE_ENABLED") != 1
            || !alerts::allows(row, self.user, &self.kind, true, now)
        {
            return Ok(());
        }
        let candidates = tx.query(
            CANDIDATES,
            BindMap::from([("user_id".into(), DbValue::I64(self.user))]),
        )?;
        for candidate in candidates.iter().filter(|row| valid_subscription(row)) {
            let id = row_text(candidate, "SUBSCRIPTION_ID");
            if id.is_empty() {
                continue;
            }
            let mut target = binds.clone();
            target.insert("notification_id".into(), DbValue::I64(self.notification));
            target.insert("subscription_id".into(), DbValue::String(id));
            if tx.execute(INSERT, target)? > 1 {
                return Err(DbError::SchemaNotReady);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{
        session_repository::{NotificationInput, OracleSessions, SessionExecutor},
        sessions::{SessionStoreError, StoreFuture},
    };
    use std::{cell::RefCell, sync::Mutex};

    #[test]
    fn push_is_opt_in_and_community_only() {
        for flag in [None, Some(""), Some("0"), Some("true"), Some(" 1")] {
            assert!(!enabled(flag, true, "mention"));
        }
        assert!(!enabled(Some("1"), false, "mention"));
        assert!(!enabled(Some("1"), true, "security"));
        for kind in [
            "mention",
            "reply",
            "like",
            "direct_message",
            "group_invite",
            "retweet",
        ] {
            assert!(enabled(Some("1"), true, kind));
        }
    }

    fn preferences() -> DbRow {
        DbRow::from([
            ("TYPE_ENABLED".into(), DbValue::I64(1)),
            ("PUSH_NOTIFICATION_ENABLED".into(), DbValue::I64(1)),
            ("PREF_OWNER".into(), DbValue::I64(42)),
            ("PREF_PUSH".into(), DbValue::I64(1)),
            ("LIKES".into(), DbValue::I64(1)),
            ("QUIET_HOURS_ENABLED".into(), DbValue::I64(0)),
        ])
    }

    #[test]
    fn stored_web_targets_must_still_have_a_public_endpoint_and_valid_keys() {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        let mut row = DbRow::from([
            ("PLATFORM".into(), DbValue::String("web_push".into())),
            (
                "ENDPOINT".into(),
                DbValue::String("https://push.example.org/device".into()),
            ),
            (
                "P256DH".into(),
                DbValue::String(URL_SAFE_NO_PAD.encode([4u8; 65])),
            ),
            (
                "AUTH_SECRET".into(),
                DbValue::String(URL_SAFE_NO_PAD.encode([1u8; 16])),
            ),
        ]);
        assert!(valid_subscription(&row));
        row.insert(
            "ENDPOINT".into(),
            DbValue::String("https://127.0.0.1/private".into()),
        );
        assert!(!valid_subscription(&row));
        row.insert(
            "ENDPOINT".into(),
            DbValue::String("https://push.example.org/device".into()),
        );
        row.remove("AUTH_SECRET");
        assert!(!valid_subscription(&row));
    }

    struct Inbox {
        inserted: Option<u64>,
        calls: Mutex<Vec<&'static str>>,
    }

    impl SessionExecutor for Inbox {
        fn preflight(&self, _: &'static str) -> StoreFuture<'_, ()> {
            unreachable!()
        }
        fn query(&self, sql: &'static str, _: BindMap) -> StoreFuture<'_, Vec<DbRow>> {
            Box::pin(async move {
                if sql == alerts::DELIVERY {
                    return Ok(vec![preferences()]);
                }
                assert!(sql.contains("seq_notification_id.NEXTVAL"));
                Ok(vec![DbRow::from([("ID".into(), DbValue::I64(73))])])
            })
        }
        fn execute(&self, sql: &'static str, _: BindMap) -> StoreFuture<'_, u64> {
            Box::pin(async move {
                assert!(sql.starts_with("INSERT INTO n_notifications"));
                self.calls.lock().unwrap().push("insert");
                let rows = self.inserted.ok_or(SessionStoreError)?;
                self.calls.lock().unwrap().push("commit");
                Ok(rows)
            })
        }
        fn queue_committed_push(&self, user: u64, notification: u64, kind: &str) {
            assert_eq!((user, notification, kind), (42, 73, "like"));
            self.calls.lock().unwrap().push("schedule");
        }
    }

    #[tokio::test]
    async fn only_single_committed_notification_schedules_delivery() {
        for inserted in [None, Some(0), Some(1)] {
            let repo = OracleSessions {
                executor: Inbox {
                    inserted,
                    calls: Mutex::default(),
                },
            };
            let result = repo
                .store_notification(NotificationInput {
                    user_id: 42,
                    actor_id: Some(5),
                    kind: "like",
                    title: "",
                    message: "",
                    resource_type: None,
                    resource_id: None,
                    priority: "normal",
                    metadata_json: None,
                })
                .await;
            let events = repo.executor.calls.into_inner().unwrap();
            if inserted == Some(1) {
                assert_eq!(result.unwrap().unwrap().id, 73);
                assert_eq!(events, ["insert", "commit", "schedule"]);
            } else {
                assert!(result.is_err());
                assert!(!events.contains(&"schedule"));
            }
        }
    }

    struct Outbox {
        prefs: DbRow,
        failure: bool,
        calls: RefCell<Vec<&'static str>>,
    }

    impl Transaction for Outbox {
        fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
            assert_eq!(binds["user_id"].as_i64(), Some(42));
            if sql == alerts::DELIVERY {
                self.calls.borrow_mut().push("preferences");
                return Ok(vec![self.prefs.clone()]);
            }
            assert_eq!(sql, CANDIDATES);
            self.calls.borrow_mut().push("candidates");
            let candidate = |id: &str, platform: &str, token: &str| {
                DbRow::from([
                    ("SUBSCRIPTION_ID".into(), DbValue::String(id.into())),
                    ("PLATFORM".into(), DbValue::String(platform.into())),
                    ("DEVICE_TOKEN".into(), DbValue::String(token.into())),
                ])
            };
            Ok(vec![
                candidate("duplicate", "fcm", "valid_token"),
                candidate("invalid", "apns", "bad"),
                candidate("new", "apns", &"ab".repeat(32)),
            ])
        }
        fn execute(&self, sql: &str, binds: BindMap) -> Result<u64, DbError> {
            assert_eq!(sql, INSERT);
            assert_eq!(binds.len(), 4);
            assert_eq!(binds["user_id"].as_i64(), Some(42));
            assert_eq!(binds["notification_id"].as_i64(), Some(73));
            assert_eq!(binds["notification_type"].as_str(), Some("like"));
            match binds["subscription_id"].as_str() {
                Some("duplicate") => {
                    self.calls.borrow_mut().push("duplicate");
                    Ok(0)
                }
                Some("new") => {
                    self.calls.borrow_mut().push("new");
                    if self.failure {
                        Err(DbError::SchemaNotReady)
                    } else {
                        Ok(1)
                    }
                }
                _ => panic!("invalid device must not receive a delivery"),
            }
        }
        fn commit(&self) -> Result<(), DbError> {
            self.calls.borrow_mut().push("commit");
            Ok(())
        }
        fn rollback(&self) -> Result<(), DbError> {
            self.calls.borrow_mut().push("rollback");
            Ok(())
        }
    }

    fn attempt(prefs: DbRow, failure: bool) -> Vec<&'static str> {
        let tx = Outbox {
            prefs,
            failure,
            calls: RefCell::default(),
        };
        let job = Job {
            user: 42,
            notification: 73,
            kind: "like".into(),
        };
        let now = "2026-07-01T15:30:00Z".parse().unwrap();
        assert_eq!(job.enqueue(&tx, now).is_err(), failure);
        tx.calls.into_inner()
    }

    #[test]
    fn duplicates_are_skipped_and_only_the_outbox_transaction_can_fail() {
        for failure in [false, true] {
            let end = if failure { "rollback" } else { "commit" };
            assert_eq!(
                attempt(preferences(), failure),
                ["preferences", "candidates", "duplicate", "new", end]
            );
        }
        for clause in [
            "IGNORE_ROW_ON_DUPKEY_INDEX(n_push_delivery_outbox, uq_push_delivery_target)",
            "u.is_active=1 AND u.status='active'",
            "n.deleted_at IS NULL AND n.is_read=0",
            "NVL(us.push_notification_enabled,1)=1",
            "NVL(np.is_enabled,1)=1",
            "'pending',0,SYS_EXTRACT_UTC(SYSTIMESTAMP),NULL",
            "SYS_EXTRACT_UTC(SYSTIMESTAMP)+INTERVAL '1' DAY,NULL",
        ] {
            assert!(INSERT.contains(clause), "{clause}");
        }
        assert!(!INSERT.contains("delivery_id"));
    }

    #[test]
    fn muted_ineligible_and_invalid_local_windows_fail_closed() {
        for key in [
            "PREF_OWNER",
            "PREF_PUSH",
            "TYPE_ENABLED",
            "PUSH_NOTIFICATION_ENABLED",
            "LIKES",
        ] {
            let mut row = preferences();
            row.insert(key.into(), DbValue::I64(0));
            assert_eq!(attempt(row, false), ["preferences", "commit"]);
        }
        let mut row = preferences();
        row.extend([
            ("QUIET_HOURS_ENABLED".into(), DbValue::I64(1)),
            ("QUIET_START".into(), DbValue::String("23:00".into())),
            ("QUIET_END".into(), DbValue::String("07:00".into())),
        ]);
        for zone in ["Asia/Shanghai", "Invalid/Zone"] {
            row.insert("TIMEZONE".into(), DbValue::String(zone.into()));
            assert_eq!(attempt(row.clone(), false), ["preferences", "commit"]);
        }
        row.insert("TIMEZONE".into(), DbValue::String("UTC".into()));
        assert!(attempt(row, false).contains(&"new"));
    }
}
