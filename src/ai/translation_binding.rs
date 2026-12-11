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
    #[serde(default)]
    data_categories: Vec<String>,
    approved: bool,
    approval_generation: u64,
    #[serde(default)]
    group_ids: Vec<i64>,
    #[serde(default)]
    binding_generation: Option<String>,
    model_profile: String,
    model_configuration: Box<RawValue>,
}

#[derive(Clone)]
pub(super) struct BindingFile(PathBuf, Purpose);

#[derive(Clone, Copy)]
enum Purpose {
    Translation,
    PostSummary,
    ChannelDigest,
    GroupKnowledge,
}

impl Purpose {
    fn name(self) -> &'static str {
        match self {
            Self::Translation => "translation",
            Self::PostSummary => "post_summary",
            Self::ChannelDigest => "channel_digest",
            Self::GroupKnowledge => "group_knowledge_generation",
        }
    }

    fn authorizes(self, class: &str) -> Option<bool> {
        match (self, class) {
            (Self::Translation, "caller-submitted-text")
            | (Self::PostSummary, "public-post-and-comments")
            | (Self::ChannelDigest, "channel-message-text")
            | (Self::GroupKnowledge, "group-knowledge-doc-text") => Some(false),
            (Self::PostSummary, "ordinary-post-and-comments") => Some(true),
            _ => None,
        }
    }
}

#[derive(Clone)]
pub(super) struct Binding {
    pub selection: SelectionSnapshot,
    pub allow_restricted: bool,
    group_ids: Vec<i64>,
    pub generation: Option<String>,
    knowledge_kinds: Vec<&'static str>,
    digest: [u8; 32],
    token: Option<Arc<str>>,
}

pub(super) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B23_TRANSLATE").as_deref() != Ok("0")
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
        Self::open(
            "NEKOTRIBE_B23_TRANSLATE_APPROVAL_FILE",
            Purpose::Translation,
        )
    }

    pub fn for_post_summary() -> Option<Self> {
        Self::open(
            "NEKOTRIBE_B23_POST_SUMMARY_APPROVAL_FILE",
            Purpose::PostSummary,
        )
    }

    pub fn for_channel_digest() -> Option<Self> {
        Self::open(
            "NEKOTRIBE_B23_CHANNEL_DIGEST_APPROVAL_FILE",
            Purpose::ChannelDigest,
        )
    }

    pub fn for_group_knowledge() -> Option<Self> {
        Self::open("NEKOTRIBE_B23_GROUP_DOC_GENERATION_APPROVAL_FILE", Purpose::GroupKnowledge)
    }

    fn open(variable: &str, purpose: Purpose) -> Option<Self> {
        let path = PathBuf::from(std::env::var_os(variable)?);
        path.is_absolute().then_some(Self(path, purpose))
    }

    pub async fn current(&self) -> Option<Binding> {
        let file = self.clone();
        tokio::task::spawn_blocking(move || file.current_blocking())
            .await
            .ok()?
    }

    fn current_blocking(&self) -> Option<Binding> {
        let raw = read_utf8(&self.0).ok()?;
        let approval: Approval = serde_json::from_str(&raw).ok()?;
        if approval.schema_version != 1
            || !approval.approved
            || approval.purpose != self.1.name()
            || !(1..=999_999_999_999_999).contains(&approval.approval_generation)
        {
            return None;
        }
        let allow_restricted = self.1.authorizes(&approval.data_class)?;
        let knowledge_kinds = if matches!(self.1, Purpose::GroupKnowledge) {
            let mut kinds = vec![super::knowledge_document::KIND];
            let mut categories = std::collections::HashSet::new();
            for category in &approval.data_categories {
                if !categories.insert(category.as_str()) {
                    return None;
                }
                match category.as_str() {
                    "group-knowledge-document" => {}
                    "group-post" => kinds.push("group_post"),
                    "group-comment" => kinds.push("group_comment"),
                    _ => return None,
                }
            }
            if !categories.is_empty() && !categories.contains("group-knowledge-document") {
                return None;
            }
            kinds
        } else {
            if !approval.data_categories.is_empty() {
                return None;
            }
            Vec::new()
        };
        let generation = approval.binding_generation.filter(|v| valid_namespace(v));
        if !matches!(self.1, Purpose::Translation) && generation.is_none() {
            return None;
        }
        if matches!(self.1, Purpose::ChannelDigest | Purpose::GroupKnowledge) {
            if approval.group_ids.is_empty()
                || approval
                    .group_ids
                    .iter()
                    .any(|id| !(1..=999_999_999_999_999).contains(id))
            {
                return None;
            }
        } else if !approval.group_ids.is_empty() {
            return None;
        }
        let role = if matches!(self.1, Purpose::GroupKnowledge) { "knowledge" } else { self.1.name() };
        let selection = ModelRouter::from_json(approval.model_configuration.get())
            .ok()?
            .select_candidate(role, &approval.model_profile)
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
            allow_restricted,
            group_ids: approval.group_ids,
            generation,
            knowledge_kinds,
            digest: Sha256::digest(raw.as_bytes()).into(),
            token,
        })
    }

    pub fn remains_current_blocking(&self, selected: &Binding) -> bool {
        self.current_blocking()
            .is_some_and(|current| selected.same_approval(&current))
    }

    pub async fn remains_current(&self, selected: &Binding) -> bool {
        self.current()
            .await
            .is_some_and(|current| selected.same_approval(&current))
    }
}

impl Binding {
    pub fn allows_group(&self, group_id: i64) -> bool {
        self.group_ids.contains(&group_id)
    }

    pub fn knowledge_kinds(&self) -> &[&'static str] {
        &self.knowledge_kinds
    }

    fn same_approval(&self, other: &Self) -> bool {
        self.digest == other.digest && self.token == other.token
    }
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
