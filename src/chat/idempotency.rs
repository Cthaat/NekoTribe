//! Shared channel send receipts. Only a reservation owner can publish or clear it.
//! The key, state encoding and 15-minute TTL are shared with the Go sender.
use crate::httpx::errors::ApiError;
use axum::http::{HeaderMap, StatusCode};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};

const TTL: Duration = Duration::from_secs(900);
const RESERVE: &str = "local value = redis.call('GET', KEYS[1])
if value then return value end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return ARGV[1]";
const FINISH: &str = "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then redis.call('DEL', KEYS[1])
else redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) end
return 1";

pub(super) fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "聊天暂不可用")
}

pub(super) struct Request {
    key: String,
    digest: String,
}

impl Request {
    pub(super) fn parse(
        headers: &HeaderMap,
        user: u64,
        channel: u64,
        body: &[u8],
    ) -> Result<Option<Self>, ApiError> {
        let all = headers.get_all("idempotency-key");
        let mut values = all.iter();
        let Some(value) = values.next() else {
            return Ok(None);
        };
        let raw = value.as_bytes();
        if values.next().is_some()
            || !(1..=128).contains(&raw.len())
            || !raw
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(b))
        {
            return Err(ApiError::bad_request("Idempotency-Key 参数错误"));
        }
        let key_hash = hex::encode(Sha256::digest(raw));
        Ok(Some(Self {
            key: format!("neko:chat:send:v1:{user}:{channel}:{key_hash}"),
            digest: hex::encode(Sha256::digest(body)),
        }))
    }
}

#[derive(Clone)]
pub(crate) struct Shared(pub(crate) redis::Client);

// Each standalone (non-Redis) router has its own bounded store.
#[derive(Clone, Default)]
pub(crate) struct Local(Arc<Mutex<HashMap<String, (Instant, String)>>>);

pub(super) enum Store {
    Redis(redis::aio::MultiplexedConnection),
    Memory(Local),
}

impl Store {
    pub(super) async fn open(shared: Option<Shared>, local: Local) -> Result<Self, ApiError> {
        let Some(Shared(client)) = shared else {
            return Ok(Self::Memory(local));
        };
        // Never downgrade to process-local reservations on a Redis failure.
        let connection = timeout(
            Duration::from_secs(2),
            client.get_multiplexed_async_connection(),
        )
        .await
        .map_err(|_| unavailable())?
        .map_err(|_| unavailable())?;
        Ok(Self::Redis(connection))
    }

    async fn reserve(&mut self, key: &str, claim: &str) -> Result<String, ApiError> {
        match self {
            Self::Redis(connection) => redis::cmd("EVAL")
                .arg(RESERVE)
                .arg(1)
                .arg(key)
                .arg(claim)
                .arg(TTL.as_secs())
                .query_async::<String>(connection)
                .await
                .map_err(|_| unavailable()),
            Self::Memory(local) => {
                let mut entries = local.0.lock().map_err(|_| unavailable())?;
                let now = Instant::now();
                if let Some((expires, value)) = entries.get(key) {
                    if *expires > now {
                        return Ok(value.clone());
                    }
                }
                entries.retain(|_, (expires, _)| *expires > now);
                if entries.len() >= 2048 {
                    return Err(unavailable());
                }
                entries.insert(key.into(), (now + TTL, claim.into()));
                Ok(claim.into())
            }
        }
    }

    async fn finish(&mut self, key: &str, claim: &str, receipt: &str) -> Result<(), ApiError> {
        match self {
            Self::Redis(connection) => {
                let updated = redis::cmd("EVAL")
                    .arg(FINISH)
                    .arg(1)
                    .arg(key)
                    .arg(claim)
                    .arg(receipt)
                    .arg(TTL.as_secs())
                    .query_async::<i64>(connection)
                    .await
                    .map_err(|_| unavailable())?;
                if updated != 1 {
                    return Err(unavailable());
                }
            }
            Self::Memory(local) => {
                let mut entries = local.0.lock().map_err(|_| unavailable())?;
                let now = Instant::now();
                if !entries
                    .get(key)
                    .is_some_and(|(expires, value)| *expires > now && value == claim)
                {
                    return Err(unavailable());
                }
                if receipt.is_empty() {
                    entries.remove(key);
                } else {
                    entries.insert(key.into(), (now + TTL, receipt.into()));
                }
            }
        }
        Ok(())
    }

    async fn wait(&mut self, request: &Request, claim: &str) -> Result<Option<Value>, ApiError> {
        let mut delay = Duration::from_millis(20);
        loop {
            let current = self.reserve(&request.key, claim).await?;
            if current == claim {
                return Ok(None);
            }
            let (digest, state) = current.split_once(':').ok_or_else(unavailable)?;
            if digest != request.digest {
                return Err(ApiError::conflict("该幂等键已用于其他消息"));
            }
            if let Some(raw) = state.strip_prefix("done:") {
                let message: Value = serde_json::from_str(raw).map_err(|_| unavailable())?;
                if !message.is_object() {
                    return Err(unavailable());
                }
                return Ok(Some(message));
            }
            if !state.starts_with("pending:") {
                return Err(unavailable());
            }
            sleep(delay).await;
            delay = (delay * 2).min(Duration::from_millis(200));
        }
    }
}

pub(super) enum Receipt {
    Created(Value),
    Replay(Value),
}

