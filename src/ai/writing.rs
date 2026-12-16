//! Limited writing generation. Model configuration and credentials are server-owned.
// 受控 AI 写作草稿生成编排模块：
// 优先采用用户已启用的个人写作提供方，否则回退服务端模型配置；
// 依次完成会话用途/历史序号校验、技能代次授权检查、按预算逆序裁剪历史上下文、
// 配额扣减、推理结果验收与带乐观序号的回复持久化，并全程接入 `AiRunAudit` 审计与取消控制。
use super::{
    conversation_store::{AiOperation, AssistantInput, ModerationPolicy},
    model_config::ModelRouter,
    model_source::ModelFile,
    transport::{CredentialResolver, Transport, TransportError},
    user_provider,
};
use crate::auth::sessions::SessionRepository;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::watch;

/// 写作场景固定系统提示词：限定模型仅提供审阅用草稿，禁止伪称已执行发布等外部动作。
const SYSTEM: &str =
    "你是写作助手。根据用户提供的内容提供可审阅的草稿和修改建议；不要假装已发布或执行任何操作。";

/// 写作模块的服务端模型配置来源（优先文件热加载，回退内联 JSON）；`Debug` 实现主动脱敏。
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Settings {
    inline: Arc<str>,
    file: Option<Arc<ModelFile>>,
}
impl std::fmt::Debug for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AiWritingSettings [redacted]")
    }
}
impl Settings {
    /// 加载当前有效的模型配置 JSON；若配置了 `AI_MODEL_CONFIG_FILE` 则优先热读文件。
    pub(crate) async fn configuration(&self) -> Option<Arc<str>> {
        if let Some(file) = &self.file {
            return file.clone().load().await;
        }
        Some(self.inline.clone())
    }
    /// 从环境变量查询闭包构建服务端写作配置。
    pub fn from_lookup(get: &impl Fn(&str) -> Option<String>) -> Self {
        Self {
            inline: get("AI_MODEL_CONFIG_JSON").unwrap_or_default().into(),
            file: get("AI_MODEL_CONFIG_FILE")
                .filter(|path| !path.is_empty())
                .map(|path| Arc::new(ModelFile::new(path))),
        }
    }
}

/// 写作生成管线可能返回的领域错误分类。
#[derive(Debug)]
pub enum Error {
    /// 会话用途不符、消息历史异常或上下文预算不足。
    Context,
    /// 模型配置、技能授权、上游推理或结果验收不可用。
    Unavailable,
    /// 底层会话仓储通信异常。
    Repository,
    /// 对话存储层返回的业务错误（如权限拒绝、序号冲突）。
    Store(super::conversation_store::Error),
    /// 模型配额耗尽或配额服务不可用。
    Quota(super::model_quota::QuotaError),
}

/// 包装会话仓储操作，统一转换基础设施与对话存储两层错误。
async fn store(
    repository: &dyn SessionRepository,
    user: u64,
    operation: AiOperation,
    policy: ModerationPolicy,
) -> Result<Value, Error> {
    repository
        .ai_conversation(user, operation, policy)
        .await
        .map_err(|_| Error::Repository)?
        .map_err(Error::Store)
}

/// 写作生成接口的可选入参（显式技能标识与并发乐观控制序号）。
#[derive(Default)]
pub struct WritingRequest {
    skill_id: Option<&'static str>,
    expected_sequence: Option<i64>,
}

/// 解析写作生成请求体：空体走默认参数，非空体须为 JSON 对象且仅允许 `skill_id` / `expected_sequence`。
pub(super) fn parse_request(raw: &[u8]) -> Option<WritingRequest> {
    if raw.is_empty() {
        return Some(WritingRequest::default());
    }
    let value: Value = serde_json::from_slice(raw).ok()?;
    let body = value.as_object()?;
    // 拦截未知字段及 JSON 重复键（成员计数超出已解析键数）
    if body
        .keys()
        .any(|key| !matches!(key.as_str(), "skill_id" | "expected_sequence"))
        || super::knowledge_search_body::has_too_many_members(raw, body.len())
    {
        return None;
    }
    let skill_id = match body.get("skill_id") {
        None => None,
        Some(value) if value.as_str() == Some("writing-draft") => Some("writing-draft"),
        _ => return None,
    };
    let expected_sequence = match body.get("expected_sequence") {
        None => None,
        Some(value) => Some(super::knowledge_search_body::expected_sequence(value)?),
    };
    Some(WritingRequest {
        skill_id,
        expected_sequence,
    })
}

