// OTP 验证码发送限流模块：提供跨后端一致的限流抽象与 Redis Lua 原子实现。
// 核心策略：按“60 秒发送冷却 + 3600 秒内最多 5 次”双窗口控制单账号发信频次；
// 通过同一 hash tag 绑定双 Key 并在 Redis 端用单次 EVAL 原子校验与计数，防止并发绕过。
// 任何 Redis 超时、连接异常或非法状态均收敛为 `LimitUnavailable`，由上游拒绝发信。
use crate::config::env::RedisConfig;
use sha2::{Digest, Sha256};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

/// 限流后端不可用或返回异常状态时抛出的轻量级错误标记。
#[derive(Debug, Clone, Copy)]
pub struct LimitUnavailable;

/// 预占 OTP 发送额度的异步 Future 类型；成功时返回需等待的重试秒数（`0` 表示允许发送）。
pub type ReserveFuture<'a> =
    Pin<Box<dyn Future<Output = Result<u64, LimitUnavailable>> + Send + 'a>>;

/// OTP 发送限流器抽象，便于在 HTTP 处理器与单元测试中注入不同后端实现。
pub trait OtpSendLimiter: Send + Sync {
    /// 尝试为目标账号预占一次发送配额；返回 `Ok(0)` 表示放行，`Ok(n)` 表示需等待 `n` 秒。
    fn reserve<'a>(&'a self, account: &'a str) -> ReserveFuture<'a>;
}

/// 挂载到 Axum Router 的限流器共享扩展包装类型。
#[derive(Clone)]
pub struct OtpSendLimit(pub Arc<dyn OtpSendLimiter>);

/// 基于 Redis 连接客户端实现的生产环境 OTP 发送限流器。
pub struct RedisOtpSendLimiter(pub(super) redis::Client);

impl RedisOtpSendLimiter {
    /// 根据 `RedisConfig` 初始化 Redis 客户端，URL 无效或建连准备失败时返回 `LimitUnavailable`。
    pub fn new(config: &RedisConfig) -> Result<Self, LimitUnavailable> {
        redis::Client::open(config.connection_url())
            .map(Self)
            .map_err(|_| LimitUnavailable)
    }
}

/// Redis 服务端原子限流 Lua 脚本：
/// - `KEYS[1]` 为 60 秒冷却锁，`KEYS[2]` 为 3600 秒计数窗口（上限 5 次）；
/// - 若任一键缺失 TTL（`-1`）或计数非法，则返回错误由调用方按故障处理；
/// - 处于冷却期或窗口配额已满时返回向上取整的剩余等待秒数，否则原子递增计数并刷新 60 秒冷却。
const OTP_SEND_LIMIT_LUA: &str = "local cooldown = redis.call('PTTL', KEYS[1])
local window = redis.call('PTTL', KEYS[2])
local count = tonumber(redis.call('GET', KEYS[2]) or '0')
if cooldown == -1 or window == -1 or not count or count < 0 or count > 5 or count ~= math.floor(count) then
  return redis.error_reply('invalid OTP rate limit state')
end
local retry = cooldown
if count >= 5 then
  retry = math.max(retry, window)
end
if retry >= 0 then
  return math.max(1, math.ceil(retry / 1000))
end
if window == -2 then
  redis.call('SET', KEYS[2], '1', 'EX', 3600)
else
  redis.call('INCR', KEYS[2])
end
redis.call('SET', KEYS[1], '1', 'EX', 60)
return 0";

/// 根据账号生成 `[cooldown_key, window_key]`。
/// 先将账号转为 ASCII 小写再做 SHA-256 摘要，并包裹在 `{...}` 中作为 Redis Cluster hash tag，
/// 确保双 Key 落在同一哈希槽且与其他后端（如 Nuxt）共享同一限流配额空间。
pub fn otp_send_keys(account: &str) -> [String; 2] {
    let hashed = Sha256::digest(account.to_ascii_lowercase().as_bytes());
    let prefix = format!("neko:auth:otp-send:v1:{{{}}}", hex::encode(hashed));
    [format!("{prefix}:cooldown"), format!("{prefix}:window")]
}

impl OtpSendLimiter for RedisOtpSendLimiter {
    fn reserve<'a>(&'a self, account: &'a str) -> ReserveFuture<'a> {
        Box::pin(async move {
            let [cooldown, window] = otp_send_keys(account);
            // 施加 2 秒硬超时，避免 Redis 抖动拖垮认证接口；通过单次 EVAL 保证双 Key 操作原子性。
            let retry = tokio::time::timeout(Duration::from_secs(2), async {
                let mut connection = self.0.get_multiplexed_async_connection().await?;
                redis::cmd("EVAL")
                    .arg(OTP_SEND_LIMIT_LUA)
                    .arg(2)
                    .arg(cooldown)
                    .arg(window)
                    .query_async::<i64>(&mut connection)
                    .await
            })
            .await
            .map_err(|_| LimitUnavailable)?
            .map_err(|_| LimitUnavailable)?;
            // 防御性边界校验：合法等待秒数必定落在 [0, 3600] 区间，异常值视为限流状态受损。
            if !(0..=3600).contains(&retry) {
                return Err(LimitUnavailable);
            }
            Ok(retry as u64)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::otp_send_keys;

    // 锁定跨后端（Nuxt / Rust 等）共享的 Redis Key 命名与大小写归一化哈希规则。
    #[test]
    fn otp_send_quota_key_matches_other_backends() {
        let prefix = "neko:auth:otp-send:v1:{2ecd29ed8b5e3975d29c00aa4d3a2553bfc46f2391fc39355c23719f8c5314a9}";
        assert_eq!(
            otp_send_keys("Example@Example.Test"),
            [format!("{prefix}:cooldown"), format!("{prefix}:window")]
        );
    }
}
