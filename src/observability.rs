// 后端可观测性与 Prometheus 指标导出模块。
// 职责：加载同步观测契约，收集 HTTP 请求、Oracle 连接占用、Redis 缓存、WebSocket 连接/房间及 AI 调用指标，
// 并对外暴露受 Bearer Token 保护的 Prometheus 文本抓取端点。
// 关键不变量：所有指标名、直方图分桶边界、HTTP 方法及 AI 操作标签白名单均严格来源于契约 JSON，防止高基数爆炸；
// 资源占用类指标通过 RAII Drop 守卫自动归还；抓取令牌仅保存 SHA-256 摘要并以恒定时间比较防时序侧信道。

use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fmt::{self, Write},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, MutexGuard, OnceLock,
    },
    time::Duration,
};
use subtle::ConstantTimeEq;

#[cfg(test)]
mod tests;

/// 从跨端观测契约 JSON 反序列化得到的指标规范，统一约束路径、鉴权变量名、分桶边界及合法标签集合。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Contract {
    pub request_id_pattern: String,
    pub metrics_path: String,
    token_environment_variable: String,
    content_type: String,
    buckets_seconds: Vec<f64>,
    http_methods: Vec<String>,
    ai_operations: Vec<String>,
    metric_families: BTreeMap<String, MetricFamily>,
}

/// 单个 Prometheus 指标族的元信息（counter / gauge / histogram）。
#[derive(Deserialize)]
struct MetricFamily {
    #[serde(rename = "type")]
    kind: String,
}

/// 获取进程级观测契约单例；当开启 B23 翻译特性时切换为包含翻译操作白名单的扩展契约。
pub(crate) fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        let bytes = if crate::ai::translation::enabled() {
            include_str!("../contracts/requirements/observability-b23-translation.json")
        } else {
            include_str!("../contracts/requirements/observability.json")
        };
        serde_json::from_str(bytes).expect("synchronized observability contract")
    })
}

// 与契约 metricFamilies 键保持一致的标准 Prometheus 指标名称。
const HTTP_REQUESTS: &str = "nekotribe_http_requests_total";
const HTTP_SECONDS: &str = "nekotribe_http_request_duration_seconds";
const ORACLE: &str = "nekotribe_oracle_pool_connections";
const REDIS: &str = "nekotribe_redis_operations_total";
const SOCKETS: &str = "nekotribe_websocket_connections";
const CHANNELS: &str = "nekotribe_websocket_channels";
const AI_REQUESTS: &str = "nekotribe_ai_requests_total";
const AI_SECONDS: &str = "nekotribe_ai_request_duration_seconds";
const AI_QUOTA: &str = "nekotribe_ai_quota_rejections_total";

/// 轻量累积型直方图，桶边界与全局观测契约 `buckets_seconds` 一一对应。
#[derive(Clone)]
struct Histogram {
    buckets: Vec<u64>,
    count: u64,
    sum: f64,
}

impl Default for Histogram {
    fn default() -> Self {
        Self {
            buckets: vec![0; contract().buckets_seconds.len()],
            count: 0,
            sum: 0.0,
        }
    }
}

impl Histogram {
    /// 记录单次耗时观测，更新样本总数、累计耗时及各累积桶计数。
    fn record(&mut self, elapsed: Duration) {
        let seconds = elapsed.as_secs_f64();
        self.count += 1;
        self.sum += seconds;
        for (bound, count) in contract().buckets_seconds.iter().zip(&mut self.buckets) {
            *count += u64::from(seconds <= *bound);
        }
    }

    /// 按 Prometheus 文本暴露格式依次写入有限桶、`+Inf` 桶、`_count` 与 `_sum`。
    fn write(&self, out: &mut String, name: &str, labels: &str) {
        for (bound, count) in contract().buckets_seconds.iter().zip(&self.buckets) {
            let _ = writeln!(out, "{name}_bucket{{{labels},le=\"{bound}\"}} {count}");
        }
        let _ = writeln!(out, "{name}_bucket{{{labels},le=\"+Inf\"}} {}", self.count);
        let _ = writeln!(out, "{name}_count{{{labels}}} {}", self.count);
        let _ = writeln!(out, "{name}_sum{{{labels}}} {}", self.sum);
    }
}