/// 执行单轮写作草稿生成并落库：支持个人提供方优先路由、上下文预算逆序裁剪、配额扣减及实时取消。
pub async fn generate(
    repository: &dyn SessionRepository,
    user: u64,
    id: &str,
    policy: ModerationPolicy,
    settings: &Settings,
    cancel: Option<watch::Receiver<bool>>,
    quota: Option<&super::model_quota::AiModelQuota>,
    input: WritingRequest,
    personal: &user_provider::Settings,
) -> Result<Value, Error> {
    // 1. 选模与凭据解析：优先使用用户启用的个人写作提供方；未启用时回退平台 writing 模型路由
    let (selection, resolver) = match user_provider::writing_connection(repository, personal, user)
        .await
        .map_err(|_| Error::Unavailable)?
    {
        Some(connection) => connection,
        None => {
            let raw = settings.configuration().await.ok_or(Error::Unavailable)?;
            let selection = ModelRouter::from_json(&raw)
                .and_then(|router| router.select("writing", &[]))
                .map_err(|_| Error::Unavailable)?;
            let resolver: CredentialResolver = Arc::new(|reference| {
                std::env::var(reference).map_err(|_| TransportError("MISSING_CREDENTIAL"))
            });
            (selection, resolver)
        }
    };
    if selection.configuration_revision > 999_999_999_999_999 {
        return Err(Error::Context);
    }
    // 2. 校验目标会话归属与用途，并拉取至多 50 条近期消息检查序列严格递增与内容非空
    let conversation = store(
        repository,
        user,
        AiOperation::Read(id.into()),
        policy.clone(),
    )
    .await?;
    if conversation["purpose"] != "writing" {
        return Err(Error::Context);
    }
    let history = store(
        repository,
        user,
        AiOperation::Recent(id.into()),
        policy.clone(),
    )
    .await?;
    let messages = history
        .as_array()
        .filter(|v| v.len() <= 50)
        .ok_or(Error::Context)?;
    let mut previous = 0_i64;
    for message in messages {
        let sequence = message["sequence_no"]
            .as_i64()
            .filter(|n| *n > previous)
            .ok_or(Error::Context)?;
        if !matches!(message["role"].as_str(), Some("user" | "assistant"))
            || message["content"].as_str().is_none_or(str::is_empty)
        {
            return Err(Error::Context);
        }
        previous = sequence;
    }
    let last = messages.last();
    // 3. 乐观并发校验：若调用方提供 expected_sequence，则须严格匹配最新一条用户消息，否则返回 Conflict
    if input.expected_sequence.is_some_and(|sequence| {
        last.is_none_or(|message| {
            message["sequence_no"].as_i64() != Some(sequence) || message["role"] != "user"
        })
    }) {
        return Err(Error::Store(super::conversation_store::Error::Conflict));
    }
    // 仅允许在最新消息为 user 提问后触发助手生成，避免连续重复生成
    if last.and_then(|m| m["role"].as_str()) != Some("user") {
        return Err(Error::Context);
    }
    // 4. 在扣减配额与调用上游前先完成写作技能实时授权并捕获当前技能发布代次
    let skill_generation = store(
        repository,
        user,
        AiOperation::WritingSkill(id.into(), input.skill_id),
        policy.clone(),
    )
    .await?
    .as_i64()
    .filter(|generation| (1..=999_999_999_999_999).contains(generation))
    .ok_or(Error::Unavailable)?;
    let mut audit = super::run_audit::AiRunAudit::new("writing_draft", skill_generation);
    audit.config_revision = selection.configuration_revision;
    if input.skill_id.is_some() {
        audit.skill_selection = "explicit";
    }
    let result = async {
        // 5. 计算历史上下文字符预算（受模型窗口与 16 KiB 硬上限双重约束），从最新消息逆序装入
        let mut budget = (i64::from(selection.context_window_tokens)
            - i64::from(selection.max_output_tokens)
            - 512)
            .min(16384)
            - SYSTEM.len() as i64;
        let mut selected = Vec::new();
        for message in messages.iter().rev() {
            let content = message["content"].as_str().ok_or(Error::Context)?;
            let cost = content.len() as i64 + 16;
            if cost > budget {
                break;
            }
            budget -= cost;
            selected.push(json!({"role":message["role"],"content":content}));
        }
        // 至少必须能装入最新一条用户消息，否则视为上下文预算不足
        if selected.is_empty() {
            return Err(Error::Context);
        }
        selected.reverse();
        selected.insert(0, json!({"role":"system","content":SYSTEM}));
        let transport = Transport::new(Some(resolver), None).map_err(|_| Error::Unavailable)?;
        // 6. 扣减配额并调用上游模型推理
        audit.stage = "quota";
        super::model_quota::require(quota, user, 1)
            .await
            .map_err(Error::Quota)?;
        audit.stage = "inference";
        let answer = transport
            .infer(&selection, &json!({"messages":selected}), cancel.clone())
            .await
            .map_err(|_| Error::Unavailable)?;
        // 7. 验收推理结果：未被取消、正常 stop、无工具调用且正文在 1..=64 KiB 范围内
        if cancel.as_ref().is_some_and(|signal| *signal.borrow())
            || answer.finish_reason != "stop"
            || !answer.tool_calls.is_empty()
            || answer.text.is_empty()
            || answer.text.len() > 65536
        {
            return Err(Error::Unavailable);
        }
        // 8. 携带最新用户消息序号与技能代次落库，仓储层会二次校验并发序号与技能有效状态
        audit.stage = "persist";
        store(
            repository,
            user,
            AiOperation::Assistant {
                id: id.into(),
                skill_generation,
                cancel: cancel.clone(),
                input: AssistantInput {
                    content: answer.text,
                    expected_sequence: previous,
                    model_id: selection.profile_id,
                    model_version: selection.model_version,
                    config_revision: selection.configuration_revision as i64,
                },
            },
            policy,
        )
        .await
    }
    .await;
    audit.finish(
        &result.as_ref().map(Some),
        cancel.as_ref().is_some_and(|signal| *signal.borrow()),
        |error| match error {
            Error::Quota(quota) => Some(*quota),
            _ => None,
        },
    );
    result
}
