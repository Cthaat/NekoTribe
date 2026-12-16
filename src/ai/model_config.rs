// AI 模型路由配置解析、严格合法性校验与线程安全热替换模块。
// 维护供应商（providers）、模型档案（models）与角色绑定（knowledge/writing/agent/moderation）之间的映射关系，
// 每次模型选择输出完全自包含的 `SelectionSnapshot`，确保在途推理请求不受后续配置热替换影响。

use std::{collections::HashSet, sync::RwLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// 模型配置解析、校验、角色路由或热替换过程中返回的机器可读错误码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelConfigError(pub &'static str);

impl ModelConfigError {
    /// 返回稳定的静态错误码字符串（如 `"INVALID_CONFIGURATION"`、`"UNKNOWN_ROLE"`）。
    pub fn code(&self) -> &'static str {
        self.0
    }
}

impl std::fmt::Display for ModelConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for ModelConfigError {}

/// 单次模型路由选择的不可变快照，拥有所有连接与能力字段，可安全跨异步边界传递。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionSnapshot {
    pub configuration_revision: u64,
    pub role: String,
    pub profile_id: String,
    pub provider_id: String,
    pub adapter: String,
    pub base_url: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_version: Option<String>,
    pub api_key_env: Option<String>,
    pub capabilities: Vec<String>,
    pub context_window_tokens: u32,
    pub max_output_tokens: u32,
}

/// 非法配置统一错误实例。
const INVALID: ModelConfigError = ModelConfigError("INVALID_CONFIGURATION");
/// 系统支持的模型能力白名单。
const CAPABILITIES: [&str; 3] = ["tools", "structured-output", "vision"];
/// 数据库存储允许的最大配置修订号（15 位十进制整数）。
const MAX_STORED_MODEL_REVISION: u64 = 999_999_999_999_999;

/// 模型路由配置文件的顶层反序列化结构（拒绝任何未知字段）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Configuration {
    #[serde(deserialize_with = "integer")]
    schema_version: u64,
    #[serde(deserialize_with = "integer")]
    revision: u64,
    providers: Vec<Provider>,
    models: Vec<Model>,
    bindings: Bindings,
}

/// 单个上游模型供应商配置（含适配器协议、基础 URL 及可选 API Key 环境变量名）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Provider {
    id: String,
    adapter: String,
    base_url: String,
    api_key_env: Option<String>,
}

/// 单个模型档案配置，关联到某个供应商并声明能力集与 token 窗口上限。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Model {
    id: String,
    provider_id: String,
    model: String,
    model_version: Option<String>,
    capabilities: Vec<String>,
    #[serde(deserialize_with = "integer")]
    context_window_tokens: u64,
    #[serde(deserialize_with = "integer")]
    max_output_tokens: u64,
}

/// 业务角色到模型档案 ID 的显式绑定表。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bindings {
    knowledge: String,
    writing: String,
    agent: String,
    moderation: String,
}

impl Bindings {
    /// 按角色名查找绑定的模型档案 ID；未知角色返回 `None`。
    fn model_id(&self, role: &str) -> Option<&str> {
        match role {
            "knowledge" => Some(&self.knowledge),
            "writing" => Some(&self.writing),
            "agent" => Some(&self.agent),
            "moderation" => Some(&self.moderation),
            _ => None,
        }
    }
}

/// 严格反序列化 JS 安全正整数（`1..=9_007_199_254_740_991` 且无小数），拒绝浮点与非数值。
fn integer<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    let value = Value::deserialize(deserializer)?;
    let number = value
        .as_f64()
        .ok_or_else(|| serde::de::Error::custom("integer required"))?;
    if number < 1.0 || number > 9_007_199_254_740_991.0 || number.fract() != 0.0 {
        return Err(serde::de::Error::custom("invalid integer"));
    }
    Ok(number as u64)
}

/// 校验可选模型版本标识：长度不超过 128，以 ASCII 字母数字开头，仅含字母数字及 `. _ + -`。
pub(crate) fn valid_model_version(value: &str) -> bool {
    value.len() <= 128
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-'))
}

