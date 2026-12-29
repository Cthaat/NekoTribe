use super::{
    contract, history, persistence, protocol::uuid, publish_via, Action, Mode, Outcome, Record,
    Stage, StoreError, Transition,
};
use crate::{
    auth::{readiness, sessions::SessionStoreError},
    db::pool::OraclePool,
    notification_events::NotificationPublisher,
};
use serde_json::Value;
use std::{sync::Arc, time::Duration};

// Exact Lua blob from Go #210 @ 8d4d0676fb30fa48450ab3c0e0cbcc1be43e2f07.
const LUA: &str = include_str!("durable.lua");
const PROOF: &str = "
local t=redis.call('TIME')
local now=tostring(tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))
return {redis.call('GET',KEYS[1]) or '',redis.call('HGET',KEYS[2],ARGV[1]) or '',now}";
const SCAN: &str = "
local t=redis.call('TIME')
local now=tostring(tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))
local page=redis.call('ZSCAN',KEYS[1],ARGV[1],'COUNT',32)
local due={}
for i=1,#page[2],2 do
 if tonumber(page[2][i+1])<=tonumber(now) then table.insert(due,page[2][i]) end
end
return {page[1],due}";
const CLAIM: &str = "
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not score and not raw then return {'',''} end
if not score and raw=='done' then return {'',''} end
return {raw or '',score or ''}";
const ACK: &str = "
local current=redis.call('HGET',KEYS[1],ARGV[1])
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
if current=='done' and not score then return 2 end
if current~=ARGV[2] or not score then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],'done')
redis.call('ZREM',KEYS[2],ARGV[1])
return 1";

pub(crate) fn requested() -> bool {
    std::env::var("NEKOTRIBE_B22_CALL_RECORD").as_deref() != Ok("0")
}

fn explicitly_requested() -> bool {
    std::env::var("NEKOTRIBE_B22_CALL_RECORD").as_deref() == Ok("1")
}

pub(crate) fn enabled() -> bool {
    requested()
        && std::env::var("NEKOTRIBE_B22_CALL_LIFECYCLE_BASIS").as_deref()
            == Ok("verified-r2-isolated-no-reuse")
}

pub(crate) async fn preflight(pool: &OraclePool) -> Result<(), SessionStoreError> {
    if !requested() {
        return Ok(());
    }
    if !enabled() {
        return if explicitly_requested() {
            Err(SessionStoreError)
        } else {
            Ok(())
        };
    }
    let catalog = history::load_catalog().ok_or(SessionStoreError)?;
    tokio::time::timeout(
        Duration::from_secs(15),
        pool.run_blocking(move |db| readiness::check_b22_catalog(db, &catalog)),
    )
    .await
    .map_err(|_| SessionStoreError)?
    .map_err(|_| SessionStoreError)
}

fn key(name: &str) -> String {
    format!("{}{name}", contract().redis_key_prefix)
}

fn call_key(id: &str) -> String {
    key(&format!("call:{id}"))
}

const DEADLINES: &str = "history:v1:deadlines";
const TERMINAL: &str = "history:v1:terminal";
const PENDING: &str = "history:v1:pending";

async fn redis<T: redis::FromRedisValue>(
    client: &redis::Client,
    command: &redis::Cmd,
) -> Result<T, StoreError> {
    tokio::time::timeout(Duration::from_millis(1500), async {
        let mut connection = client.get_multiplexed_async_connection().await?;
        command.query_async::<T>(&mut connection).await
    })
    .await
    .map_err(|_| StoreError)?
    .map_err(|_| StoreError)
}

fn clock(raw: &str) -> Result<u64, StoreError> {
    raw.parse::<u64>()
        .ok()
        .filter(|t| *t != 0 && *t < 100_000_000_000_000)
        .ok_or(StoreError)
}

fn observed_record(raw: &str) -> Result<Record, StoreError> {
    let value: Value = serde_json::from_str(raw).map_err(|_| StoreError)?;
    if value.get("history_v1").and_then(Value::as_bool) != Some(true)
        || value.get("invited_at").and_then(Value::as_u64).is_none()
    {
        return Err(StoreError);
    }
    Record::decode(raw)
}

