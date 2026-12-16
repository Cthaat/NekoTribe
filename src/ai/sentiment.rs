//! Optional read-only SentimentFlow transport, configured exclusively by the operator.
// 可选只读 SentimentFlow 情感分析客户端模块：仅由运维通过环境变量显式开启，
// 基于内嵌契约 `ai-sentiment.json` 管理工具定义、标签映射、批量预测并发超时、响应体积上限与连续失败熔断器，
// 供社区情感摘要工具安全调用，禁止自动重定向与重试。
use futures_util::future::try_join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::time::Instant;

/// 暴露给 AI 工具路由层的社区情感汇总工具标识。
pub(crate) const TOOL_NAME: &str = "community_sentiment_summary";

/// 反序列化自 `ai-sentiment.json` 的只读情感分析服务契约。
#[derive(Deserialize)]
struct Contract {
    tool: Value,
    labels: HashMap<Label, Vec<String>>,
    old_scores: [Label; 6],
    timeout_ms: u64,
    failure_limit: u8,
    cooldown_ms: u64,
    max_reply_bytes: usize,
    sample_per_window: usize,
    max_samples: usize,
    queue_post_query: String,
}

/// 进程内懒加载并缓存情感分析契约配置。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/ai-sentiment.json"
        ))
        .expect("valid SentimentFlow contract")
    })
}

/// 返回契约定义的社区情感工具 JSON Schema。
pub(crate) fn tool() -> &'static Value {
    &contract().tool
}
/// 返回单个时间窗口内允许抽取的样本上限。
pub(crate) fn sample_per_window() -> usize {
    contract().sample_per_window
}
/// 返回单次批量预测允许提交的最大样本总数。
pub(crate) fn max_samples() -> usize {
    contract().max_samples
}
/// 返回用于抽取待分析社区帖子的固定只读 SQL 语句。
pub(crate) fn queue_post_query() -> &'static str {
    &contract().queue_post_query
}

/// 归一化后的三分类社区情感极性标签。
#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Label {
    Positive,
    Neutral,
    Negative,
}

/// 单条文本的情感预测输出，包含归一化标签与 `[0.0, 1.0]` 置信度。
#[derive(Debug, Clone, Copy, Serialize)]
pub(crate) struct Signal {
    pub label: Label,
    pub confidence: f64,
}

/// 解析 SentimentFlow 返回的预测 JSON：兼容外层 `data` 包装与嵌套 `prediction` 对象，
/// 严格校验置信度区间，优先按契约别名表匹配 `label`，仅在非嵌套旧版响应中回退解析整数 `score`。
fn decode_prediction(raw: &Value) -> Option<Signal> {
    let outer = raw.as_object()?;
    // 兼容 `{ "data": ... }` 包装层与直接返回顶层对象两种格式
    let envelope = match outer.get("data") {
        Some(data) => data.as_object()?,
        None => outer,
    };
    let nested = envelope.get("prediction");
    let prediction = match nested {
        Some(prediction) => prediction.as_object()?,
        None => envelope,
    };
    let confidence = prediction
        .get("confidence")?
        .as_f64()
        .filter(|value| (0.0..=1.0).contains(value))?;
    let label = match prediction.get("label") {
        Some(value) => {
            let label = value.as_str()?;
            contract().labels.iter().find_map(|(&kind, aliases)| {
                aliases.iter().any(|alias| alias == label).then_some(kind)
            })?
        }
        // 仅当响应非嵌套结构且无显式 label 时，允许兼容旧版 0..=5 整数分数映射
        None if nested.is_none() => {
            let score = prediction
                .get("score")?
                .as_f64()
                .filter(|value| (0.0..=5.0).contains(value) && value.fract() == 0.0)?;
            contract().old_scores[score as usize]
        }
        None => return None,
    };
    Some(Signal { label, confidence })
}

/// 基于连续失败次数与冷却期的轻量级熔断器，利用 `epoch` 隔离跨周期并发请求的结果回写。
#[derive(Default)]
struct Breaker {
    failures: u8,
    open_until: Option<Instant>,
    epoch: u64,
}

impl Breaker {
    /// 判断当前时刻是否未处于熔断冷却期内。
    fn available(&self, now: Instant) -> bool {
        self.open_until.is_none_or(|until| now >= until)
    }

    /// 尝试开始一次外部请求；冷却期满后放行并重置失败计数，返回本次请求所属的 `epoch`。
    fn begin(&mut self, now: Instant) -> Option<u64> {
        if !self.available(now) {
            return None;
        }
        if self.open_until.take().is_some() {
            self.failures = 0;
        }
        Some(self.epoch)
    }

