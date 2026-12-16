// AI 模型配额限流与用量查询模块。
// 从契约 JSON 加载 Redis 键前缀、时间窗口、默认额度及原子 Lua 脚本，
// 对外提供按用户（actor）与服务全局（service）双层同步扣减的 fail-closed 配额门禁，以及只读用量查询接口。

use crate::{config::env::RedisConfig, httpx::errors::ApiError};
use axum::{
    http::{header::RETRY_AFTER, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use std::{future::Future, pin::Pin, sync::{Arc, OnceLock}, time::Duration};

/// AI 模型配额契约配置（定义 Redis 键前缀、窗口毫秒数、默认限额及原子扣减 Lua 脚本）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    key_prefix: String,
    window_milliseconds: u64,
    actor_limit: u64,
    service_limit: u64,
    max_limit: u64,
    lua: String,
}

/// 懒加载内置 `ai-model-quota.json` 契约单例。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!("../../contracts/requirements/ai-model-quota.json"))
            .expect("valid AI quota contract")
    })
}

/// 配额校验失败枚举：区分限流后端不可用与配额已耗尽（携带建议重试秒数）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuotaError {
    /// Redis 不可达、配置非法或未挂载配额器，按 fail-closed 映射为 50301。
    Unavailable,
    /// 用户或全局配额已耗尽，携带距窗口重置的剩余秒数（映射 42901 及 `Retry-After`）。
    Exhausted(u64),
}

impl IntoResponse for QuotaError {
    fn into_response(self) -> Response {
        match self {
            Self::Unavailable => ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE, 50301, "服务暂不可用，请稍后重试。",
            ).into_response(),
            Self::Exhausted(seconds) => {
                let mut response = ApiError::new(
                    StatusCode::TOO_MANY_REQUESTS, 42901, "AI 请求额度已用完，请稍后重试",
                ).into_response();
                response.headers_mut().insert(
                    RETRY_AFTER, HeaderValue::from_str(&seconds.to_string()).expect("integer retry"),
                );
                response
            }
        }
    }
}

/// 配额预留操作的异步结果类型：成功返回 0 表示已扣减，返回正整数表示需等待重试的秒数。
pub type QuotaFuture<'a> = Pin<Box<dyn Future<Output = Result<u64, QuotaError>> + Send + 'a>>;

/// 面向前端设置页与运维面板的配额用量快照。
#[derive(Serialize)]
pub(crate) struct AccountQuotaUsage {
    used_units: Option<u64>,
    limit_units: Option<u64>,
    window_seconds: u64,
}

#[doc(hidden)]
pub type QuotaReadFuture<'a> = Pin<Box<dyn Future<Output = Option<u64>> + Send + 'a>>;

/// AI 模型配额限流器抽象接口，支持 Redis 生产实现与内存测试桩替换。
pub trait AiModelQuotaLimiter: Send + Sync {
    /// 原子预留 `cost` 个配额单位；返回 `Ok(0)` 表示成功，返回 `Ok(retry_secs)` 表示超限。
    fn reserve(&self, actor: u64, cost: u64) -> QuotaFuture<'_>;
    /// 读取指定用户在当前窗口已消耗的配额单位。
    fn read_actor_units(&self, _actor: u64) -> QuotaReadFuture<'_> {
        Box::pin(async { None })
    }
    /// 返回单用户每窗口限额配置。
    fn actor_limit(&self) -> Option<u64> {
        limit(std::env::var("AI_QUOTA_ACTOR_PER_MINUTE").ok(), contract().actor_limit)
    }
    /// 读取服务全局在当前窗口已消耗的配额单位。
    fn read_service_units(&self) -> QuotaReadFuture<'_> {
        Box::pin(async { None })
    }
    /// 返回服务全局每窗口限额配置。
    fn service_limit(&self) -> Option<u64> {
        limit(std::env::var("AI_QUOTA_SERVICE_PER_MINUTE").ok(), contract().service_limit)
    }
}

/// 挂载于 Axum `Extension` 中的可克隆配额限流器句柄。
#[derive(Clone)]
pub struct AiModelQuota(pub Arc<dyn AiModelQuotaLimiter>);

/// 基于 Redis 原子 Lua 脚本的生产级双层配额实现。
struct RedisQuota {
    client: redis::Client,
    actor_limit: Option<u64>,
    service_limit: Option<u64>,
}

/// 解析环境变量配额上限：未设置时采用 `fallback`；设置时要求为 `[2, max_limit]` 内的规范十进制整数，非法值返回 `None` 触发 fail-closed。
fn limit(value: Option<String>, fallback: u64) -> Option<u64> {
    let Some(value) = value else { return Some(fallback); };
    let parsed = value.parse::<u64>().ok()?;
    (parsed >= 2 && parsed <= contract().max_limit && parsed.to_string() == value).then_some(parsed)
}

