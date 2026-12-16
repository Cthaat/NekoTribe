// WebRTC 持久化通话生命周期（B22 durable call lifecycle）模块。
// 职责：封装基于 Redis 6 键原子 Lua 脚本的通话状态流转、网络超时后的状态举证恢复、
//       以及后台三类守护任务（超时通话回收 reap、终态事实落库 consume、90 天过期数据清理 purge）。
// 交互：当功能开关启用时由 `store::RedisStore` 委托调用；终态事实经 `persistence` 幂等写入 Oracle，
//       超时结果通过 `NotificationPublisher` 向通话双方广播。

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
/// 持久化模式主状态机脚本（内嵌自同目录 `durable.lua`），以 6 键原子完成流转与终态写入。
const LUA: &str = include_str!("durable.lua");
/// 原子快照举证脚本：一次性读取活跃通话 JSON、终态 HASH 记录以及 Redis 服务端毫秒时间戳。
const PROOF: &str = "
local t=redis.call('TIME')
local now=tostring(tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))
return {redis.call('GET',KEYS[1]) or '',redis.call('HGET',KEYS[2],ARGV[1]) or '',now}";
/// 到期索引分页扫描脚本：每次 `ZSCAN` 最多 32 项，仅筛出分值不超过 Redis 当前毫秒时间的 `call_id`。
const SCAN: &str = "
local t=redis.call('TIME')
local now=tostring(tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))
local page=redis.call('ZSCAN',KEYS[1],ARGV[1],'COUNT',32)
local due={}
for i=1,#page[2],2 do
 if tonumber(page[2][i+1])<=tonumber(now) then table.insert(due,page[2][i]) end
end
return {page[1],due}";
/// 待落库终态认领脚本：同时检查 `terminal` 与 `pending`，若已缺失或已标记 `'done'` 则返回空对以跳过重复写入。
const CLAIM: &str = "
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not score and not raw then return {'',''} end
if not score and raw=='done' then return {'',''} end
return {raw or '',score or ''}";
/// 落库确认（ACK）脚本：已确认幂等返回 `2`；内容严格匹配且仍在 `pending` 时改写为 `'done'` 并移出队列返回 `1`；失配返回 `0`。
const ACK: &str = "
local current=redis.call('HGET',KEYS[1],ARGV[1])
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
if current=='done' and not score then return 2 end
if current~=ARGV[2] or not score then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],'done')
redis.call('ZREM',KEYS[2],ARGV[1])
return 1";

/// 检查环境变量是否未显式关闭 B22 通话持久化记录（仅 `"0"` 表示关闭）。
pub(crate) fn requested() -> bool {
    std::env::var("NEKOTRIBE_B22_CALL_RECORD").as_deref() != Ok("0")
}

/// 判断调用方是否显式以 `"1"` 强制要求启用 B22 通话持久化记录。
fn explicitly_requested() -> bool {
    std::env::var("NEKOTRIBE_B22_CALL_RECORD").as_deref() == Ok("1")
}

/// 判断持久化通话状态机是否完整激活：需同时未关闭记录开关，且通过隔离无复用校验依据。
pub(crate) fn enabled() -> bool {
    requested()
        && std::env::var("NEKOTRIBE_B22_CALL_LIFECYCLE_BASIS").as_deref()
            == Ok("verified-r2-isolated-no-reuse")
}

