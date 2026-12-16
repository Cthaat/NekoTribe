//! Internal knowledge conversation generation; caller authenticates the user.
// 知识问答会话级编排模块，衔接 HTTP 层（`conversation_http`）、会话仓储与知识检索生成服务（`knowledge_service`）。
// 核心流程：读取会话并解析 `Scope` -> 视情况开启受保护群组文档运行上下文（`DocumentRun`）
// -> 加载历史并校验序号连续性与 `expected_sequence` 乐观锁 -> 读取技能代数 -> 执行范围取证与推理
// -> 在落盘前后复核文档绑定审批状态并原子持久化助手回答、引用、隐藏依赖及上下文快照。
use super::{
    conversation_store::{AiOperation, AssistantInput, ModerationPolicy},
    knowledge_document::DocumentRun,
    knowledge_service::{self, DocumentInference, KnowledgeStore, KnowledgeTransport},
    knowledge_source::{Scope, ScopeName},
    knowledge_turn::{TurnError, TurnFuture},
    model_config::{ModelRouter, SelectionSnapshot},
    model_quota::{self, AiModelQuota},
    transport::{CredentialResolver, Transport, TransportError},
};
use crate::auth::sessions::SessionRepository;
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::watch;

/// 知识会话生成编排错误分类。
#[derive(Debug)]
pub enum Error {
    /// 会话用途、范围、用户 ID、配置修订号或历史消息结构不符合知识问答上下文契约。
    Context,
    /// 模型配置解析失败、缺失凭证或技能代数异常。
    Configuration,
    /// 调用方取消信号已触发（如客户端断连）。
    Cancelled,
    /// 知识取证、配额、引用校验或受保护文档运行守卫失败。
    Knowledge(TurnError),
    /// 底层仓储连接/执行异常。
    Repository,
    /// 会话存储层返回的业务错误（如 404/403/409）。
    Store(super::conversation_store::Error),
}

/// 为常规模型传输层叠加配额扣减能力的适配器，每次知识推理前扣减 1 单位配额。
struct QuotaTransport<'a> {
    transport: Transport,
    quota: Option<&'a AiModelQuota>,
    actor: u64,
}

impl KnowledgeTransport for QuotaTransport<'_> {
    fn infer<'a>(
        &'a self,
        selection: &'a SelectionSnapshot,
        input: &'a Value,
    ) -> TurnFuture<'a, String> {
        Box::pin(async move {
            model_quota::require(self.quota, self.actor, 1)
                .await
                .map_err(TurnError::Quota)?;
            KnowledgeTransport::infer(&self.transport, selection, input).await
        })
    }
}
/// 轮询取消信号；若上游已断开则立即返回 `Error::Cancelled`。
fn cancelled(signal: &Option<watch::Receiver<bool>>) -> Result<(), Error> {
    if signal.as_ref().is_some_and(|s| *s.borrow()) {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}
/// 执行单次会话仓储操作并将底层/业务错误映射为当前模块 `Error`。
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

/// Repository calls complete before model inference and the sequence is checked when writing.
/// 使用调用方提供的传输层执行无额外搜索参数的知识会话生成（常用于测试或内部编排）。
pub async fn generate_with_transport<S: KnowledgeStore + ?Sized, T: KnowledgeTransport>(
    repository: &dyn SessionRepository,
    knowledge: &S,
    user: u64,
    id: &str,
    policy: ModerationPolicy,
    selection: SelectionSnapshot,
    transport: &T,
    signal: Option<watch::Receiver<bool>>,
) -> Result<Option<Value>, Error> {
    generate_with_transport_and_search(
        repository,
        knowledge,
        user,
        id,
        policy,
        selection,
        transport,
        signal,
        &super::knowledge_search_body::KnowledgeSearchBody::default(),
    )
    .await
}
/// 使用指定传输层和检索参数（短语、期望序号、显式技能）执行标准知识会话生成。
pub async fn generate_with_transport_and_search<
    S: KnowledgeStore + ?Sized,
    T: KnowledgeTransport,
>(
    repository: &dyn SessionRepository,
    knowledge: &S,
    user: u64,
    id: &str,
    policy: ModerationPolicy,
    selection: SelectionSnapshot,
    transport: &T,
    signal: Option<watch::Receiver<bool>>,
    input: &super::knowledge_search_body::KnowledgeSearchBody,
) -> Result<Option<Value>, Error> {
    generate_run(repository, knowledge, user, id, policy, selection, transport, signal, input, None).await
}

/// 受保护群组知识文档问答上下文所需的会话凭据与配额管理器引用。
struct DocumentRequest<'a> {
    session: super::candidate_session::Session,
    quota: Option<&'a AiModelQuota>,
}