/// Redis 缓存操作观测结果，枚举判别值直接作为 `Counters::redis` 统计数组下标。
#[derive(Clone, Copy)]
pub(crate) enum CacheResult {
    Hit,
    Miss,
    Degraded,
}

/// AI 请求执行观测结果，枚举判别值直接作为 `AiStats::requests` 统计数组下标。
#[derive(Clone, Copy)]
pub(crate) enum AiResult {
    Success,
    Failure,
    Cancelled,
}

/// 单个 AI 操作维度的聚合指标（耗时分布、三态请求计数与配额拒绝次数）。
#[derive(Clone, Default)]
struct AiStats {
    elapsed: Histogram,
    requests: [u64; 3],
    quota_rejections: u64,
}

/// 受互斥锁保护的累计类指标集合；使用 `BTreeMap` 保证抓取输出标签顺序稳定。
#[derive(Clone, Default)]
struct Counters {
    http: BTreeMap<(&'static str, u16), Histogram>,
    redis: [u64; 3],
    ai: BTreeMap<&'static str, AiStats>,
}

/// WebSocket 实时状态指标：维护当前活跃连接数以及每个频道的订阅引用计数。
#[derive(Default)]
struct WebsocketState {
    active: u64,
    channels: HashMap<u64, u64>,
}

impl WebsocketState {
    /// 增加指定频道的活跃订阅者计数。
    fn subscribe(&mut self, channel: u64) {
        *self.channels.entry(channel).or_default() += 1;
    }

    /// 减少指定频道的订阅者计数；计数归零时移除键以保证 `channels.len()` 准确反映活跃频道数。
    fn unsubscribe(&mut self, channel: u64) {
        if let std::collections::hash_map::Entry::Occupied(mut entry) = self.channels.entry(channel)
        {
            *entry.get_mut() -= 1;
            if *entry.get() == 0 {
                entry.remove();
            }
        }
    }
}

/// 进程级并发安全指标注册中心，内部将累计计数器、Oracle 原子占用数与 WebSocket 状态拆分加锁以降低争用。
#[derive(Default)]
pub(crate) struct Metrics {
    counters: Mutex<Counters>,
    oracle: AtomicU64,
    websocket: Mutex<WebsocketState>,
}

/// 获取全局 `Metrics` 单例。
pub(crate) fn metrics() -> &'static Metrics {
    static METRICS: OnceLock<Metrics> = OnceLock::new();
    METRICS.get_or_init(Metrics::default)
}

/// 获取互斥锁并在锁中毒（poisoned）时恢复内部数据，避免偶发 panic 导致整个进程指标不可用。
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

impl Metrics {
    /// 记录一次 HTTP 请求的响应状态与耗时；非契约白名单内的 HTTP 方法统一归入 `"OTHER"` 以控制标签基数。
    pub(crate) fn http(&self, method: &Method, status: StatusCode, elapsed: Duration) {
        let method = contract()
            .http_methods
            .iter()
            .find(|candidate| candidate.as_str() == method.as_str())
            .map_or("OTHER", String::as_str);
        lock(&self.counters)
            .http
            .entry((method, status.as_u16()))
            .or_default()
            .record(elapsed);
    }

    /// 记录一次 Redis 缓存操作结果（命中 / 未命中 / 降级）。
    pub(crate) fn cache(&self, result: CacheResult) {
        lock(&self.counters).redis[result as usize] += 1;
    }

    /// 记录一次 AI 业务调用结果、是否因配额被拒以及耗时分布；未登记在契约白名单中的操作会被直接忽略。
    pub(crate) fn ai(
        &self,
        operation: &'static str,
        result: AiResult,
        quota: bool,
        elapsed: Duration,
    ) {
        if !contract().ai_operations.iter().any(|op| op == operation) {
            return;
        }
        let mut counters = lock(&self.counters);
        let stats = counters.ai.entry(operation).or_default();
        stats.requests[result as usize] += 1;
        stats.quota_rejections += u64::from(quota);
        stats.elapsed.record(elapsed);
    }

