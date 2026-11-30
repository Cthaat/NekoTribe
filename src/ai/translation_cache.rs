use std::{sync::Arc, time::Duration};

use hmac::{Hmac, Mac};
use redis::aio::ConnectionManager;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use tokio::sync::OnceCell;

use super::{translation_binding::valid_namespace, translation_links};
use crate::auth::login::js_trim;

const DOMAIN: &str = "neko-ai-translation-v1";
const PREFIX: &str = "neko:ai:translate:v1:";
const TEMPLATE_VERSION: &str = "1";
const TTL_SECONDS: u32 = 120;
pub(super) const MAX_OUTPUT_BYTES: usize = 16384;
const MAX_CACHE_JSON: usize = MAX_OUTPUT_BYTES * 6 + 32;

#[derive(Clone)]
pub(super) struct Cache {
    client: redis::Client,
    manager: Arc<OnceCell<ConnectionManager>>,
    secret: [u8; 32],
    generation: String,
    deployment: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Entry<'a> {
    version: u8,
    text: std::borrow::Cow<'a, str>,
}

pub(super) fn valid_output(text: &str) -> bool {
    text.len() <= MAX_OUTPUT_BYTES && !js_trim(text).is_empty()
}

fn valid_generation(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 15
        && !value.starts_with('0')
        && value.bytes().all(|b| b.is_ascii_digit())
}

impl Cache {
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

    pub async fn get(&self, key: &str, original: &str) -> Option<String> {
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
