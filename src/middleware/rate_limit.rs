// 基于 Redis 原子 Lua 固定窗口的分级准入限流中间件。
// 按 Axum `MatchedPath` 路由模板和 HTTP 方法将 `/api/v2/*` 请求划分到 5 个配额档位（Auth/Ai/Transfer/Write/Read），
// 以客户端 IP 为粒度扣减 Redis 计数并在响应上附加标准 `ratelimit-*`（及拒绝时的 `retry-after`）响应头。
// 关键故障策略不变量：常规接口在限流存储缺失或 Redis 异常/超时时 fail-open 放行以保障可用性；
// 高成本受保护 AI 端点（翻译/帖子摘要/频道摘要）则 fail-closed 返回服务不可用，防止外部模型配额被刷穿。

use axum::{
    body::Body,
    extract::MatchedPath,
    http::{Method, Request, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use redis::aio::ConnectionManager;
use std::{sync::Arc, time::Duration};
use tokio::sync::OnceCell;

use crate::httpx::errors::ApiError;

/// API 限流档位分类，枚举判别值同时作为 `Admission::budgets` 固定长度数组的索引下标。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tier {
    /// 认证与高敏账户安全变更接口（默认 10 次 / 60 秒）。
    Auth,
    /// 调用外部模型的高成本 AI 推理与生成接口（默认 10 次 / 60 秒）。
    Ai,
    /// 大体积媒体上传、头像更新与数据导出接口（默认 10 次 / 60 秒）。
    Transfer,
    /// 常规写操作接口（POST/PUT/PATCH/DELETE，默认 40 次 / 10 秒）。
    Write,
    /// 常规只读接口（GET/HEAD，默认 100 次 / 10 秒）。
    Read,
}

impl Tier {
    /// 返回各档位的 `(名称标识, 默认配额上限, 默认时间窗口秒数)`，名称同时用于拼接环境变量与 Redis Key。
    fn defaults(self) -> (&'static str, u32, u32) {
        match self {
            Self::Auth => ("auth", 10, 60),
            Self::Ai => ("ai", 10, 60),
            Self::Transfer => ("transfer", 10, 60),
            Self::Write => ("write", 40, 10),
            Self::Read => ("read", 100, 10),
        }
    }

    /// 根据 HTTP 方法与 Axum 路由模板判定请求的限流档位；返回 `None` 表示豁免限流。
    fn classify(method: &Method, template: &str) -> Option<Self> {
        let path = template.strip_prefix("/api/v2/")?;
        // 放行 CORS 预检请求以及已退役的情绪流集成路由（交由退役处理器直接返回固定响应）。
        if method == Method::OPTIONS
            || path == "integrations/sentiment-flow"
            || path.starts_with("integrations/sentiment-flow/")
        {
            return None;
        }
        // 会话列表查询/注销及当前令牌登出不归入严苛的 Auth 登录防爆破档位，避免影响用户正常登出与设备管理。
        let sessions = path == "auth/sessions" || path.starts_with("auth/sessions/");
        let auth_exception = (sessions && matches!(*method, Method::GET | Method::DELETE))
            || (path == "auth/tokens/current" && method == Method::DELETE);
        Some(match (method.as_str(), path) {
            (_, p) if p.starts_with("auth/") && !auth_exception => Self::Auth,
            ("PATCH", "users/me/email")
            | ("DELETE", "users/me/two-factor")
            | ("POST", "users/me/two-factor/setup" | "users/me/two-factor/confirm") => Self::Auth,
            (
                "POST",
                "ai/media/describe"
                | "ai/translate"
                | "ai/posts/{id}/summarize"
                | "ai/chat/channels/{id}/digest"
                | "users/me/ai-provider/test"
                | "ai/conversations/{id}/generate"
                | "ai/conversations/{id}/knowledge-generate"
                | "ai/conversations/{id}/group-generate"
                | "ai/conversations/{id}/moderation-generate",
            ) => Self::Ai,
            ("GET", "users/me/export")
            | ("POST", "media" | "media/private" | "media/uploads/init" | "media/uploads/{upload_id}/complete")
            | ("PUT", "users/me/avatar") => Self::Transfer,
            ("GET" | "HEAD", _) => Self::Read,
            _ => Self::Write,
        })
    }
}

/// Redis 原子固定窗口计数脚本。
/// KEYS[1]: 限流键；ARGV[1]: 窗口配额上限；ARGV[2]: 窗口时长（毫秒）。
/// 返回 `{是否放行(1/0), 剩余配额, 当前窗口剩余 TTL 毫秒}`；若键存在却无过期时间（`ttl == -1`）返回错误，防止死键永久锁死。
const WINDOW: &str = r#"
local ttl = redis.call('PTTL', KEYS[1])
if ttl == -2 then
  redis.call('SET', KEYS[1], 1, 'PX', ARGV[2])
  return {1, tonumber(ARGV[1]) - 1, tonumber(ARGV[2])}
end
if ttl < 0 then return redis.error_reply('invalid window expiry') end
local used = tonumber(redis.call('GET', KEYS[1]))
local limit = tonumber(ARGV[1])
if used >= limit then return {0, 0, ttl} end
redis.call('INCR', KEYS[1])
return {1, limit - used - 1, ttl}
"#;

/// 挂载在 Axum `Extension` 中的限流器状态，保存各档位配额及懒初始化的 Redis 复用连接管理器。
#[derive(Clone)]
pub(crate) struct Admission {
    /// 用于首次触发时建立 `ConnectionManager` 的 Redis 客户端配置句柄。
    client: redis::Client,
    /// 全局共享、支持自动重连的 Redis 异步连接管理器（延迟到首次限流请求时初始化）。
    manager: Arc<OnceCell<ConnectionManager>>,
    /// 按 `Tier as usize` 下标索引的 `(单窗口上限, 窗口秒数)` 预算表。
    budgets: [(u32, u32); 5],
}

impl Admission {
    /// 初始化限流配置并读取环境变量 `V2_RATE_LIMIT_<TIER>_LIMIT` / `V2_RATE_LIMIT_<TIER>_WINDOW_SECONDS`。
    /// 任一已设置的环境变量若不是严格正整数（`> 0`）或编码无效，则在启动阶段直接返回 `SessionStoreError`。
    pub(crate) fn new(
        client: redis::Client,
    ) -> Result<Self, crate::auth::sessions::SessionStoreError> {
        let mut budgets = [(0, 0); 5];
        use Tier::{Ai, Auth, Read, Transfer, Write};
        for tier in [Auth, Ai, Transfer, Write, Read] {
            let (name, limit, seconds) = tier.defaults();
            let setting = |suffix, default| {
                let key = format!("V2_RATE_LIMIT_{}_{suffix}", name.to_ascii_uppercase());
                match std::env::var(key) {
                    Ok(s) => s
                        .parse::<u32>()
                        .ok()
                        .filter(|n| *n > 0)
                        .ok_or(crate::auth::sessions::SessionStoreError),
                    Err(std::env::VarError::NotPresent) => Ok(default),
                    Err(_) => Err(crate::auth::sessions::SessionStoreError),
                }
            };
            budgets[tier as usize] = (
                setting("LIMIT", limit)?,
                setting("WINDOW_SECONDS", seconds)?,
            );
        }
        Ok(Self {
            client,
            manager: Arc::default(),
            budgets,
        })
    }
    /// 在 Redis 中为指定档位与客户端 IP 预占 1 个窗口配额。
    /// 整体受 2 秒超时保护；建连失败、执行出错或超时均返回 `None`，由调用方按路由策略决定降级或拒绝。
    async fn reserve(&self, tier: Tier, ip: &str) -> Option<(bool, u32, u64)> {
        let (limit, seconds) = self.budgets[tier as usize];
        let key = format!("neko:v2:admission:1:{}:{ip}", tier.defaults().0);
        tokio::time::timeout(Duration::from_secs(2), async {
            let mut manager = self
                .manager
                .get_or_try_init(|| self.client.get_connection_manager())
                .await?
                .clone();
            redis::cmd("EVAL")
                .arg(WINDOW)
                .arg(1)
                .arg(key)
                .arg(limit)
                .arg(u64::from(seconds) * 1000)
                .query_async::<(bool, u32, u64)>(&mut manager)
                .await
        })
        .await
        .ok()?
        .ok()
    }
}

/// 分级准入限流 Axum 中间件入口。
/// 依据路由模板分类后向 Redis 申请配额，统一注入 `ratelimit-*` 响应头，并在超限时短路返回 429 响应。
pub(crate) async fn admit(request: Request<Body>, next: Next) -> Response {
    let template = request
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str);
    // 识别高成本 AI 受保护端点：当限流组件不可用或 Redis 超时时必须 fail-closed 拒绝，防止成本失控。
    let protected_candidate = match (request.method(), template) {
        (&Method::POST, Some(crate::ai::translation::PATH)) => Some(crate::ai::translation::PATH),
        (&Method::POST, Some(crate::ai::post_summary::PATH)) => Some(crate::ai::post_summary::PATH),
        (&Method::POST, Some(crate::ai::channel_digest::PATH)) => {
            Some(crate::ai::channel_digest::PATH)
        }
        _ => None,
    };
    // 这些路由在 429 响应体 `url` 字段中输出路由模板而非真实路径，避免在错误体中回显敏感动态 ID。
    let rejection_template = protected_candidate.or(match template {
        Some(crate::ai::group_docs::COLLECTION) => Some(crate::ai::group_docs::COLLECTION),
        Some(crate::ai::group_docs::ITEM) => Some(crate::ai::group_docs::ITEM),
        _ => None,
    });
    let tier = template.and_then(|path| Tier::classify(request.method(), path));
    let Some((tier, store)) = tier.zip(request.extensions().get::<Admission>()) else {
        // 若未挂载 Admission（例如单测或退化环境）但命中受保护 AI 路由，仍执行 fail-closed。
        if let Some(path) = protected_candidate {
            return crate::ai::translation::http_error_at(
                path,
                crate::ai::translation::unavailable(),
            );
        }
        return next.run(request).await;
    };
    let limit = store.budgets[tier as usize].0;
    let ip = crate::auth::login::client_ip(request.headers(), request.extensions());
    let Some((admitted, remaining, ttl)) = store.reserve(tier, &ip).await else {
        // Redis 不可用或 2 秒超时：受保护 AI 路由 fail-closed，其余常规路由 fail-open 放行。
        if let Some(path) = protected_candidate {
            return crate::ai::translation::http_error_at(
                path,
                crate::ai::translation::unavailable(),
            );
        }
        return next.run(request).await;
    };
    let mut response = if admitted {
        next.run(request).await
    } else {
        match rejection_template {
            Some(path) => rejection(request.method(), path),
            None => rejection(request.method(), request.uri().path()),
        }
    };
    budget_headers(&mut response, admitted, limit, remaining, ttl);
    response
}

