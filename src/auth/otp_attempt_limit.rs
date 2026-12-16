// 文件职责：基于 Redis 原子 Lua 脚本限制单个 OTP `verification_id` 的校验尝试次数，防御 6 位数字验证码暴力枚举。
// 核心流程：require_otp_attempt() 提取限流扩展 -> reserve_attempt() 对 verification_id 取 SHA-256 构造 Redis 键 -> 2 秒超时内执行 Lua 原子计数（1 小时窗口最多 5 次）-> 超限返回 429，限流后端故障时 fail-closed 返回 503。
// 上下游交互：上游由 otp::verify_otp 等 OTP 校验端点调用；下游复用 otp_send_limit::RedisOtpSendLimiter 持有的 Redis 连接池。
// 关键不变量：单个 verification_id 最多允许 5 次校验；若 Redis 中的键缺失 TTL 或计数值越界/损坏，脚本主动返回错误触发 503 而非放行。
use crate::{
    auth::otp_send_limit::{LimitUnavailable, RedisOtpSendLimiter},
    httpx::errors::ApiError,
};
use axum::{extract::Extension, http::StatusCode};
use sha2::{Digest, Sha256};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

/// OTP 尝试限流异步结果类型别名：`Ok(true)` 表示扣减成功放行，`Ok(false)` 表示次数已耗尽。
pub type AttemptFuture<'a> =
    Pin<Box<dyn Future<Output = Result<bool, LimitUnavailable>> + Send + 'a>>;

/// OTP 校验尝试次数限流器抽象接口。
pub trait OtpAttemptLimiter: Send + Sync {
    /// 为指定 `verification_id` 预占一次校验尝试配额。
    fn reserve_attempt<'a>(&'a self, verification_id: &'a str) -> AttemptFuture<'a>;
}

/// 注入到 Axum 路由扩展中的共享 OTP 尝试限流句柄。
#[derive(Clone)]
pub struct OtpAttemptLimit(pub Arc<dyn OtpAttemptLimiter>);

/// 原子检查并递增尝试次数的 Redis Lua 脚本：
/// - 键不存在（`PTTL == -2`）时初始化为 `1` 并设置 3600 秒过期；
/// - 键存在时强制校验 TTL 有效且计数为 `1..=5` 整数，否则视为状态损坏并报错；
/// - 已达 5 次返回 `0` 拒绝，否则 `INCR` 并返回 `1` 放行。
const OTP_ATTEMPT_LIMIT_LUA: &str = "local ttl = redis.call('PTTL', KEYS[1])
if ttl == -2 then
  redis.call('SET', KEYS[1], '1', 'EX', 3600)
  return 1
end
local count = tonumber(redis.call('GET', KEYS[1]))
if ttl < 0 or not count or count < 1 or count > 5 or count ~= math.floor(count) then
  return redis.error_reply('invalid OTP attempt limit state')
end
if count == 5 then return 0 end
redis.call('INCR', KEYS[1])
return 1";

/// 对 `verification_id` 计算 SHA-256 摘要并拼接版本化前缀，隔离 Redis 键空间并避免原始输入污染键名。
fn otp_attempt_key(verification_id: &str) -> String {
    let digest = Sha256::digest(verification_id.as_bytes());
    format!("neko:auth:otp-attempt:v1:{}", hex::encode(digest))
}

// 复用 RedisOtpSendLimiter 的 Redis 客户端实现单次 OTP 校验尝试限流。
impl OtpAttemptLimiter for RedisOtpSendLimiter {
    fn reserve_attempt<'a>(&'a self, verification_id: &'a str) -> AttemptFuture<'a> {
        Box::pin(async move {
            // 施加 2 秒超时上限，避免 Redis 抖动长时间挂起认证请求。
            let reserved = tokio::time::timeout(Duration::from_secs(2), async {
                let mut connection = self.0.get_multiplexed_async_connection().await?;
                redis::cmd("EVAL")
                    .arg(OTP_ATTEMPT_LIMIT_LUA)
                    .arg(1)
                    .arg(otp_attempt_key(verification_id))
                    .query_async::<i64>(&mut connection)
                    .await
            })
            .await
            .map_err(|_| LimitUnavailable)?
            .map_err(|_| LimitUnavailable)?;
            match reserved {
                0 => Ok(false),
                1 => Ok(true),
                // 非法返回值一律按限流后端不可用处理（fail-closed）。
                _ => Err(LimitUnavailable),
            }
        })
    }
}

/// 路由处理器调用的门禁辅助函数：扣除一次尝试配额；未注入或后端故障返回 503，配额耗尽返回 429。
pub(crate) async fn require_otp_attempt(
    limiter: Option<Extension<OtpAttemptLimit>>,
    verification_id: &str,
) -> Result<(), ApiError> {
    let unavailable = || {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    };
    let Extension(limiter) = limiter.ok_or_else(unavailable)?;
    if !limiter
        .0
        .reserve_attempt(verification_id)
        .await
        .map_err(|_| unavailable())?
    {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            42901,
            "验证码尝试次数已用完，请重新获取验证码",
        ));
    }
    Ok(())
}