    /// 归档指定 `epoch` 的请求结果；仅更新当前代次，避免已过期的并发响应干扰新的熔断窗口。
    fn finish(&mut self, epoch: u64, success: bool, now: Instant) {
        if self.epoch != epoch {
            return;
        }
        if success {
            self.failures = 0;
        } else {
            self.failures += 1;
            // 连续失败达到契约上限后立即开启冷却期并推进 epoch
            if self.failures >= contract().failure_limit {
                self.open_until = Some(now + Duration::from_millis(contract().cooldown_ms));
                self.epoch = self.epoch.wrapping_add(1);
            }
        }
    }
}

/// SentimentFlow 客户端内部共享运行时状态。
struct Runtime {
    client: reqwest::Client,
    endpoint: reqwest::Url,
    token: Option<String>,
    breaker: Mutex<Breaker>,
}

/// 可克隆的 SentimentFlow 只读预测客户端句柄。
#[derive(Clone)]
pub struct SentimentFlow(Arc<Runtime>);

/// 读取进程环境变量并懒加载全局可选 SentimentFlow 客户端单例。
pub(crate) fn configured() -> Option<&'static SentimentFlow> {
    static CLIENT: OnceLock<Option<SentimentFlow>> = OnceLock::new();
    CLIENT
        .get_or_init(|| SentimentFlow::from_lookup(|key| std::env::var(key).ok()))
        .as_ref()
}

impl SentimentFlow {
    /// 从配置查询闭包构造客户端：要求显式启用、URL 与可选 Bearer Token 均通过安全校验。
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Option<Self> {
        if get("AI_SENTIMENTFLOW_ENABLED").as_deref() != Some("1") {
            return None;
        }
        let url = get("AI_SENTIMENTFLOW_URL")?;
        if url.len() > 2048 || !super::model_config::valid_url(&url) {
            return None;
        }
        let endpoint = reqwest::Url::parse(&url).ok()?;
        let token = get("AI_SENTIMENTFLOW_TOKEN").filter(|value| !value.is_empty());
        // Token 仅允许可见 ASCII 字符且长度受限，防止 HTTP 头注入
        if token.as_ref().is_some_and(|value| {
            value.len() > 4096 || !value.bytes().all(|byte| (b'!'..=b'~').contains(&byte))
        }) {
            return None;
        }
        // 禁用重定向与自动重试，防范 SSRF 跳转及故障时放大下游压力
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()
            .ok()?;
        Some(Self(Arc::new(Runtime {
            client,
            endpoint,
            token,
            breaker: Mutex::new(Breaker::default()),
        })))
    }

    /// 检查当前熔断器是否处于放行状态（锁中毒时保守返回不可用）。
    pub(crate) fn available(&self) -> bool {
        self.0
            .breaker
            .lock()
            .is_ok_and(|breaker| breaker.available(Instant::now()))
    }

    /// 并发预测一批文本样本的情感信号；任一样本校验失败、超时或上游异常均导致整批失败并计入熔断。
    pub(crate) async fn predict(&self, samples: &[&str]) -> Option<Vec<Signal>> {
        // 入口硬约束：样本数量受契约上限控制，且每条文本均须非空并不超过 400 个 Unicode 字符
        if !(1..=max_samples()).contains(&samples.len())
            || samples.iter().any(|sample| {
                crate::auth::login::js_trim(sample).is_empty() || sample.chars().count() > 400
            })
        {
            return None;
        }
        let epoch = self.0.breaker.lock().ok()?.begin(Instant::now())?;
        let limit = Duration::from_millis(contract().timeout_ms);
        // 整批请求共享同一个总截止时间，防止长尾请求拖垮工具调用预算
        let result = tokio::time::timeout(
            limit,
            try_join_all(samples.iter().map(|sample| self.predict_one(sample))),
        )
        .await
        .ok()
        .and_then(Result::ok);
        self.0
            .breaker
            .lock()
            .ok()?
            .finish(epoch, result.is_some(), Instant::now());
        result
    }

