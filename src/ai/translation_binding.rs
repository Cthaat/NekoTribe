// 受控 AI 审批绑定文件（Approval Binding File）加载与一致性校验模块：
// 为翻译、帖子摘要、频道摘要和群组知识生成四类高管控场景读取运维审批 JSON 文件，
// 严格校验 schema 版本、审批开关、数据分级/群组白名单、模型路由快照、HTTPS/回环传输约束及凭据快照，
// 并以文件 SHA-256 摘要与凭据值支持运行期多阶段一致性复核（`remains_current`）。
use std::{net::IpAddr, path::PathBuf, sync::Arc};

use serde::Deserialize;
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};

use super::{
    model_config::{ModelRouter, SelectionSnapshot},
    model_source::read_utf8,
    transport::{CredentialResolver, Transport, TransportError},
};

/// 审批文件 JSON 反序列化结构（拒绝未知字段，确保审批契约严格演进）。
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

/// 指向运维审批文件的句柄，封装绝对路径与其对应的业务用途。
#[derive(Clone)]
pub(super) struct BindingFile(PathBuf, Purpose);

/// 支持审批绑定管控的四类 AI 业务用途。
#[derive(Clone, Copy)]
enum Purpose {
    Translation,
    PostSummary,
    ChannelDigest,
    GroupKnowledge,
}

impl Purpose {
    /// 返回审批 JSON 中约定的 `purpose` 字段标识名。
    fn name(self) -> &'static str {
        match self {
            Self::Translation => "translation",
            Self::PostSummary => "post_summary",
            Self::ChannelDigest => "channel_digest",
            Self::GroupKnowledge => "group_knowledge_generation",
        }
    }

    /// 校验该用途是否授权处理指定 `data_class`，并返回是否允许处理受限/普通非公开内容（`allow_restricted`）。
    fn authorizes(self, class: &str) -> Option<bool> {
        match (self, class) {
            (Self::Translation, "caller-submitted-text")
            | (Self::PostSummary, "public-post-and-comments")
            | (Self::ChannelDigest, "channel-message-text")
            | (Self::GroupKnowledge, "group-knowledge-doc-text") => Some(false),
            // 仅帖子摘要在审批显式声明 ordinary-post-and-comments 时放行普通可见内容
            (Self::PostSummary, "ordinary-post-and-comments") => Some(true),
            _ => None,
        }
    }
}

/// 已通过完整审批与安全校验的运行期绑定快照，用于执行模型推理和后续一致性复核。
#[derive(Clone)]
pub(super) struct Binding {
    pub selection: SelectionSnapshot,
    pub allow_restricted: bool,
    group_ids: Vec<i64>,
    pub generation: Option<String>,
    knowledge_kinds: Vec<&'static str>,
    /// 审批文件原始字节的 SHA-256 摘要，用于快速检测文件是否被编辑或轮换。
    digest: [u8; 32],
    /// 解析时从环境变量捕获的凭据快照，用于检测运行期密钥轮换并绑定到 `Transport`。
    token: Option<Arc<str>>,
}

/// 翻译接口总开关：除环境变量显式置 `"0"` 外默认开启。
pub(super) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B23_TRANSLATE").as_deref() != Ok("0")
}

/// 校验绑定代次或部署命名空间格式：最长 64 字节、ASCII 字母数字开头、仅含安全标识字符。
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
    /// 打开翻译场景审批文件句柄。
    pub fn from_env() -> Option<Self> {
        Self::open(
            "NEKOTRIBE_B23_TRANSLATE_APPROVAL_FILE",
            Purpose::Translation,
        )
    }

    /// 打开帖子摘要场景审批文件句柄。
    pub fn for_post_summary() -> Option<Self> {
        Self::open(
            "NEKOTRIBE_B23_POST_SUMMARY_APPROVAL_FILE",
            Purpose::PostSummary,
        )
    }

    /// 打开频道摘要场景审批文件句柄。
    pub fn for_channel_digest() -> Option<Self> {
        Self::open(
            "NEKOTRIBE_B23_CHANNEL_DIGEST_APPROVAL_FILE",
            Purpose::ChannelDigest,
        )
    }

    /// 打开群组知识生成场景审批文件句柄。
    pub fn for_group_knowledge() -> Option<Self> {
        Self::open("NEKOTRIBE_B23_GROUP_DOC_GENERATION_APPROVAL_FILE", Purpose::GroupKnowledge)
    }

    /// 从环境变量解析审批文件路径，强制要求绝对路径以防工作目录漂移误读文件。
    fn open(variable: &str, purpose: Purpose) -> Option<Self> {
        let path = PathBuf::from(std::env::var_os(variable)?);
        path.is_absolute().then_some(Self(path, purpose))
    }

    /// 在 Tokio 阻塞线程池中热读取并校验当前审批绑定，避免文件 I/O 阻塞异步执行器。
    pub async fn current(&self) -> Option<Binding> {
        let file = self.clone();
        tokio::task::spawn_blocking(move || file.current_blocking())
            .await
            .ok()?
    }

    /// 同步读取审批文件并执行全套合规、路由、传输安全与凭据校验，任一条件不满足即返回 `None`。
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
        // 群组知识生成允许按 data_categories 细化数据源类型（默认包含知识文档；若显式声明则不得缺少主文档类），
        // 其他场景禁止出现 data_categories。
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
        // 除翻译场景允许无 binding_generation（对应关闭缓存）外，其余场景必须声明合法绑定代次
        let generation = approval.binding_generation.filter(|v| valid_namespace(v));
        if !matches!(self.1, Purpose::Translation) && generation.is_none() {
            return None;
        }
        // 群组相关场景必须显式配置合法群组白名单，非群组场景必须为空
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
        // 群组知识生成在模型路由表中复用 "knowledge" 角色配置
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
        // 传输安全策略：强制 HTTPS；仅当目标为本地回环地址且不携带 API Key 时允许明文 HTTP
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

    /// 同步复核审批文件与凭据是否仍与先前选中的 `selected` 快照完全一致。
    pub fn remains_current_blocking(&self, selected: &Binding) -> bool {
        self.current_blocking()
            .is_some_and(|current| selected.same_approval(&current))
    }

    /// 异步复核审批文件与凭据是否仍与先前选中的 `selected` 快照完全一致。
    pub async fn remains_current(&self, selected: &Binding) -> bool {
        self.current()
            .await
            .is_some_and(|current| selected.same_approval(&current))
    }
}

impl Binding {
    /// 判断指定群组是否在当前审批文件的白名单之内。
    pub fn allows_group(&self, group_id: i64) -> bool {
        self.group_ids.contains(&group_id)
    }

    /// 返回当前审批允许参与群组知识生成的数据源类型集合。
    pub fn knowledge_kinds(&self) -> &[&'static str] {
        &self.knowledge_kinds
    }

    /// 通过审批原始内容哈希与凭据值双因子比对，判断两个绑定是否来自同一有效审批快照。
    fn same_approval(&self, other: &Self) -> bool {
        self.digest == other.digest && self.token == other.token
    }

    /// 构造直连（禁用代理）的 `Transport`，仅允许按已审批的 `api_key_env` 名称读取捕获到的凭据快照。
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
