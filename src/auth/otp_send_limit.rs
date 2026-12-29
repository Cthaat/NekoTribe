use crate::config::env::RedisConfig;
use sha2::{Digest, Sha256};
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

#[derive(Debug, Clone, Copy)]
pub struct LimitUnavailable;

pub type ReserveFuture<'a> =
    Pin<Box<dyn Future<Output = Result<u64, LimitUnavailable>> + Send + 'a>>;

pub trait OtpSendLimiter: Send + Sync {
    fn reserve<'a>(&'a self, account: &'a str) -> ReserveFuture<'a>;

    // A mail-only limiter cannot safely admit SMS.
    fn reserve_sms_day<'a>(&'a self, _phone: &'a str) -> ReserveFuture<'a> {
        Box::pin(async { Err(LimitUnavailable) })
    }
}

#[derive(Clone)]
pub struct OtpSendLimit(pub Arc<dyn OtpSendLimiter>);

pub struct RedisOtpSendLimiter(pub(super) redis::Client);

impl RedisOtpSendLimiter {
    pub fn new(config: &RedisConfig) -> Result<Self, LimitUnavailable> {
        redis::Client::open(config.connection_url())
            .map(Self)
            .map_err(|_| LimitUnavailable)
    }
}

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

pub fn otp_send_keys(account: &str) -> [String; 2] {
    let hashed = Sha256::digest(account.to_ascii_lowercase().as_bytes());
    let prefix = format!("neko:auth:otp-send:v1:{{{}}}", hex::encode(hashed));
    [format!("{prefix}:cooldown"), format!("{prefix}:window")]
}

// Same fixed window and key as the Go SMS sender. Keep this separate from
// the two hash-tagged OTP keys so no Lua invocation crosses Redis slots.
const SMS_DAY: &str = "local ttl = redis.call('PTTL', KEYS[1])
if ttl == -2 then
  redis.call('SET', KEYS[1], '1', 'EX', 86400)
  return 0
end
local count = tonumber(redis.call('GET', KEYS[1]))
if ttl < 0 or ttl > 86400000 or not count or count < 1 or count ~= math.floor(count) then
  return redis.error_reply('invalid SMS daily quota')
end
if count >= 10 then return math.max(1, math.ceil(ttl / 1000)) end
redis.call('INCR', KEYS[1])
return 0";

fn sms_day_key(phone: &str) -> String {
    format!(
        "neko:auth:sms-day:v1:{}",
        hex::encode(Sha256::digest(phone.as_bytes()))
    )
}

pub(super) async fn reserve_send(
    limiter: &dyn OtpSendLimiter,
    destination: &str,
    sms: bool,
) -> Result<u64, LimitUnavailable> {
    let retry = limiter.reserve(destination).await?;
    if retry > 3600 {
        return Err(LimitUnavailable);
    }
    if retry != 0 || !sms {
        return Ok(retry);
    }
    let retry = limiter.reserve_sms_day(destination).await?;
    if retry > 86400 {
        return Err(LimitUnavailable);
    }
    Ok(retry)
}

impl OtpSendLimiter for RedisOtpSendLimiter {
    fn reserve_sms_day<'a>(&'a self, phone: &'a str) -> ReserveFuture<'a> {
        Box::pin(async move {
            tokio::time::timeout(Duration::from_secs(2), async {
                let mut connection = self.0.get_multiplexed_async_connection().await?;
                redis::cmd("EVAL")
                    .arg(SMS_DAY)
                    .arg(1)
                    .arg(sms_day_key(phone))
                    .query_async::<u64>(&mut connection)
                    .await
            })
            .await
            .map_err(|_| LimitUnavailable)?
            .map_err(|_| LimitUnavailable)
        })
    }

    fn reserve<'a>(&'a self, account: &'a str) -> ReserveFuture<'a> {
        Box::pin(async move {
            let [cooldown, window] = otp_send_keys(account);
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
            if !(0..=3600).contains(&retry) {
                return Err(LimitUnavailable);
            }
            Ok(retry as u64)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Limits(u64, Option<u64>);
    impl OtpSendLimiter for Limits {
        fn reserve<'a>(&'a self, _: &'a str) -> ReserveFuture<'a> {
            Box::pin(async move { Ok(self.0) })
        }
        fn reserve_sms_day<'a>(&'a self, _: &'a str) -> ReserveFuture<'a> {
            Box::pin(async move { Ok(self.1.expect("unexpected daily charge")) })
        }
    }

    #[tokio::test]
    async fn cooldown_precedes_sms_daily_charge_and_mail_skips_it() {
        let phone = "+8613800005678";
        assert_eq!(
            reserve_send(&Limits(60, None), phone, true).await.unwrap(),
            60
        );
        assert_eq!(
            reserve_send(&Limits(0, None), "email", false)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            reserve_send(&Limits(0, Some(86400)), phone, true)
                .await
                .unwrap(),
            86400
        );
        assert!(reserve_send(&Limits(0, Some(86401)), phone, true)
            .await
            .is_err());
        assert!(!sms_day_key(phone).contains(phone));
    }

    #[test]
    fn otp_send_quota_key_matches_other_backends() {
        let prefix = "neko:auth:otp-send:v1:{2ecd29ed8b5e3975d29c00aa4d3a2553bfc46f2391fc39355c23719f8c5314a9}";
        assert_eq!(
            otp_send_keys("Example@Example.Test"),
            [format!("{prefix}:cooldown"), format!("{prefix}:window")]
        );
    }
}