/// 校验供应商或模型档案 ID：1..=64 字节，以字母数字开头，仅含字母数字及 `. _ -`。
fn valid_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(byte))
}

/// 校验能力列表中的每项均位于白名单且无重复声明。
fn valid_capabilities(values: &[String]) -> bool {
    let mut seen = HashSet::new();
    values
        .iter()
        .all(|value| CAPABILITIES.contains(&value.as_str()) && seen.insert(value))
}

/// 判断字符是否属于配置校验意义上的空白字符（包含 UTF-8 BOM `\u{feff}`）。
fn configuration_whitespace(character: char) -> bool {
    character.is_whitespace() || character == '\u{feff}'
}

/// 严格校验主机名部分：支持标准 `[IPv6]` 字面量、规范点分十进制 IPv4（拒绝十六进制/非规范表示）以及合规 ASCII DNS 标签。
fn valid_host(host: &str) -> bool {
    if host.starts_with('[') {
        return host
            .strip_prefix('[')
            .and_then(|value| value.strip_suffix(']'))
            .is_some_and(|value| value.parse::<std::net::Ipv6Addr>().is_ok());
    }
    if !host.is_ascii() {
        return false;
    }
    let dns = host.strip_suffix('.').unwrap_or(host);
    if dns.is_empty() || host.len() > 253 {
        return false;
    }
    // 若最后一段是纯数字或 0x 十六进制，强制按规范 IPv4 解析并要求字符串回写完全一致，防止八进制/整数 IP 绕过检查。
    let last = dns.rsplit('.').next().unwrap_or_default();
    let numeric = last.bytes().all(|byte| byte.is_ascii_digit());
    let hexadecimal = last
        .strip_prefix("0x")
        .or_else(|| last.strip_prefix("0X"))
        .is_some_and(|digits| {
            !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_hexdigit())
        });
    if numeric || hexadecimal {
        return host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|address| address.to_string() == host);
    }
    dns.split('.').all(|label| {
        let bytes = label.as_bytes();
        let edge = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
        !bytes.is_empty()
            && bytes.len() <= 63
            && edge(bytes[0])
            && edge(bytes[bytes.len() - 1])
            && bytes.iter().all(|byte| edge(*byte) || *byte == b'-')
    })
}

/// 严格校验上游供应商或索引服务的 `http://`/`https://` 基础 URL。
/// 禁止空白、控制字符、查询串/片段/反斜杠及内嵌账号密码（`@`），校验主机与非零端口后通过 `reqwest::Url` 二次确认。
pub(super) fn valid_url(raw: &str) -> bool {
    let Some(remainder) = raw
        .strip_prefix("http://")
        .or_else(|| raw.strip_prefix("https://"))
    else {
        return false;
    };
    if raw
        .chars()
        .any(|character| configuration_whitespace(character) || character.is_ascii_control())
        || raw.contains(['?', '#', '\\'])
    {
        return false;
    }
    let authority = remainder.split('/').next().unwrap_or_default();
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    // 拆分 host 与可选 port，兼容 `[IPv6]:port` 写法。
    let (host, port) = if authority.starts_with('[') {
        let Some(end) = authority.find(']') else {
            return false;
        };
        let suffix = &authority[end + 1..];
        if suffix.is_empty() {
            (&authority[..=end], None)
        } else if let Some(port) = suffix.strip_prefix(':') {
            (&authority[..=end], Some(port))
        } else {
            return false;
        }
    } else {
        authority
            .split_once(':')
            .map_or((authority, None), |(host, port)| (host, Some(port)))
    };
    if !valid_host(host) {
        return false;
    }
    if let Some(port) = port {
        if port.is_empty()
            || !port.bytes().all(|byte| byte.is_ascii_digit())
            || port
                .parse::<u16>()
                .ok()
                .filter(|value| *value > 0)
                .is_none()
        {
            return false;
        }
    }
    reqwest::Url::parse(raw).ok().is_some_and(|url| {
        url.host_str().is_some() && url.username().is_empty() && url.password().is_none()
    })
}