    /// 登记一次活跃 Oracle 连接借用，返回在作用域结束时自动扣减计数的 RAII 守卫。
    pub(crate) fn oracle_connection(&self) -> OracleConnection<'_> {
        self.oracle.fetch_add(1, Ordering::Relaxed);
        OracleConnection(self)
    }

    /// 登记一条活跃 WebSocket 连接，返回在连接关闭时自动扣减计数的 RAII 守卫。
    pub(crate) fn socket(&self) -> SocketObservation<'_> {
        lock(&self.websocket).active += 1;
        SocketObservation(self)
    }

    /// 登记一条 WebSocket 频道订阅，返回在退房或断连时自动递减频道引用计数的 RAII 守卫。
    pub(crate) fn room(&self, room: u64) -> RoomObservation<'_> {
        lock(&self.websocket).subscribe(room);
        RoomObservation {
            metrics: self,
            room,
        }
    }

    /// 将当前指标快照序列化为 Prometheus Exposition 文本格式。
    fn render(&self) -> String {
        // 先短锁克隆计数器并采样实时状态，再无锁执行字符串拼接，避免抓取请求阻塞业务写路径。
        let counters = lock(&self.counters).clone();
        let oracle = self.oracle.load(Ordering::Relaxed);
        let (sockets, channels) = {
            let ws = lock(&self.websocket);
            (ws.active, ws.channels.len())
        };
        let mut out = String::new();
        metric_type(&mut out, HTTP_REQUESTS);
        for ((method, status), histogram) in &counters.http {
            let _ = writeln!(
                out,
                "{HTTP_REQUESTS}{{method=\"{method}\",status=\"{status}\"}} {}",
                histogram.count
            );
        }
        metric_type(&mut out, HTTP_SECONDS);
        for ((method, status), histogram) in &counters.http {
            histogram.write(
                &mut out,
                HTTP_SECONDS,
                &format!("method=\"{method}\",status=\"{status}\""),
            );
        }
        // Oracle 连接池当前按按需短连接模型统计：所有活跃连接同时计入 open 与 in_use，idle 恒为 0。
        metric_type(&mut out, ORACLE);
        for (state, value) in [("open", oracle), ("in_use", oracle), ("idle", 0)] {
            let _ = writeln!(out, "{ORACLE}{{state=\"{state}\"}} {value}");
        }
        metric_type(&mut out, REDIS);
        for (result, value) in ["hit", "miss", "degraded"].into_iter().zip(counters.redis) {
            let _ = writeln!(out, "{REDIS}{{result=\"{result}\"}} {value}");
        }
        metric_type(&mut out, SOCKETS);
        let _ = writeln!(out, "{SOCKETS} {sockets}");
        metric_type(&mut out, CHANNELS);
        let _ = writeln!(out, "{CHANNELS} {channels}");
        // 即使某项契约声明的 AI 操作尚未发生流量，也输出零值时间序列，确保监控面板与告警规则不缺指标。
        let empty = AiStats::default();
        metric_type(&mut out, AI_REQUESTS);
        for operation in &contract().ai_operations {
            let stats = counters.ai.get(operation.as_str()).unwrap_or(&empty);
            for (result, value) in ["success", "failure", "cancelled"]
                .into_iter()
                .zip(stats.requests)
            {
                let _ = writeln!(
                    out,
                    "{AI_REQUESTS}{{operation=\"{operation}\",result=\"{result}\"}} {value}"
                );
            }
        }
        metric_type(&mut out, AI_SECONDS);
        for operation in &contract().ai_operations {
            counters
                .ai
                .get(operation.as_str())
                .unwrap_or(&empty)
                .elapsed
                .write(&mut out, AI_SECONDS, &format!("operation=\"{operation}\""));
        }
        metric_type(&mut out, AI_QUOTA);
        for operation in &contract().ai_operations {
            let stats = counters.ai.get(operation.as_str()).unwrap_or(&empty);
            let _ = writeln!(
                out,
                "{AI_QUOTA}{{operation=\"{operation}\"}} {}",
                stats.quota_rejections
            );
        }
        out
    }
}