/// 知识会话生成的核心状态机，统一支撑常规范围问答与受保护群组知识文档问答。
async fn generate_run<S: KnowledgeStore + ?Sized, T: KnowledgeTransport>(
    repository: &dyn SessionRepository,
    knowledge: &S,
    user: u64,
    id: &str,
    policy: ModerationPolicy,
    selection: SelectionSnapshot,
    transport: &T,
    signal: Option<watch::Receiver<bool>>,
    input: &super::knowledge_search_body::KnowledgeSearchBody,
    requested: Option<DocumentRequest<'_>>,
) -> Result<Option<Value>, Error> {
    cancelled(&signal)?;
    // 入口校验用户安全整数边界、模型角色及配置修订号合法性。
    if user == 0
        || user > 9_007_199_254_740_991
        || selection.role != "knowledge"
        || selection.configuration_revision == 0
        || selection.configuration_revision > 999_999_999_999_999
    {
        return Err(Error::Context);
    }
    let conversation = store(
        repository,
        user,
        AiOperation::Read(id.into()),
        policy.clone(),
    )
    .await?;
    if conversation["purpose"] != "knowledge" {
        return Err(Error::Context);
    }
    let name = match conversation.get("knowledge_scope") {
        None => ScopeName::Public,
        Some(value) => value
            .as_str()
            .and_then(ScopeName::parse)
            .ok_or(Error::Context)?,
    };
    let group_id = match conversation.get("group_id") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_i64().ok_or(Error::Context)?),
    };
    let scope = name.resolve(group_id).ok_or(Error::Context)?;
    // 仅当会话作用域为群组且调用方携带文档会话请求时，开启 `DocumentRun` 并改用文档历史通道。
    let (document_run, document_quota, history_operation) = match (scope, requested) {
        (Scope::Group(group), Some(request)) => {
            let run = DocumentRun::open(request.session.clone(), group).await.map_err(Error::Knowledge)?;
            (Some(run), request.quota, AiOperation::DocumentHistory { id: id.into(), page: None, session: request.session })
        }
        _ => (None, None, AiOperation::Recent(id.into())),
    };
    // 启用文档链路时，以群组文档绑定配置选定的模型快照覆盖默认知识模型选择。
    let selection = document_run.as_ref().map_or(selection, |run| run.selection().clone());
    let history = store(repository, user, history_operation, policy.clone()).await?;
    let messages = history
        .as_array()
        .filter(|m| m.len() <= 50)
        .ok_or(Error::Context)?;
    // 逐条验证最近历史消息的序号单调递增、角色合法与正文非空。
    let mut previous = 0_i64;
    for message in messages {
        let sequence = message["sequence_no"]
            .as_i64()
            .filter(|n| *n > previous && *n <= 9_999_999_999)
            .ok_or(Error::Context)?;
        if !matches!(message["role"].as_str(), Some("user" | "assistant"))
            || message["content"].as_str().is_none_or(str::is_empty)
        {
            return Err(Error::Context);
        }
        previous = sequence;
    }
    let last = messages.last();
    // 若客户端显式携带 `expected_sequence`，核对末条消息序号与角色完全匹配，防止并发写冲突。
    if input.expected_sequence.is_some_and(|sequence| {
        last.is_none_or(|message| {
            message["sequence_no"].as_i64() != Some(sequence) || message["role"] != "user"
        })
    }) {
        return Err(Error::Store(super::conversation_store::Error::Conflict));
    }
    let last = last.ok_or(Error::Context)?;
    if last["role"] != "user" {
        return Err(Error::Context);
    }
    let query = last["content"].as_str().ok_or(Error::Context)?;
    // 校验并拉取当前知识技能代数，供后续写库时核对技能配置未中途变更。
    let skill_generation = store(
        repository,
        user,
        AiOperation::KnowledgeSkill(id.into(), input.skill_id),
        policy.clone(),
    )
    .await?
    .as_i64()
    .filter(|generation| (1..=999_999_999_999_999).contains(generation))
    .ok_or(Error::Configuration)?;
    let mut audit = super::run_audit::AiRunAudit::new("knowledge_answer", skill_generation);
    audit.config_revision = selection.configuration_revision;
    if input.skill_id.is_some() {
        audit.skill_selection = "explicit";
    }
    let result = async {
        cancelled(&signal)?;
        audit.stage = "evidence";
        let generate = async {
            if let Some(ref run) = document_run {
                return knowledge_service::generate_documents_with_history(
                    knowledge, user as i64, query, input.phrase.as_deref(),
                    DocumentInference { run, quota: document_quota }, signal.clone(), messages,
                ).await;
            }
            knowledge_service::generate_scoped_with_history(
                knowledge, user as i64, scope, query, input.phrase.as_deref(), selection.clone(),
                transport, signal.clone(), messages,
            ).await
        };
        // 非公开知识范围（个人/群组）关闭流式增量透出，防止未完成落盘复核前提前泄露私密内容。
        let generated = if scope == Scope::Public {
            generate.await
        } else {
            super::stream_response::without_deltas(generate).await
        }
        .map_err(Error::Knowledge)?;
        cancelled(&signal)?;
        let Some(answer) = generated.turn.answer else {
            return Ok(None);
        };
        let context = generated.context.ok_or(Error::Context)?;
        // 落盘前复核文档绑定配置仍处于当前批准版本。
        if let Some(ref run) = document_run {
            run.check_approval().await.map_err(Error::Knowledge)?;
        }
        audit.stage = "persist";
        let value = store(
            repository,
            user,
            AiOperation::KnowledgeAssistant {
                id: id.into(),
                scope,
                input: AssistantInput {
                    content: answer,
                    expected_sequence: previous,
                    model_id: selection.profile_id,
                    model_version: selection.model_version,
                    config_revision: selection.configuration_revision as i64,
                },
                sources: generated.turn.sources,
                dependencies: generated.dependencies,
                context_snapshot: context.snapshot,
                document_run: document_run.clone(),
                skill_generation,
                cancel: signal.clone(),
            },
            policy,
        )
        .await?;
        // 落盘后再校验一次文档绑定审批，确保返回给调用方瞬间配置未被撤销。
        if let Some(ref run) = document_run {
            run.check_approval().await.map_err(Error::Knowledge)?;
        }
        Ok(Some(value))
    }
    .await;
    audit.finish(&result, cancelled(&signal).is_err(), |error| match error {
        Error::Knowledge(TurnError::Quota(quota)) => Some(*quota),
        _ => None,
    });
    result
}
/// The configuration and credentials are server-owned.
/// 使用服务端模型配置与凭证执行默认搜索参数的知识问答生成。
pub async fn generate<S: KnowledgeStore + ?Sized>(
    repository: &dyn SessionRepository,
    knowledge: &S,
    user: u64,
    id: &str,
    policy: ModerationPolicy,
    configuration: &str,
    signal: Option<watch::Receiver<bool>>,
    quota: Option<&AiModelQuota>,
) -> Result<Option<Value>, Error> {
    generate_and_search(
        repository,
        knowledge,
        user,
        id,
        policy,
        configuration,
        signal,
        &super::knowledge_search_body::KnowledgeSearchBody::default(),
        quota,
    )
    .await
}
/// 使用服务端配置与指定检索参数执行知识问答生成（不启用受保护文档通道）。
pub async fn generate_and_search<S: KnowledgeStore + ?Sized>(
    repository: &dyn SessionRepository,
    knowledge: &S,
    user: u64,
    id: &str,
    policy: ModerationPolicy,
    configuration: &str,
    signal: Option<watch::Receiver<bool>>,
    input: &super::knowledge_search_body::KnowledgeSearchBody,
    quota: Option<&AiModelQuota>,
) -> Result<Option<Value>, Error> {
    generate_for_http(repository, knowledge, user, id, policy, configuration, signal, input, quota, None).await
}