async fn proof(
    client: &redis::Client,
    id: &str,
) -> Result<(Option<Record>, String, u64), StoreError> {
    let (state, fact, now): (String, String, String) = redis(
        client,
        redis::cmd("EVAL")
            .arg(PROOF)
            .arg(2)
            .arg(call_key(id))
            .arg(key(TERMINAL))
            .arg(id),
    )
    .await?;
    let record = (!state.is_empty())
        .then(|| observed_record(&state))
        .transpose()?;
    if record.as_ref().is_some_and(|r| r.metadata.call_id != id) {
        return Err(StoreError);
    }
    Ok((record, fact, clock(&now)?))
}

fn bound(record: &Record, step: &Transition) -> bool {
    record.metadata.call_id == step.call_id
        && record.metadata.conversation_id == step.conversation
        && record.metadata.peer(step.actor) == Some(step.peer)
}

async fn recover_invite(
    client: &redis::Client,
    request: &Transition,
) -> Result<Outcome, StoreError> {
    let (state, fact, now) = proof(client, &request.call_id).await?;
    if let Some(record) = state {
        if request.action == Action::Invite
            && fact.is_empty()
            && record.stage == Stage::Ringing
            && record.deadline > now
            && bound(&record, request)
            && record.metadata.caller_id == request.actor
            && Some(record.metadata.mode) == request.mode
            && record.connection(request.actor)
                == Some((request.connection.as_str(), request.client.as_str()))
        {
            return Ok(Outcome::Ok(record));
        }
    }
    // A terminal alone cannot attribute the result of this particular request.
    if persistence::Terminal::decode(fact.as_bytes())
        .is_ok_and(|event| event.call_id() == request.call_id)
    {
        tracing::warn!("call transition response unavailable; durable terminal observed");
    } else {
        tracing::warn!("call transition response unavailable; proof unresolved");
    }
    Err(StoreError)
}

pub(super) async fn transition(
    client: &redis::Client,
    request: Transition,
) -> Result<Outcome, StoreError> {
    let action = request.action.redis();
    apply(client, request, action).await
}

async fn apply(
    client: &redis::Client,
    request: Transition,
    action: &str,
) -> Result<Outcome, StoreError> {
    let mut command = redis::cmd("EVAL");
    command
        .arg(LUA)
        .arg(6)
        .arg(call_key(&request.call_id))
        .arg(key(&format!("user:{}", request.actor)))
        .arg(key(&format!("user:{}", request.peer)))
        .arg(key(DEADLINES))
        .arg(key(TERMINAL))
        .arg(key(PENDING))
        .arg(action)
        .arg(&request.call_id)
        .arg(request.conversation)
        .arg(request.actor)
        .arg(request.peer)
        .arg(&request.client)
        .arg(&request.connection)
        .arg(request.mode.map(Mode::wire).unwrap_or_default())
        .arg(contract().ring_ms)
        .arg(contract().active_ms);
    let reply: (String, String, String) = match redis(client, &command).await {
        Ok(reply) => reply,
        Err(_) => return recover_invite(client, &request).await,
    };
    let (status, raw, now) = reply;
    clock(&now)?;
    match status.as_str() {
        "ok" | "timeout" => {
            let record = observed_record(&raw)?;
            if !bound(&record, &request) {
                return Err(StoreError);
            }
            Ok(match (status.as_str(), record.stage) {
                ("timeout", Stage::Ringing) => Outcome::Timeout(record),
                ("timeout", _) => Outcome::Expired(record),
                _ => Outcome::Ok(record),
            })
        }
        "busy" if raw.is_empty() => Ok(Outcome::Busy),
        "not_found" if raw.is_empty() => Ok(Outcome::Missing),
        "invalid_state" | "forbidden" if raw.is_empty() => Ok(Outcome::Denied),
        _ => Err(StoreError),
    }
}

pub(super) async fn current(
    client: &redis::Client,
    id: &str,
) -> Result<Option<Record>, StoreError> {
    let (record, _, now) = proof(client, id).await?;
    Ok(record.filter(|r| r.deadline > now))
}

async fn expiry(
    client: &redis::Client,
    publisher: &dyn NotificationPublisher,
    id: String,
) -> Result<(), StoreError> {
    let (record, _, _) = proof(client, &id).await?;
    let Some(record) = record else {
        // A competing worker may already have completed the expiry.
        let score: Option<String> =
            redis(client, redis::cmd("ZSCORE").arg(key(DEADLINES)).arg(&id)).await?;
        return if score.is_none() {
            Ok(())
        } else {
            Err(StoreError)
        };
    };
    let action = Transition {
        action: Action::Expire,
        call_id: id,
        conversation: record.metadata.conversation_id,
        actor: record.metadata.caller_id,
        peer: record.metadata.callee_id,
        client: record.metadata.caller_client_id,
        connection: record.caller_connection,
        mode: None,
    };
    match apply(client, action, "recover").await? {
        Outcome::Timeout(record) => {
            publish_via(publisher, &record.metadata, "call_timeout", None, None).await
        }
        Outcome::Expired(record) => {
            publish_via(publisher, &record.metadata, "call_hangup", None, None).await
        }
        _ => {}
    }
    Ok(())
}