pub(super) async fn once(
    mut store: Store,
    request: Request,
    write: impl Future<Output = Result<Value, ApiError>>,
) -> Result<Receipt, ApiError> {
    let claim = format!("{}:pending:{}", request.digest, uuid::Uuid::new_v4());
    if let Some(message) = timeout(Duration::from_secs(5), store.wait(&request, &claim))
        .await
        .map_err(|_| unavailable())??
    {
        return Ok(Receipt::Replay(message));
    }

    // The repository cannot distinguish a lost Oracle commit acknowledgement
    // from another database error. Never release an uncertain claim for a retry.
    let result = timeout(Duration::from_secs(30), write)
        .await
        .map_err(|_| unavailable())?;
    let receipt = match &result {
        Ok(message) => format!("{}:done:{message}", request.digest),
        Err(error) if error.status().is_server_error() => return Err(unavailable()),
        Err(_) => String::new(),
    };
    if !matches!(
        timeout(
            Duration::from_secs(2),
            store.finish(&request.key, &claim, &receipt)
        )
        .await,
        Ok(Ok(()))
    ) {
        // A confirmed write still needs its original response and broadcast.
        tracing::warn!("chat message receipt update unavailable");
    }
    result.map(Receipt::Created)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    fn request(user: u64, channel: u64, body: &[u8]) -> Request {
        let mut headers = HeaderMap::new();
        headers.insert(
            "idempotency-key",
            HeaderValue::from_static("mobile:request_1.v1"),
        );
        Request::parse(&headers, user, channel, body)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn keys_are_optional_single_and_bounded() {
        let mut headers = HeaderMap::new();
        assert!(Request::parse(&headers, 1, 2, b"").unwrap().is_none());
        for raw in ["", "a b", "a,b", "/x", "中文", &"x".repeat(129)] {
            headers.insert(
                "idempotency-key",
                HeaderValue::from_bytes(raw.as_bytes()).unwrap(),
            );
            assert_eq!(
                Request::parse(&headers, 1, 2, b"")
                    .err()
                    .unwrap()
                    .body()
                    .code,
                40001
            );
        }
        headers.insert(
            "idempotency-key",
            HeaderValue::from_str(&"x".repeat(128)).unwrap(),
        );
        assert!(Request::parse(&headers, 1, 2, b"").unwrap().is_some());
        headers.append("idempotency-key", HeaderValue::from_static("second"));
        assert!(Request::parse(&headers, 1, 2, b"").is_err());
    }

    #[tokio::test]
    async fn simultaneous_retries_write_only_once() {
        let local = Local::default();
        let count = AtomicUsize::new(0);
        let send = || {
            once(Store::Memory(local.clone()), request(1, 2, b"a"), async {
                count.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
                Ok(json!({"message_id": 15}))
            })
        };
        let (a, b) = tokio::join!(send(), send());
        let (created, replay) = match (a.unwrap(), b.unwrap()) {
            (Receipt::Created(a), Receipt::Replay(b))
            | (Receipt::Replay(b), Receipt::Created(a)) => (a, b),
            _ => panic!("expected one owner and one replay"),
        };
        assert_eq!(created, replay);
        assert_eq!(count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn detached_writer_recovers_a_lost_response() {
        let local = Local::default();
        let store = Store::Memory(local.clone());
        let started = Arc::new(Notify::new());
        let writing = started.clone();
        let handle = tokio::spawn(once(store, request(1, 2, b"body"), async move {
            writing.notify_one();
            tokio::task::yield_now().await;
            Ok(json!({"message_id": 7}))
        }));
        started.notified().await;
        drop(handle);
        let receipt = once(Store::Memory(local), request(1, 2, b"body"), async {
            panic!("lost response must not cause another insert")
        })
        .await
        .unwrap();
        assert!(matches!(receipt, Receipt::Replay(v) if v["message_id"] == 7));
    }

    #[tokio::test]
    async fn raw_digest_conflicts_but_users_and_channels_are_independent() {
        let local = Local::default();
        for (user, channel) in [(1, 2), (2, 2), (1, 3)] {
            let first = once(
                Store::Memory(local.clone()),
                request(user, channel, b"{}"),
                async { Ok(json!({})) },
            )
            .await;
            assert!(matches!(first, Ok(Receipt::Created(_))));
        }
        let conflict = once(Store::Memory(local), request(1, 2, b"{ }"), async {
            panic!("different body")
        })
        .await
        .err()
        .unwrap();
        assert_eq!(conflict.status(), StatusCode::CONFLICT);
        assert_eq!(conflict.body().code, 40901);
    }

    #[tokio::test]
    async fn expired_owner_cannot_overwrite_a_new_receipt() {
        let local = Local::default();
        let mut store = Store::Memory(local.clone());
        let key = request(1, 2, b"a").key;
        store.reserve(&key, "old").await.unwrap();
        local.0.lock().unwrap().get_mut(&key).unwrap().0 = Instant::now();
        assert_eq!(store.reserve(&key, "new").await.unwrap(), "new");
        assert!(store.finish(&key, "old", "stale").await.is_err());
        assert!(store.finish(&key, "old", "").await.is_err());
        store.finish(&key, "new", "fresh").await.unwrap();
        assert_eq!(store.reserve(&key, "other").await.unwrap(), "fresh");
    }

    #[tokio::test]
    async fn domain_failure_releases_but_uncertain_write_stays_reserved() {
        let local = Local::default();
        let req = || request(1, 2, b"a");
        let rejected = once(Store::Memory(local.clone()), req(), async {
            Err(ApiError::forbidden("denied"))
        })
        .await;
        assert_eq!(rejected.err().unwrap().status(), StatusCode::FORBIDDEN);
        assert!(local.0.lock().unwrap().is_empty());
        let uncertain = once(Store::Memory(local.clone()), req(), async {
            Err(ApiError::server_error("unknown"))
        })
        .await;
        assert_eq!(uncertain.err().unwrap().body().code, 50301);
        assert!(local.0.lock().unwrap()[&req().key].1.contains(":pending:"));
    }
}