/// 服务启动预检：在持久化模式启用时校验 Oracle B22 通话历史 schema catalog 是否就绪。
/// 若显式请求开启但缺少合法 basis，则直接返回错误阻止服务以错误配置启动。
pub(crate) async fn preflight(pool: &OraclePool) -> Result<(), SessionStoreError> {
    if !requested() {
        return Ok(());
    }
    if !enabled() {
        // 显式要求 `"1"` 但未满足 basis 时 fail-closed；默认缺省态则降级为不启用。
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

/// 拼接共享契约中的 Redis 键前缀（包含 `{webrtc}` hash tag 以确保多键脚本落在同一集群槽位）。
fn key(name: &str) -> String {
    format!("{}{name}", contract().redis_key_prefix)
}

/// 构造单个活跃通话的 Redis 键名。
fn call_key(id: &str) -> String {
    key(&format!("call:{id}"))
}

/// 活跃通话超时截止时间索引键后缀（ZSET，分值为 deadline 毫秒时间戳）。
const DEADLINES: &str = "history:v1:deadlines";
/// 终态事实与 `'done'` 确认标记存储键后缀（HASH，字段为 `call_id`）。
const TERMINAL: &str = "history:v1:terminal";
/// 待持久化到 Oracle 的终态队列键后缀（ZSET，分值为 `ended_at` 毫秒时间戳）。
const PENDING: &str = "history:v1:pending";

/// 执行单条 Redis 命令并施加统一的 1500ms 超时边界，避免阻塞信令处理协程。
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

/// 解析并校验 Redis 服务端返回的毫秒时间戳处于合法正整数范围。
fn clock(raw: &str) -> Result<u64, StoreError> {
    raw.parse::<u64>()
        .ok()
        .filter(|t| *t != 0 && *t < 100_000_000_000_000)
        .ok_or(StoreError)
}

/// 解码持久化模式下的活跃通话 JSON：除复用 `Record::decode` 外，额外强制要求存在 `history_v1=true` 与数值型 `invited_at`。
fn observed_record(raw: &str) -> Result<Record, StoreError> {
    let value: Value = serde_json::from_str(raw).map_err(|_| StoreError)?;
    if value.get("history_v1").and_then(Value::as_bool) != Some(true)
        || value.get("invited_at").and_then(Value::as_u64).is_none()
    {
        return Err(StoreError);
    }
    Record::decode(raw)
}

/// 调用 `PROOF` 脚本一次性读取通话当前活跃记录、终态记录及 Redis 服务端时间，并校验记录 `call_id` 一致性。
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

/// 校验存储返回的通话记录在 `call_id`、会话与双方参与者关系上均精确匹配当前请求。
fn bound(record: &Record, step: &Transition) -> bool {
    record.metadata.call_id == step.call_id
        && record.metadata.conversation_id == step.conversation
        && record.metadata.peer(step.actor) == Some(step.peer)
}

/// 当 `EVAL durable.lua` 通信失败或响应超时时尝试结果举证。
/// 仅当请求为 `Invite` 且 Redis 中已存在未过期的响铃记录并完全绑定到当前主叫连接与模式时，才可安全确认邀请已落盘。
async fn recover_invite(
    client: &redis::Client,
    request: &Transition,
) -> Result<Outcome, StoreError> {
    let (state, fact, now) = proof(client, &request.call_id).await?;
    if let Some(record) = state {
        // 核对阶段、未过期、主叫身份、通话模式以及客户端/连接四元组全部吻合，方可归因于本次 Invite。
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
    // 即使观察到终态事实，也无法区分是本次请求还是并发操作导致，因此统一记录告警并返回错误。
    if persistence::Terminal::decode(fact.as_bytes())
        .is_ok_and(|event| event.call_id() == request.call_id)
    {
        tracing::warn!("call transition response unavailable; durable terminal observed");
    } else {
        tracing::warn!("call transition response unavailable; proof unresolved");
    }
    Err(StoreError)
}

/// 持久化模式对外状态流转入口，按请求动作名调用 `durable.lua`。
pub(super) async fn transition(
    client: &redis::Client,
    request: Transition,
) -> Result<Outcome, StoreError> {
    let action = request.action.redis();
    apply(client, request, action).await
}

/// 执行 6 键 `durable.lua` 脚本并将返回状态码与载荷映射为强类型 `Outcome`。
/// 正常动作与后台 `"recover"` 回收复用同一路径，确保状态迁移契约一致。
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
        // 通信失败或读超时时尝试对 Invite 做举证恢复，其余动作经 `recover_invite` 安全失败。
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
            // 超时状态需按阶段细分：响铃期映射为 `Timeout`（推送 call_timeout），接听后映射为 `Expired`（推送 call_hangup）。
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

/// 查询当前仍未过期的活跃通话记录；基于 Redis 服务端时钟过滤已越过 `deadline` 的记录。
pub(super) async fn current(
    client: &redis::Client,
    id: &str,
) -> Result<Option<Record>, StoreError> {
    let (record, _, now) = proof(client, id).await?;
    Ok(record.filter(|r| r.deadline > now))
}

/// 处理单条已到达 `deadline` 的通话回收：通过 `"recover"` 动作原子转入终态并广播超时/挂断信令。
async fn expiry(
    client: &redis::Client,
    publisher: &dyn NotificationPublisher,
    id: String,
) -> Result<(), StoreError> {
    let (record, _, _) = proof(client, &id).await?;
    let Some(record) = record else {
        // A competing worker may already have completed the expiry.
        // 若活跃键已消失但 `deadlines` 中仍有残留索引，则视为异常状态返回错误以便上层告警。
        let score: Option<String> =
            redis(client, redis::cmd("ZSCORE").arg(key(DEADLINES)).arg(&id)).await?;
        return if score.is_none() {
            Ok(())
        } else {
            Err(StoreError)
        };
    };
    // 使用持久化记录中的主叫身份构造回收请求，交由 Lua `recover` 分支校验时钟并提交终态。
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

/// 按游标增量扫描指定 ZSET，返回下一页游标及当前批次内已到期的 `call_id` 集合。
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

/// 后台超时回收循环：每秒扫描 `DEADLINES` 索引，补齐客户端失联或定时器缺失场景下的超时结算。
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

/// 将单条待落库终态事实从 Redis 同步至 Oracle 并完成确认（CLAIM -> Oracle record -> ACK）。
/// 只有 Oracle 事务成功提交（含幂等命中或合法排除）后才执行 ACK，确保至少一次投递不丢记录。
async fn persist(
    client: &redis::Client,
    pool: &OraclePool,
    catalog: Arc<Value>,
    id: String,
) -> Result<(), StoreError> {
    if !uuid(&id) {
        return Err(StoreError);
    }
    // 第一步：原子认领终态 JSON 与 pending 分值，若已被其他节点确认则直接幂等退出。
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
    // 第二步：严格反序列化并交叉核对 `call_id` 及 `ended_at` 与队列分值完全一致。
    let fact = persistence::Terminal::decode(raw.as_bytes()).map_err(|_| StoreError)?;
    if id != fact.call_id() || score.parse::<i64>().ok() != Some(fact.ended_at_ms()) {
        return Err(StoreError);
    }
    // 第三步：在 6 秒超时内写入 Oracle 通话历史表；失败时不执行 ACK，保留在 pending 等待后续重试。
    tokio::time::timeout(
        Duration::from_secs(6),
        pool.run_blocking(move |db| persistence::record(db, &catalog, &fact)),
    )
    .await
    .map_err(|_| StoreError)?
    .map_err(|_| StoreError)?;
    // 第四步：以原 JSON 为比对条件执行原子 ACK，返回值 1（首次确认）或 2（已确认）视为成功。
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

/// 后台终态落库消费者循环：每秒扫描 `PENDING` 队列，驱动未确认终态事实幂等持久化至 Oracle。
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

/// 后台保留期清理循环：每 60 秒批量清除超过 90 天的历史记录与已过期的防重放抑制条目。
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

/// 启动 WebRTC 持久化后台守护任务。
/// 当持久化模式开启时并发运行 `reap`/`consume`/`purge`；若仅开启历史查询接口则只运行 `purge` 以维系 90 天保留策略。
pub(crate) fn start(
    client: redis::Client,
    pool: OraclePool,
    publisher: Arc<dyn NotificationPublisher>,
) {
    if !enabled() && std::env::var("NEKOTRIBE_B22_CALL_HISTORY").as_deref() == Ok("0") {
        return;
    }
    let Some(catalog) = history::load_catalog().map(Arc::new) else {
        return;
    };
    tokio::spawn(async move {
        if enabled() {
            tokio::join!(
                reap(&client, publisher.as_ref()),
                consume(&client, &pool, catalog.clone()),
                purge(&pool, catalog)
            );
        } else {
            purge(&pool, catalog).await;
        }
    });
}