/// HTTP 入口调用的统一装配函数：解析服务端 `ModelRouter`、构建带配额限制的传输层，并透传可选文档会话凭据。
pub(super) async fn generate_for_http<S: KnowledgeStore + ?Sized>(
    repository: &dyn SessionRepository,
    knowledge: &S,
    user: u64,
    id: &str,
    policy: ModerationPolicy,
    configuration: &str,
    signal: Option<watch::Receiver<bool>>,
    input: &super::knowledge_search_body::KnowledgeSearchBody,
    quota: Option<&AiModelQuota>,
    document_session: Option<super::candidate_session::Session>,
) -> Result<Option<Value>, Error> {
    if configuration.is_empty() || configuration.len() > 65536 {
        return Err(Error::Configuration);
    }
    let selection = ModelRouter::from_json(configuration)
        .and_then(|router| router.select("knowledge", &[]))
        .map_err(|_| Error::Configuration)?;
    let resolver: CredentialResolver = Arc::new(|reference| {
        std::env::var(reference).map_err(|_| TransportError("MISSING_CREDENTIAL"))
    });
    let transport = QuotaTransport {
        transport: Transport::new(Some(resolver), None).map_err(|_| Error::Configuration)?,
        quota,
        actor: user,
    };
    generate_run(
        repository, knowledge, user, id, policy, selection, &transport, signal, input,
        document_session.map(|session| DocumentRequest { session, quota }),
    )
    .await
}
