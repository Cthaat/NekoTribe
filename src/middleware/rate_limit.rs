use axum::{
    body::Body,
    extract::MatchedPath,
    http::{Method, Request, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use redis::aio::ConnectionManager;
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::sync::OnceCell;

use crate::httpx::errors::ApiError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tier {
    Auth,
    Ai,
    Transfer,
    Write,
    Read,
}

impl Tier {
    fn defaults(self) -> (&'static str, u32, u32) {
        match self {
            Self::Auth => ("auth", 10, 60),
            Self::Ai => ("ai", 10, 60),
            Self::Transfer => ("transfer", 10, 60),
            Self::Write => ("write", 40, 10),
            Self::Read => ("read", 100, 10),
        }
    }

    fn fail_closed(self) -> bool {
        matches!(self, Self::Auth | Self::Ai)
    }

    fn classify(method: &Method, template: &str) -> Option<Self> {
        let path = template
            .split('?')
            .next()?
            .strip_prefix("/api/v2/")?
            .trim_end_matches('/');
        // Both a MatchedPath placeholder and an actual ID occupy exactly one segment.
        let single_id = |prefix: &str, suffix: &str| {
            path.strip_prefix(prefix)
                .and_then(|rest| rest.strip_suffix(suffix))
                .is_some_and(|id| !id.is_empty() && !id.contains('/'))
        };
        if method == Method::OPTIONS
            || path == "integrations/sentiment-flow"
            || path.starts_with("integrations/sentiment-flow/")
        {
            return None;
        }
        let sessions = path == "auth/sessions" || path.starts_with("auth/sessions/");
        let auth_exception = (sessions && matches!(*method, Method::GET | Method::DELETE))
            || (path == "auth/tokens/current" && method == Method::DELETE);
        Some(match (method.as_str(), path) {
            (_, p) if (p == "auth" || p.starts_with("auth/")) && !auth_exception => Self::Auth,
            ("PATCH", "users/me/email")
            | ("DELETE", "users/me/two-factor")
            | ("POST", "users/me/two-factor/setup" | "users/me/two-factor/confirm") => Self::Auth,
            ("POST", "ai/media/describe" | "ai/translate" | "users/me/ai-provider/test") => {
                Self::Ai
            }
            ("POST", _)
                if single_id("ai/posts/", "/summarize")
                    || single_id("ai/chat/channels/", "/digest")
                    || [
                        "/generate",
                        "/knowledge-generate",
                        "/group-generate",
                        "/moderation-generate",
                    ]
                    .iter()
                    .any(|suffix| single_id("ai/conversations/", suffix)) =>
            {
                Self::Ai
            }
            ("GET", "users/me/export")
            | ("POST", "media" | "media/private" | "media/uploads/init")
            | ("PUT", "users/me/avatar") => Self::Transfer,
            ("POST", _) if single_id("media/uploads/", "/complete") => Self::Transfer,
            ("GET" | "HEAD", _) => Self::Read,
            _ => Self::Write,
        })
    }
}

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

#[derive(Clone)]
pub(crate) struct Admission {
    client: redis::Client,
    manager: Arc<OnceCell<ConnectionManager>>,
    budgets: [(u32, u32); 5],
}

impl Admission {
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
    async fn reserve(&self, tier: Tier, ip: &str) -> Option<Reservation> {
        let (limit, seconds) = self.budgets[tier as usize];
        let key = format!("neko:v2:admission:1:{}:{ip}", tier.defaults().0);
        let (allowed, remaining, ttl) = tokio::time::timeout(Duration::from_secs(2), async {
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
                .query_async::<(i64, i64, i64)>(&mut manager)
                .await
        })
        .await
        .ok()?
        .ok()?;
        Self::decode_reply(limit, allowed, remaining, ttl)
    }

    fn decode_reply(limit: u32, allowed: i64, remaining: i64, ttl: i64) -> Option<Reservation> {
        let remaining = u32::try_from(remaining).ok()?;
        let ttl = u64::try_from(ttl).ok()?;
        let admitted = match allowed {
            0 if remaining == 0 => false,
            1 if remaining < limit => true,
            _ => return None,
        };
        Some(Reservation {
            admitted,
            remaining,
            ttl,
        })
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Reservation {
    pub(crate) admitted: bool,
    pub(crate) remaining: u32,
    pub(crate) ttl: u64,
}

pub(crate) async fn admit(request: Request<Body>, next: Next) -> Response {
    let template = request
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str);
    let Some(tier) = template.and_then(|path| Tier::classify(request.method(), path)) else {
        return next.run(request).await;
    };
    let store = request.extensions().get::<Admission>();
    let limit = store.map_or_else(|| tier.defaults().1, |store| store.budgets[tier as usize].0);
    #[cfg(test)]
    let fixture = request.extensions().get::<Reservation>().copied();
    #[cfg(not(test))]
    let fixture: Option<Reservation> = None;
    // Only create the borrowing future in the arm that consumes it.
    let result = match (fixture, store) {
        (Some(value), _) => Some(value),
        (None, Some(store)) => {
            let ip = crate::auth::login::client_ip(request.headers(), request.extensions());
            store.reserve(tier, &ip).await
        }
        (None, None) => None,
    };
    let Some(Reservation {
        admitted,
        remaining,
        ttl,
    }) = result
    else {
        let name = tier.defaults().0;
        crate::observability::metrics().cache(crate::observability::CacheResult::Degraded);
        static FAILURES: [AtomicU64; 5] = [const { AtomicU64::new(0) }; 5];
        let count = FAILURES[tier as usize]
            .fetch_add(1, Ordering::Relaxed)
            .saturating_add(1);
        let action = if tier.fail_closed() {
            "fail-closed"
        } else {
            "fail-open"
        };
        tracing::warn!(
            event = "admission.redis_unavailable",
            tier = name,
            action,
            count
        );
        if tier.fail_closed() {
            let mut response = admission_error(
                request.method(),
                template.unwrap_or("/api/v2"),
                StatusCode::SERVICE_UNAVAILABLE,
                50301,
                "服务暂不可用，请稍后重试",
            );
            response.headers_mut().insert("retry-after", 1u32.into());
            return response;
        }
        return next.run(request).await;
    };
    let mut response = if admitted {
        next.run(request).await
    } else {
        let path = match template {
            Some(
                path @ (crate::ai::translation::PATH
                | crate::ai::post_summary::PATH
                | crate::ai::channel_digest::PATH
                | crate::ai::group_docs::COLLECTION
                | crate::ai::group_docs::ITEM),
            ) => path,
            _ => request.uri().path(),
        };
        rejection(request.method(), path)
    };
    budget_headers(&mut response, admitted, limit, remaining, ttl);
    response
}

fn budget_headers(response: &mut Response, admitted: bool, limit: u32, remaining: u32, ttl: u64) {
    let delay = ttl.div_ceil(1000).max(1);
    let headers = response.headers_mut();
    headers.insert("ratelimit-limit", limit.into());
    headers.insert("ratelimit-remaining", remaining.into());
    headers.insert("ratelimit-reset", delay.into());
    if !admitted {
        headers.insert("retry-after", delay.into());
    }
}

fn rejection(method: &Method, path: &str) -> Response {
    admission_error(
        method,
        path,
        StatusCode::TOO_MANY_REQUESTS,
        42901,
        "请求过于频繁，请稍后再试",
    )
}

fn admission_error(
    method: &Method,
    path: &str,
    status: StatusCode,
    code: i32,
    message: &'static str,
) -> Response {
    if method == Method::HEAD {
        return status.into_response();
    }
    let body = serde_json::json!({
        "error": true,
        "url": path,
        "statusCode": status.as_u16(),
        "statusMessage": status.canonical_reason().unwrap_or("Error"),
        "message": message,
        "data": ApiError::new(status, code, message).body()
    });
    (status, Json(body)).into_response()
}

#[cfg(test)]
#[path = "admission_tests.rs"]
mod tests;