impl AiModelQuota {
    /// 根据 Redis 连接配置与环境变量查询函数构建生产配额实例。
    pub fn from_redis(
        config: &RedisConfig,
        lookup: &impl Fn(&str) -> Option<String>,
    ) -> Result<Self, QuotaError> {
        let spec = contract();
        let client = redis::Client::open(config.connection_url()).map_err(|_| QuotaError::Unavailable)?;
        Ok(Self(Arc::new(RedisQuota {
            client,
            actor_limit: limit(lookup("AI_QUOTA_ACTOR_PER_MINUTE"), spec.actor_limit),
            service_limit: limit(lookup("AI_QUOTA_SERVICE_PER_MINUTE"), spec.service_limit),
        })))
    }
}

impl RedisQuota {
    /// 在 2 秒超时内读取指定作用域键（`actor:{id}` 或 `service`）当前已用单位数；键不存在视为 0，超限或失败返回 `None`。
    async fn read_units(&self, scope: String) -> Option<u64> {
            let spec = contract();
            let units = tokio::time::timeout(Duration::from_secs(2), async {
                let mut connection = self.client.get_multiplexed_async_connection().await?;
                redis::cmd("GET")
                    .arg(format!("{}:{scope}", spec.key_prefix))
                    .query_async::<Option<u64>>(&mut connection)
                    .await
            })
            .await
            .ok()?
            .ok()?
            .unwrap_or(0);
            (units <= spec.max_limit).then_some(units)
    }
}

impl AiModelQuotaLimiter for RedisQuota {
    fn read_actor_units(&self, actor: u64) -> QuotaReadFuture<'_> {
        Box::pin(self.read_units(format!("actor:{actor}")))
    }

    fn actor_limit(&self) -> Option<u64> {
        self.actor_limit
    }

    fn read_service_units(&self) -> QuotaReadFuture<'_> {
        Box::pin(self.read_units("service".into()))
    }

    fn service_limit(&self) -> Option<u64> {
        self.service_limit
    }

    fn reserve(&self, actor: u64, cost: u64) -> QuotaFuture<'_> {
        Box::pin(async move {
            // 仅允许安全正整数用户 ID 与 1~2 单位单次扣减，避免异常参数污染 Redis 计数器。
            if !(1..=9_007_199_254_740_991).contains(&actor) || !(1..=2).contains(&cost) {
                return Err(QuotaError::Unavailable);
            }
            let actor_limit = self.actor_limit.ok_or(QuotaError::Unavailable)?;
            let service_limit = self.service_limit.ok_or(QuotaError::Unavailable)?;
            let spec = contract();
            let prefix = &spec.key_prefix;
            // 通过单次 Lua EVAL 原子同时检查并递增用户级与服务级计数器，2 秒超时保护避免阻塞推理入口。
            tokio::time::timeout(Duration::from_secs(2), async {
                let mut connection = self.client.get_multiplexed_async_connection().await?;
                redis::cmd("EVAL")
                    .arg(&spec.lua)
                    .arg(2)
                    .arg(format!("{prefix}:actor:{actor}"))
                    .arg(format!("{prefix}:service"))
                    .arg(cost)
                    .arg(actor_limit)
                    .arg(service_limit)
                    .arg(spec.window_milliseconds)
                    .arg(spec.max_limit)
                    .query_async::<u64>(&mut connection)
                    .await
            })
            .await
            .map_err(|_| QuotaError::Unavailable)?
            .map_err(|_| QuotaError::Unavailable)
        })
    }
}

/// 读取指定用户的当前配额消耗与上限配置（未挂载限流器时仅返回配置上限与窗口时长）。
pub(crate) async fn account_usage(quota: Option<&AiModelQuota>, actor: u64) -> AccountQuotaUsage {
    let (used_units, limit_units) = match quota {
        Some(quota) => (quota.0.read_actor_units(actor).await, quota.0.actor_limit()),
        None => (None, limit(std::env::var("AI_QUOTA_ACTOR_PER_MINUTE").ok(), contract().actor_limit)),
    };
    AccountQuotaUsage { used_units, limit_units, window_seconds: contract().window_milliseconds / 1000 }
}

/// 读取服务全局的当前配额消耗与上限配置（供运维面板观测）。
pub(crate) async fn service_usage(quota: Option<&AiModelQuota>) -> AccountQuotaUsage {
    let (used_units, limit_units) = match quota {
        Some(quota) => (quota.0.read_service_units().await, quota.0.service_limit()),
        None => (None, limit(std::env::var("AI_QUOTA_SERVICE_PER_MINUTE").ok(), contract().service_limit)),
    };
    AccountQuotaUsage { used_units, limit_units, window_seconds: contract().window_milliseconds / 1000 }
}

/// 所有 AI 推理链路统一调用的配额门禁：未配置限流器或返回值越界均按 fail-closed 返回 `Unavailable`。
pub(super) async fn require(quota: Option<&AiModelQuota>, actor: u64, cost: u64) -> Result<(), QuotaError> {
    let retry = quota.ok_or(QuotaError::Unavailable)?.0.reserve(actor, cost).await?;
    if retry == 0 {
        Ok(())
    } else if retry <= contract().window_milliseconds / 1000 {
        Err(QuotaError::Exhausted(retry))
    } else {
        Err(QuotaError::Unavailable)
    }
}