impl Configuration {
    /// 从已解析的 JSON `Value` 构造并校验路由配置。
    fn parse(input: &Value) -> Result<Self, ModelConfigError> {
        let config: Self = serde_json::from_value(input.clone()).map_err(|_| INVALID)?;
        Self::validate(config)
    }

    /// 执行全量语义校验与规范化：校验 schema 版本、供应商/模型唯一性与引用完整性、
    /// 环境变量名规范、token 窗口约束以及关键角色必需能力，同时裁剪 URL 尾斜杠并排序能力列表。
    fn validate(mut config: Self) -> Result<Self, ModelConfigError> {
        if config.schema_version != 1
            || config.revision > MAX_STORED_MODEL_REVISION
            || config.providers.is_empty()
            || config.models.is_empty()
        {
            return Err(INVALID);
        }
        let mut provider_ids = HashSet::new();
        for provider in &mut config.providers {
            if !valid_id(&provider.id)
                || !provider_ids.insert(provider.id.clone())
                || !["ollama", "openai-compatible"].contains(&provider.adapter.as_str())
                || !valid_url(&provider.base_url)
            {
                return Err(INVALID);
            }
            // 非空 `api_key_env` 必须是合法的 POSIX 大写环境变量名（禁止直接写入明文密钥）。
            if let Some(reference) = &provider.api_key_env {
                if !reference.is_empty() {
                    let bytes = reference.as_bytes();
                    if !(bytes[0].is_ascii_uppercase() || bytes[0] == b'_')
                        || !bytes.iter().all(|byte| {
                            byte.is_ascii_uppercase() || byte.is_ascii_digit() || *byte == b'_'
                        })
                    {
                        return Err(INVALID);
                    }
                }
            }
            // 将空字符串环境变量引用归一化为 `None`，并去除 `base_url` 尾部多余斜杠。
            provider.api_key_env = provider
                .api_key_env
                .take()
                .filter(|value| !value.is_empty());
            provider.base_url = provider.base_url.trim_end_matches('/').to_owned();
        }
        let mut model_ids = HashSet::new();
        for model in &mut config.models {
            if !valid_id(&model.id)
                || !model_ids.insert(model.id.clone())
                || !valid_id(&model.provider_id)
                || !provider_ids.contains(&model.provider_id)
                || model.model.is_empty()
                || model.model.trim_matches(configuration_whitespace) != model.model
                || model.model.chars().count() > 256
                || model
                    .model_version
                    .as_deref()
                    .is_some_and(|version| !valid_model_version(version))
                || !valid_capabilities(&model.capabilities)
                || model.context_window_tokens > i32::MAX as u64
                || model.max_output_tokens > i32::MAX as u64
                || model.max_output_tokens >= model.context_window_tokens
            {
                return Err(INVALID);
            }
            model.capabilities.sort();
        }
        // 核验四个内置角色的绑定模型存在且满足最低强制能力要求（agent 需 tools，moderation 需 structured-output）。
        for role in ["knowledge", "writing", "agent", "moderation"] {
            let id = config.bindings.model_id(role).ok_or(INVALID)?;
            let model = config
                .models
                .iter()
                .find(|model| model.id == id)
                .ok_or(INVALID)?;
            let required = match role {
                "agent" => Some("tools"),
                "moderation" => Some("structured-output"),
                _ => None,
            };
            if required.is_some_and(|capability| {
                !model.capabilities.iter().any(|value| value == capability)
            }) {
                return Err(INVALID);
            }
        }
        Ok(config)
    }
}

/// Offline routing configuration. All selections own their data and survive replacement.
/// 线程安全的离线模型路由器；所有选型结果均以拥有所有权的 `SelectionSnapshot` 返回，不受后续配置替换影响。
pub struct ModelRouter {
    configuration: RwLock<Configuration>,
}
impl ModelRouter {
    /// 从已解析 JSON `Value` 创建路由器实例。
    pub fn new(input: &Value) -> Result<Self, ModelConfigError> {
        Ok(Self {
            configuration: RwLock::new(Configuration::parse(input)?),
        })
    }

