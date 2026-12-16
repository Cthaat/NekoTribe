// 基于 Redis 的 AI 翻译结果安全缓存模块：
// 使用长度前缀编码的 HMAC-SHA256 派生按部署、密钥代次、用户账号、配置修订与审批代次严格隔离的缓存键，
// 读路径使用 `GETRANGE` 限制读取字节上限并复核输出格式与链接白名单，写路径以 `SET NX EX` 尽力写入，
// 所有 Redis 操作均附带 1 秒超时保护，失败自动降级回源推理。
use std::{sync::Arc, time::Duration};

use hmac::{Hmac, Mac};
use redis::aio::ConnectionManager;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio::sync::OnceCell;

use super::{translation_binding::valid_namespace, translation_links};
use crate::auth::login::js_trim;

/// HMAC 域分隔标签，隔离翻译缓存与其他密钥派生场景。
const DOMAIN: &str = "neko-ai-translation-v1";
/// Redis 键固定命名空间前缀。
const PREFIX: &str = "neko:ai:translate:v1:";
/// 翻译系统提示模板版本号，模板变更时通过递增此值自然失效旧缓存。
const TEMPLATE_VERSION: &str = "1";
/// 缓存条目生存时间（秒）。
const TTL_SECONDS: u32 = 120;
/// 允许的单条 AI 输出最大字节数（16 KiB），亦被摘要输出校验复用。
pub(super) const MAX_OUTPUT_BYTES: usize = 16384;
/// 序列化为 JSON（最坏按 `\uXXXX` 6 倍膨胀）后允许读取的最大缓存字节数。
const MAX_CACHE_JSON: usize = MAX_OUTPUT_BYTES * 6 + 32;

/// 翻译结果 Redis 缓存客户端，内部懒初始化共享 `ConnectionManager`。
#[derive(Clone)]
pub(super) struct Cache {
    client: redis::Client,
    manager: Arc<OnceCell<ConnectionManager>>,
    secret: [u8; 32],
    generation: String,
    deployment: String,
}

/// 存入 Redis 的版本化译文封装结构，禁止未知字段以防篡改或错版本混读。
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry<'a> {
    version: u8,
    text: std::borrow::Cow<'a, str>,
}

/// 校验文本输出不超过 `MAX_OUTPUT_BYTES` 且按 JS 规则去除空白后非空。
pub(super) fn valid_output(text: &str) -> bool {
    text.len() <= MAX_OUTPUT_BYTES && !js_trim(text).is_empty()
}

/// 校验缓存密钥代次为无前导零的 1..=15 位纯十进制正整数。
fn valid_generation(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 15
        && !value.starts_with('0')
        && value.bytes().all(|b| b.is_ascii_digit())
}

impl Cache {
    /// 从环境变量加载 32 字节 hex 密钥、密钥代次与部署命名空间；任一配置缺失或非法则关闭缓存。
    pub fn from_env(client: redis::Client) -> Option<Self> {
        let mut secret = [0; 32];
        hex::decode_to_slice(
            std::env::var("NEKOTRIBE_B23_TRANSLATE_CACHE_KEY_HEX").ok()?,
            &mut secret,
        )
        .ok()?;
        let generation = std::env::var("NEKOTRIBE_B23_TRANSLATE_CACHE_KEY_GENERATION").ok()?;
        if !valid_generation(&generation) {
            return None;
        }
        let deployment = std::env::var("NEKOTRIBE_B23_TRANSLATE_CACHE_DEPLOYMENT").ok()?;
        if !valid_namespace(&deployment) {
            return None;
        }
        Some(Self {
            client,
            manager: Arc::default(),
            secret,
            generation,
            deployment,
        })
    }

    /// 基于当前用户账号、原文、语言对、模型配置修订号及审批绑定代次派生防碰撞缓存键。
    pub fn key(
        &self,
        account: u64,
        original: &str,
        source: &str,
        target: &str,
        configuration: u64,
        binding: &str,
    ) -> String {
        key(
            &self.secret,
            [
                DOMAIN,
                &self.generation,
                &self.deployment,
                &account.to_string(),
                original,
                source,
                target,
                TEMPLATE_VERSION,
                &configuration.to_string(),
                binding,
            ],
        )
    }

    /// 读取并验证缓存译文：通过 `GETRANGE` 截断上限防内存放大，并复核版本、非空上限及链接白名单。
    pub async fn get(&self, key: &str, original: &str) -> Option<String> {
        // 多读 1 字节边界（0..=MAX_CACHE_JSON），若返回长度超过上限则判定为异常膨胀值并丢弃
        let raw: Vec<u8> = self
            .run(redis::cmd("GETRANGE").arg(key).arg(0).arg(MAX_CACHE_JSON))
            .await?;
        if raw.len() > MAX_CACHE_JSON {
            return None;
        }
        let entry: Entry<'_> = serde_json::from_slice(&raw).ok()?;
        (entry.version == 1
            && valid_output(&entry.text)
            && translation_links::permits(original, &entry.text))
        .then(|| entry.text.into_owned())
    }

    /// 以 `SET NX EX` 尽力写入译文缓存（并发写入保留先到者，失败静默忽略）。
    pub async fn insert(&self, key: &str, text: &str) {
        if let Ok(raw) = serde_json::to_vec(&Entry {
            version: 1,
            text: text.into(),
        }) {
            let _: Option<()> = self
                .run(
                    redis::cmd("SET")
                        .arg(key)
                        .arg(raw)
                        .arg("NX")
                        .arg("EX")
                        .arg(TTL_SECONDS),
                )
                .await;
        }
    }

    /// 在 1 秒硬超时内懒连接并执行单条 Redis 命令，超时或网络异常统一降级为 `None`。
    async fn run<T: redis::FromRedisValue>(&self, cmd: &redis::Cmd) -> Option<T> {
        tokio::time::timeout(Duration::from_secs(1), async {
            let mut connection = self
                .manager
                .get_or_try_init(|| self.client.get_connection_manager())
                .await?
                .clone();
            cmd.query_async::<Option<T>>(&mut connection).await
        })
        .await
        .ok()?
        .ok()?
    }
}

/// 将 10 个上下文域逐一以 4 字节大端长度前缀写入 HMAC-SHA256，防止字段拼接边界歧义。
fn key(secret: &[u8; 32], fields: [&str; 10]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC accepts 32-byte keys");
    for field in fields {
        let length = u32::try_from(field.len()).expect("bounded cache frame field");
        mac.update(&length.to_be_bytes());
        mac.update(field.as_bytes());
    }
    format!("{PREFIX}{}", hex::encode(mac.finalize().into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frozen_cache_vectors() {
        let mut secret = [0; 32];
        hex::decode_to_slice(
            "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
            &mut secret,
        )
        .unwrap();
        for (source, binding, digest) in [
            (
                "auto",
                "model-82",
                "fb4c069dd0b7c2f6e2b68bbca35ac2ae8ad260411412d980eab51da97986b6c8",
            ),
            (
                "en",
                "model-83",
                "b6d99d65270115d69810088a554287ab326235df7f3ddbe4f987711d480433c6",
            ),
        ] {
            let fields = [
                DOMAIN,
                "3",
                "fixture-lab",
                "42",
                "  caf\u{e9}\u{1f408}\n",
                source,
                "zh-Hans",
                TEMPLATE_VERSION,
                "1",
                binding,
            ];
            assert_eq!(key(&secret, fields), format!("{PREFIX}{digest}"));
        }
    }
}