    /// 对单条文本发起 POST 预测调用，并在流式读取阶段严格限制最大响应字节数。
    async fn predict_one(&self, text: &str) -> Result<Signal, ()> {
        let mut request = self.0.client.post(self.0.endpoint.clone()).json(&json!({
            "text":text,"model":"lstm","return_probabilities":false,"include_metadata":false
        }));
        if let Some(token) = &self.0.token {
            request = request.bearer_auth(token);
        }
        let mut response = request.send().await.map_err(|_| ())?;
        let max = contract().max_reply_bytes;
        // 先按 HTTP 状态码与声明的 Content-Length 快速拒绝异常或超大响应
        if !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|size| size > max as u64)
        {
            return Err(());
        }
        // 分块累加并持续检查剩余容量，防止未提供 Content-Length 的分块响应耗尽内存
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
            if chunk.len() > max - bytes.len() {
                return Err(());
            }
            bytes.extend_from_slice(&chunk);
        }
        let raw = serde_json::from_slice(&bytes).map_err(|_| ())?;
        decode_prediction(&raw).ok_or(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decodes_current_and_legacy_classification_without_fabricating_values() {
        let label = |response: Value| decode_prediction(&response).map(|signal| signal.label);
        assert_eq!(
            label(json!({"prediction":{"label":"clearly_positive","confidence":0.95}})),
            Some(Label::Positive)
        );
        assert_eq!(
            label(json!({"data":{"label":"neutral","confidence":0.5}})),
            Some(Label::Neutral)
        );
        for (score, expected) in [
            Label::Negative,
            Label::Negative,
            Label::Negative,
            Label::Neutral,
            Label::Positive,
            Label::Positive,
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(
                label(json!({"score":score,"confidence":0.0})),
                Some(expected)
            );
        }
        for invalid in [
            json!({"score":0,"confidence":1.5}),
            json!({"score":3,"label":"unknown","confidence":0.4}),
            json!({"score":0.5,"confidence":1}),
            json!({"label":"negative"}),
        ] {
            assert!(label(invalid).is_none());
        }
    }

    #[test]
    fn consecutive_failures_open_circuit_for_fixed_cooldown() {
        let start = Instant::now();
        let mut breaker = Breaker::default();
        let first_epoch = breaker.begin(start).unwrap();
        breaker.finish(first_epoch, false, start);
        breaker.finish(first_epoch, false, start);
        breaker.finish(first_epoch, true, start);
        assert!(breaker.available(start));
        for _ in 0..3 {
            breaker.finish(first_epoch, false, start);
        }
        breaker.finish(first_epoch, true, start);
        assert!(
            breaker
                .begin(start + Duration::from_millis(29_999))
                .is_none()
        );
        let next = breaker.begin(start + Duration::from_secs(30)).unwrap();
        assert_ne!(next, first_epoch);
        assert_eq!(breaker.failures, 0);
    }

    #[tokio::test]
    async fn response_batches_bound_deadline_size_and_redirects() {
        use axum::{
            Json, Router,
            http::{HeaderMap, StatusCode},
            response::IntoResponse,
            routing::post,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = Arc::new(AtomicUsize::new(0));
        let redirect_hits = hits.clone();
        let app = Router::new()
            .route("/predict/", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer fixture-token");
                assert_eq!(body, json!({"text":body["text"],"model":"lstm","return_probabilities":false,"include_metadata":false}));
                match body["text"].as_str() {
                    Some("redirect") => (StatusCode::TEMPORARY_REDIRECT, [("location", "/redirect-target")]).into_response(),
                    Some("large") => (StatusCode::OK, "x".repeat(17 * 1024)).into_response(),
                    Some("slow") => {
                        tokio::time::sleep(Duration::from_secs(4)).await;
                        StatusCode::OK.into_response()
                    }
                    _ => Json(json!({"prediction":{"label":"slightly_positive","confidence":0.5}})).into_response(),
                }
            }))
            .route("/redirect-target", post(move || async move {
                redirect_hits.fetch_add(1, Ordering::Relaxed);
                StatusCode::OK
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/predict/", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = SentimentFlow::from_lookup(|name| match name {
            "AI_SENTIMENTFLOW_ENABLED" => Some("1".into()),
            "AI_SENTIMENTFLOW_URL" => Some(url.clone()),
            "AI_SENTIMENTFLOW_TOKEN" => Some("fixture-token".into()),
            _ => None,
        })
        .unwrap();
        let result = client.predict(&["valid"; 8]).await.unwrap();
        assert_eq!(result.len(), 8);
        assert!(client.predict(&["valid"; 9]).await.is_none());
        assert!(client.predict(&["redirect"]).await.is_none());
        assert!(client.predict(&["large"]).await.is_none());
        let start = Instant::now();
        assert!(client.predict(&["valid", "slow"]).await.is_none());
        assert!(start.elapsed() < Duration::from_secs(3));
        assert!(!client.available());
        assert!(client.predict(&["valid"]).await.is_none());
        assert_eq!(hits.load(Ordering::Relaxed), 0);
        task.abort();
    }
}