async fn scan(
    client: &redis::Client,
    name: &str,
    cursor: &str,
) -> Result<(String, Vec<String>), StoreError> {
    redis(
        client,
        redis::cmd("EVAL")
            .arg(SCAN)
            .arg(1)
            .arg(key(name))
            .arg(cursor),
    )
    .await
}

async fn reap(client: &redis::Client, publisher: &dyn NotificationPublisher) {
    let mut cursor = String::from("0");
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        match scan(client, DEADLINES, &cursor).await {
            Ok((next, ids)) => {
                cursor = next;
                for id in ids {
                    if !uuid(&id) || expiry(client, publisher, id).await.is_err() {
                        tracing::warn!("call deadline proof unavailable");
                    }
                }
            }
            Err(_) => tracing::warn!("call deadline sweep unavailable"),
        }
    }
}

async fn persist(
    client: &redis::Client,
    pool: &OraclePool,
    catalog: Arc<Value>,
    id: String,
) -> Result<(), StoreError> {
    if !uuid(&id) {
        return Err(StoreError);
    }
    let (raw, score): (String, String) = redis(
        client,
        redis::cmd("EVAL")
            .arg(CLAIM)
            .arg(2)
            .arg(key(TERMINAL))
            .arg(key(PENDING))
            .arg(&id),
    )
    .await?;
    if raw.is_empty() && score.is_empty() {
        return Ok(());
    }
    let fact = persistence::Terminal::decode(raw.as_bytes()).map_err(|_| StoreError)?;
    if id != fact.call_id() || score.parse::<i64>().ok() != Some(fact.ended_at_ms()) {
        return Err(StoreError);
    }
    tokio::time::timeout(
        Duration::from_secs(6),
        pool.run_blocking(move |db| persistence::record(db, &catalog, &fact)),
    )
    .await
    .map_err(|_| StoreError)?
    .map_err(|_| StoreError)?;
    let result: i64 = redis(
        client,
        redis::cmd("EVAL")
            .arg(ACK)
            .arg(2)
            .arg(key(TERMINAL))
            .arg(key(PENDING))
            .arg(&id)
            .arg(&raw),
    )
    .await?;
    if !matches!(result, 1 | 2) {
        return Err(StoreError);
    }
    Ok(())
}

async fn consume(client: &redis::Client, pool: &OraclePool, catalog: Arc<Value>) {
    let mut cursor = String::from("0");
    loop {
        tokio::time::sleep(Duration::from_secs(1)).await;
        match scan(client, PENDING, &cursor).await {
            Ok((next, ids)) => {
                cursor = next;
                for id in ids {
                    if persist(client, pool, catalog.clone(), id).await.is_err() {
                        tracing::warn!("call terminal remains pending");
                    }
                }
            }
            Err(_) => tracing::warn!("call terminal consumer unavailable"),
        }
    }
}

async fn purge(pool: &OraclePool, catalog: Arc<Value>) {
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        let catalog = catalog.clone();
        if pool
            .run_blocking(move |db| persistence::purge(db, &catalog))
            .await
            .is_err()
        {
            tracing::warn!("call retention sweep unavailable");
        }
    }
}

pub(crate) fn start(
    client: redis::Client,
    pool: OraclePool,
    publisher: Arc<dyn NotificationPublisher>,
    inprocess_sweepers: bool,
) {
    let calls_enabled = enabled();
    if !calls_enabled
        && (!inprocess_sweepers || std::env::var("NEKOTRIBE_B22_CALL_HISTORY").as_deref() == Ok("0"))
    {
        return;
    }
    let Some(catalog) = history::load_catalog().map(Arc::new) else {
        return;
    };
    tokio::spawn(async move {
        // Redis call deadlines and terminal delivery are independent of Oracle retention.
        if calls_enabled {
            tokio::join!(
                reap(&client, publisher.as_ref()),
                consume(&client, &pool, catalog.clone()),
                async {
                    if inprocess_sweepers {
                        purge(&pool, catalog).await;
                    }
                }
            );
        } else {
            purge(&pool, catalog).await;
        }
    });
}