    /// Decode the wire format before materializing any JSON object that could
    /// overwrite a duplicate field.
    /// 从原始 JSON 文本直接解码为强类型结构（限 64KB），避免先转 `Value` 时重复键被静默覆盖。
    pub fn from_json(input: &str) -> Result<Self, ModelConfigError> {
        if input.len() > 65536 {
            return Err(INVALID);
        }
        let config = serde_json::from_str::<Configuration>(input).map_err(|_| INVALID)?;
        Ok(Self {
            configuration: RwLock::new(Configuration::validate(config)?),
        })
    }

    /// 按业务角色与所需能力集选择对应模型档案并生成快照；角色未知或能力不足时返回相应错误码。
    pub fn select(
        &self,
        role: &str,
        required: &[&str],
    ) -> Result<SelectionSnapshot, ModelConfigError> {
        let config = self.configuration.read().map_err(|_| INVALID)?;
        let id = config
            .bindings
            .model_id(role)
            .ok_or(ModelConfigError("UNKNOWN_ROLE"))?;
        Self::select_profile(&config, role, id, required)
    }

    /// 绕过角色绑定表、直接按指定模型档案 ID 构造快照（用于翻译/摘要等专用候选绑定场景）。
    pub(super) fn select_candidate(
        &self,
        purpose: &str,
        profile: &str,
    ) -> Result<SelectionSnapshot, ModelConfigError> {
        let config = self.configuration.read().map_err(|_| INVALID)?;
        Self::select_profile(&config, purpose, profile, &[])
    }

    /// 根据模型档案 ID 校验所需能力并组装包含供应商信息的 `SelectionSnapshot`。
    fn select_profile(
        config: &Configuration,
        role: &str,
        id: &str,
        required: &[&str],
    ) -> Result<SelectionSnapshot, ModelConfigError> {
        let mut seen = HashSet::new();
        if !required
            .iter()
            .all(|value| CAPABILITIES.contains(value) && seen.insert(*value))
        {
            return Err(ModelConfigError("UNSUPPORTED_CAPABILITY"));
        }
        let model = config
            .models
            .iter()
            .find(|model| model.id == id)
            .ok_or(INVALID)?;
        if !required.iter().all(|value| {
            model
                .capabilities
                .iter()
                .any(|capability| capability == value)
        }) {
            return Err(ModelConfigError("UNSUPPORTED_CAPABILITY"));
        }
        let provider = config
            .providers
            .iter()
            .find(|provider| provider.id == model.provider_id)
            .ok_or(INVALID)?;
        Ok(SelectionSnapshot {
            configuration_revision: config.revision,
            role: role.to_owned(),
            profile_id: model.id.clone(),
            provider_id: provider.id.clone(),
            adapter: provider.adapter.clone(),
            base_url: provider.base_url.clone(),
            model: model.model.clone(),
            model_version: model.model_version.clone(),
            api_key_env: provider.api_key_env.clone(),
            capabilities: model.capabilities.clone(),
            context_window_tokens: model.context_window_tokens as u32,
            max_output_tokens: model.max_output_tokens as u32,
        })
    }

    /// Compare and replace under one write lock; failed updates leave the old state intact.
    /// 在单次写锁内执行 CAS 版本比对与热替换：要求当前修订号等于 `expected_revision` 且新修订号严格递增，失败不破坏旧状态。
    pub fn replace(&self, input: &Value, expected_revision: u64) -> Result<(), ModelConfigError> {
        let mut current = self.configuration.write().map_err(|_| INVALID)?;
        if current.revision != expected_revision {
            return Err(ModelConfigError("STALE_CONFIGURATION"));
        }
        let next = Configuration::parse(input)?;
        if next.revision <= current.revision {
            return Err(ModelConfigError("REVISION_REUSED"));
        }
        *current = next;
        Ok(())
    }
}