/// 根据契约定义输出 Prometheus `# TYPE` 声明行。
fn metric_type(out: &mut String, metric: &str) {
    let _ = writeln!(
        out,
        "# TYPE {metric} {}",
        contract().metric_families[metric].kind
    );
}

/// Oracle 活跃连接 RAII 守卫，释放时自动将占用计数减 1。
pub(crate) struct OracleConnection<'a>(&'a Metrics);

impl Drop for OracleConnection<'_> {
    fn drop(&mut self) {
        self.0.oracle.fetch_sub(1, Ordering::Relaxed);
    }
}

/// WebSocket 活跃连接 RAII 守卫，释放时自动将活跃连接数减 1。
pub(crate) struct SocketObservation<'a>(&'a Metrics);

impl Drop for SocketObservation<'_> {
    fn drop(&mut self) {
        lock(&self.0.websocket).active -= 1;
    }
}

/// WebSocket 频道订阅 RAII 守卫，释放时自动扣减对应频道的订阅引用计数。
pub(crate) struct RoomObservation<'a> {
    metrics: &'a Metrics,
    room: u64,
}

impl Drop for RoomObservation<'_> {
    fn drop(&mut self) {
        lock(&self.metrics.websocket).unsubscribe(self.room);
    }
}

/// 指标抓取端点的访问凭证封装：仅在内存中保存预期令牌的 SHA-256 摘要，未配置时为 `None`。
#[derive(Clone, Default, Eq, PartialEq)]
pub(crate) struct ScrapeAccess(Option<[u8; 32]>);

impl fmt::Debug for ScrapeAccess {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ScrapeAccess [redacted]")
    }
}

impl ScrapeAccess {
    /// 通过外部环境变量读取函数加载抓取令牌并计算 SHA-256 摘要；空白配置视为关闭指标端点。
    pub(crate) fn from_lookup(lookup: &impl Fn(&str) -> Option<String>) -> Self {
        Self(
            lookup(&contract().token_environment_variable)
                .filter(|token| !token.trim().is_empty())
                .map(|token| Sha256::digest(token.as_bytes()).into()),
        )
    }

    /// 校验抓取请求鉴权头：未配置密钥返回 404 隐藏端点；仅接受唯一 `Bearer ` 头并做恒定时间哈希比对。
    fn status(&self, headers: &HeaderMap) -> StatusCode {
        let Some(expected) = self.0 else {
            return StatusCode::NOT_FOUND;
        };
        let all = headers.get_all(header::AUTHORIZATION);
        let mut values = all.iter();
        if let Some(token) = values
            .next()
            .and_then(|value| value.as_bytes().strip_prefix(b"Bearer "))
        {
            // 拒绝重复的 Authorization 请求头，防止代理层头合并绕过鉴权语义。
            if values.next().is_none() {
                let actual: [u8; 32] = Sha256::digest(token).into();
                if bool::from(actual.ct_eq(&expected)) {
                    return StatusCode::OK;
                }
            }
        }
        StatusCode::UNAUTHORIZED
    }
}

/// 构建 Prometheus 抓取子路由，路由路径由观测契约动态指定。
pub(crate) fn router(access: ScrapeAccess) -> Router {
    Router::new()
        .route(&contract().metrics_path, get(scrape))
        .with_state(access)
}

/// 指标抓取 HTTP 处理器：鉴权通过时按契约 `Content-Type` 返回最新快照，所有响应均禁止缓存。
async fn scrape(State(access): State<ScrapeAccess>, headers: HeaderMap) -> Response {
    let status = access.status(&headers);
    let mut response = if status == StatusCode::OK {
        (
            status,
            [(header::CONTENT_TYPE, contract().content_type.as_str())],
            metrics().render(),
        )
            .into_response()
    } else {
        status.into_response()
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
