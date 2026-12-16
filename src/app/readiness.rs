// `/api/ready` 就绪探针路由实现。
// 原生模式下并发探测 Oracle 与 Redis 连通性，通过单飞合并（single-flight）复用进行中的探测任务以防止探活风暴；
// 兼容代理模式下固定返回 503，响应体与 `scripts/check-deployment-endpoints.mjs` 的契约严格一致。

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    http::{header, StatusCode},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde_json::json;
use tokio::{
    sync::watch,
    time::{timeout_at, Instant},
};

use crate::db::{oracle::BindMap, pool::OraclePool};

/// 单次依赖就绪探测的硬超时上限，防止慢查询或网络黑洞拖挂探针请求。
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// 正在执行中的单飞探测句柄：所有并发到达的 `/api/ready` 请求共享同一观测通道与截止时间。
#[derive(Clone)]
struct Probe {
    result: watch::Receiver<Option<bool>>,
    deadline: Instant,
}

/// 构造原生模式的 `/api/ready` 路由。
/// 每次请求通过 `start_probe` 复用或触发一次 Oracle + Redis 联合探测，并在截止时间内等待结果返回 200/503。
pub fn native_route(pool: OraclePool, redis: redis::Client) -> Router {
    // 使用互斥锁保存当前在途探测句柄，实现多并发探针请求的单飞合并。
    let active = Arc::new(Mutex::new(None));
    Router::new().route(
        "/api/ready",
        get(move || {
            let probe = start_probe(&active, &pool, &redis);
            async move {
                let mut result = probe.result;
                // 在探测截止时间前等待通道写入 Some(bool)；超时、通道关闭或结果为 false 均视为未就绪。
                let ready = timeout_at(probe.deadline, result.wait_for(Option::is_some))
                    .await
                    .is_ok_and(|result| result.is_ok_and(|value| *value == Some(true)));
                response(ready)
            }
        }),
    )
}

/// 获取正在运行的就绪探测句柄，若无在途探测（或上次发送端已释放）则派生新的后台探测协程。
fn start_probe(active: &Mutex<Option<Probe>>, pool: &OraclePool, redis: &redis::Client) -> Probe {
    // 若锁因极端 panic 中毒则直接恢复内部状态，避免探针端点永久崩溃。
    let mut active = active.lock().unwrap_or_else(|error| error.into_inner());
    // 只要旧探测的 watch::Sender 尚未释放（has_changed 返回 Ok），说明前序探测仍在执行，直接复用其句柄。
    if let Some(probe) = active
        .as_ref()
        .filter(|probe| probe.result.has_changed().is_ok())
    {
        return probe.clone();
    }

    let (send, result) = watch::channel(None);
    let deadline = Instant::now() + PROBE_TIMEOUT;
    let probe = Probe { result, deadline };
    *active = Some(probe.clone());
    let pool = pool.clone();
    let redis = redis.clone();
    tokio::spawn(async move {
        // Wait for the Oracle task to settle, including any blocking driver work,
        // before the next request can start a new probe.
        // 并发执行 Oracle 探活与限时 Redis PING；刻意等待 Oracle 查询完整收尾再释放 send，
        // 避免阻塞驱动线程尚未归还时就允许新请求开启下一轮探测造成堆积。
        let (oracle, redis) = tokio::join!(
            pool.query_one("SELECT 1 AS READY FROM dual", BindMap::new()),
            timeout_at(deadline, check_redis(redis)),
        );
        // 仅当在截止时间前完成，且 Oracle 返回行记录、Redis 返回 PONG 时才判定为就绪。
        let ready = Instant::now() < deadline
            && matches!(oracle, Ok(Some(_)))
            && matches!(redis, Ok(Ok(true)));
        let _ = send.send(Some(ready));
    });
    probe
}

/// 建立复用异步连接并执行 Redis `PING`，校验服务端精确响应 `PONG`。
async fn check_redis(redis: redis::Client) -> redis::RedisResult<bool> {
    let mut connection = redis.get_multiplexed_async_connection().await?;
    let reply = redis::cmd("PING")
        .query_async::<String>(&mut connection)
        .await?;
    Ok(reply == "PONG")
}

/// 兼容代理模式下的 `/api/ready` 处理器：该模式不直接管理原生依赖状态，固定返回 503 unavailable。
pub async fn compat_unavailable() -> impl IntoResponse {
    response(false)
}

/// 构造带 `Cache-Control: no-store` 的标准就绪 JSON 响应，防止代理或浏览器缓存健康检查结果。
fn response(ready: bool) -> impl IntoResponse {
    let (code, status) = if ready {
        (StatusCode::OK, "ready")
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "unavailable")
    };
    (
        code,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "status": status })),
    )
}
