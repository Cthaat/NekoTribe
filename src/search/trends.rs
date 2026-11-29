use super::{
    protocol::{query_text, TYPES},
    sources::Events,
};
use redis::{aio::ConnectionManager, Client, RedisError};
use std::{sync::Arc, time::Duration};
use tokio::sync::OnceCell;
use uuid::Uuid;

const KEY: &str = "neko:v2:search:trending:1";
const WEEK: i64 = 604_800_000;
const DAY: i64 = 86_400_000;
#[derive(Clone)]
pub struct Trends {
    client: Client,
    connection: Arc<OnceCell<ConnectionManager>>,
}
impl Trends {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            connection: Arc::default(),
        }
    }
    async fn connection(&self) -> Result<ConnectionManager, RedisError> {
        self.connection
            .get_or_try_init(|| self.client.get_connection_manager())
            .await
            .cloned()
    }
    async fn now(con: &mut ConnectionManager) -> Result<i64, RedisError> {
        let (s, us): (i64, i64) = redis::cmd("TIME").query_async(con).await?;
        Ok(s * 1000 + us / 1000)
    }
    pub async fn record(&self, term: &str, source: (String, String)) {
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let mut con = self.connection().await?;
            let now = Self::now(&mut con).await?;
            let member = serde_json::json!([Uuid::new_v4().to_string(), term, source.0, source.1])
                .to_string();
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
    pub async fn read(&self, week: bool) -> Result<Events, super::Unavailable> {
        tokio::time::timeout(Duration::from_secs(4), async {
            let mut con = self.connection().await?;
            let now = Self::now(&mut con).await?;
            let rows: Vec<String> = redis::cmd("ZRANGEBYSCORE")
                .arg(KEY)
                .arg(format!("({}", now - if week { WEEK } else { DAY }))
                .arg(now)
                .query_async(&mut con)
                .await?;
            let mut events = Events::new();
            for raw in rows {
                let Ok((uuid, term, kind, id)) =
                    serde_json::from_str::<(String, String, String, String)>(&raw)
                else {
                    continue;
                };
                if !Uuid::parse_str(&uuid).is_ok_and(|u| u.to_string() == uuid)
                    || !query_text(&term).is_ok_and(|q| q.to_ascii_lowercase() == term)
                    || !TYPES.contains(&kind.as_str())
                    || id.is_empty()
                {
                    continue;
                }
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