/// 向响应写入标准配额提示头（`ratelimit-limit`/`remaining`/`reset`），被限流时额外附加 `retry-after`。
fn budget_headers(response: &mut Response, admitted: bool, limit: u32, remaining: u32, ttl: u64) {
    // 将剩余毫秒向上取整为秒且至少为 1 秒，避免客户端在窗口临近结束时立刻高频重试。
    let delay = ttl.div_ceil(1000).max(1);
    let headers = response.headers_mut();
    headers.insert("ratelimit-limit", limit.into());
    headers.insert("ratelimit-remaining", remaining.into());
    headers.insert("ratelimit-reset", delay.into());
    if !admitted {
        headers.insert("retry-after", delay.into());
    }
}

/// 构造 HTTP 429 Too Many Requests 拒绝响应（业务码 42901）。
/// 对 `HEAD` 请求仅返回空体状态码；其余方法输出兼容前端 Nuxt 错误封装与 API v2 错误信封的 JSON 结构。
fn rejection(method: &Method, path: &str) -> Response {
    let status = StatusCode::TOO_MANY_REQUESTS;
    let message = "请求过于频繁，请稍后再试";
    if method == Method::HEAD {
        return status.into_response();
    }
    let body = serde_json::json!({
        "error": true,
        "url": path,
        "statusCode": status.as_u16(),
        "statusMessage": "Too Many Requests",
        "message": message,
        "data": ApiError::new(status, 42901, message).body()
    });
    (status, Json(body)).into_response()
}

#[cfg(test)]
#[path = "admission_tests.rs"]
mod tests;
