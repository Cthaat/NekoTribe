use std::{net::IpAddr, path::PathBuf, sync::Arc};

use serde::Deserialize;
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};

use super::{
    model_config::{ModelRouter, SelectionSnapshot},
    model_source::read_utf8,
    transport::{CredentialResolver, Transport, TransportError},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Approval {
    schema_version: u32,
    purpose: String,
    data_class: String,
    approved: bool,
    approval_generation: u64,
    #[serde(default)]
    binding_generation: Option<String>,
    model_profile: String,
    model_configuration: Box<RawValue>,
}

#[derive(Clone)]
pub(super) struct BindingFile(PathBuf);

pub(super) struct Binding {
    pub selection: SelectionSnapshot,
    pub generation: Option<String>,
    digest: [u8; 32],
    token: Option<Arc<str>>,
}

pub(super) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B23_TRANSLATE").as_deref() == Ok("1")
}

pub(super) fn valid_namespace(value: &str) -> bool {
    value.len() <= 64
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

impl BindingFile {
    pub fn from_env() -> Option<Self> {
        let path = PathBuf::from(std::env::var_os("NEKOTRIBE_B23_TRANSLATE_APPROVAL_FILE")?);
        path.is_absolute().then_some(Self(path))
    }

    pub async fn current(&self) -> Option<Binding> {
        let path = self.0.clone();
        tokio::task::spawn_blocking(move || {
            let raw = read_utf8(&path).ok()?;
            let approval: Approval = serde_json::from_str(&raw).ok()?;
            if approval.schema_version != 1
                || !approval.approved
                || approval.purpose != "translation"
                || approval.data_class != "caller-submitted-text"
                || !(1..=999_999_999_999_999).contains(&approval.approval_generation)
            {
                return None;
            }
            let selection = ModelRouter::from_json(approval.model_configuration.get())
                .ok()?
                .select_translation(&approval.model_profile)
                .ok()?;
            let url = reqwest::Url::parse(&selection.base_url).ok()?;
            let loopback = url.host_str().is_some_and(|host| {
                host.trim_matches(['[', ']'])
                    .parse::<IpAddr>()
                    .is_ok_and(|address| address.is_loopback())
            });
            if url.scheme() != "https"
                && !(url.scheme() == "http" && loopback && selection.api_key_env.is_none())
            {
                return None;
            }
            let token = match &selection.api_key_env {
                Some(name) => {
                    let value = std::env::var(name).ok()?;
                    if value.is_empty() || !value.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
                        return None;
                    }
                    Some(value.into())
                }
                None => None,
            };
            Some(Binding {
                selection,
                generation: approval.binding_generation.filter(|v| valid_namespace(v)),
                digest: Sha256::digest(raw.as_bytes()).into(),
                token,
            })
        })
        .await
        .ok()?
    }

    pub async fn remains_current(&self, selected: &Binding) -> bool {
        self.current().await.is_some_and(|current| {
            selected.digest == current.digest && selected.token == current.token
        })
    }
}

impl Binding {
    pub fn transport(&self) -> Result<Transport, TransportError> {
        let resolver: Option<CredentialResolver> = self.token.as_ref().map(|token| {
            let token = Arc::clone(token);
            let reference = self.selection.api_key_env.clone();
            let resolve: CredentialResolver = Arc::new(move |name| {
                if reference.as_deref() != Some(name) {
                    return Err(TransportError("MISSING_CREDENTIAL"));
                }
                Ok(token.to_string())
            });
            resolve
        });
        Transport::new_direct(resolver)
    }
}
