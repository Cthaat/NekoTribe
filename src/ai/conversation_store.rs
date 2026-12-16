//! Internal conversation persistence. Callers must authenticate the actor first.
// AI 对话与消息的核心持久化存储层（基于 Oracle 事务实现）：
// - 职责：统一管理 `knowledge` / `writing` / `group` / `moderation` 四类对话的创建、读取、游标分页列表、删除、消息追加、历史回放与技能配置绑定。
// - 上下游交互：上游由 AI HTTP/工作流入口通过 `execute_operation` 或公开便捷函数调用（前提为调用方已完成身份鉴权）；下游依赖 Oracle 事务、schema 就绪检查（`readiness`）、知识源/文档校验、群组草稿与审核建议证据守卫以及技能注册表。
// - 核心不变量：所有变更路径遵循“入参前置校验 -> schema 就绪守卫 -> 行级悲观锁（FOR UPDATE）-> 写入前鉴权/证据/序号 CAS 校验 -> 写入后二次鉴权与证据/取消信号复核 -> 提交或全量回滚”，防止 TOCTOU 越权与脏上下文写入。
use crate::{
    auth::{
        login::js_trim,
        readiness,
        session_repository::{nullable_text, profile_date, row_number, row_text},
    },
    db::{
        oracle::{BindMap, bind_refs, bind_values},
        row::oracle_row_to_db_row,
        tx::OracleTx,
        value::DbValue,
    },
};
use std::collections::HashSet;

use super::{
    knowledge_document::DocumentRun,
    knowledge_source::{self, Candidate, Scope, ScopeName},
    moderation_feedback as feedback,
};

/// 与前端/JSON 兼容的最大安全整数 ID 上界（JS `Number.MAX_SAFE_INTEGER`，即 2^53 - 1）。
const MAX_SAFE_ID: i64 = 9_007_199_254_740_991;

/// 对话存储层统一错误类型，供上层映射为对应的 HTTP/业务错误码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// 入参非法（格式、范围、用途与作用域组合不合法或超长）。
    Invalid,
    /// 对话或消息不存在、UUID 非法或非当前用户所有。
    NotFound,
    /// 候选文档只读会话无效、归属不匹配或已过期。
    Session,
    /// 当前用户不具备目标群组、知识范围或审核策略的访问权限（含事务中途权限被撤销）。
    Forbidden,
    /// 并发冲突或状态漂移（消息序号不连续、技能配置代数过期、上下文快照/知识源/证据已变化）。
    Conflict,
    /// 数据库表结构未就绪、所需技能被禁用/缺失、操作被取消或依赖能力不可用。
    SchemaUnavailable,
    /// 底层数据库执行失败或持久层返回了违反不变量的损坏数据。
    Store,
}

/// 创建对话或构造权限作用域时使用的业务输入参数。
#[derive(Debug, Clone)]
pub struct Input {
    /// 对话用途：`knowledge`、`writing`、`group` 或 `moderation`。
    pub purpose: String,
    /// 关联群组 ID；仅 `group` 用途或群组范围的 `knowledge` 对话可携带。
    pub group_id: Option<i64>,
    /// 知识库检索范围（公开/个人/群组）；非 `knowledge` 用途固定要求为 `Public` 占位值。
    pub knowledge_scope: ScopeName,
    /// 对话标题（校验后会做 JS 语义裁剪，且 UTF-16 长度不超过 200）。
    pub title: String,
}

/// 持久化后的对话记录视图，直接序列化返回给调用方。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Record {
    /// 对话 UUIDv4 主键，对外序列化字段名为 `conversation_id`。
    #[serde(rename = "conversation_id")]
    pub id: String,
    /// 对话用途分类。
    pub purpose: String,
    /// 关联群组 ID（非群组场景为 `None`）。
    pub group_id: Option<i64>,
    /// 知识范围；仅 `knowledge` 用途序列化输出，其它用途为 `None` 并跳过序列化。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub knowledge_scope: Option<ScopeName>,
    /// 可选对话标题（数据库空串以 `NULL` 存储）。
    pub title: Option<String>,
    /// 创建时间（经 `profile_date` 标准化格式化）。
    pub created_at: String,
    /// 最近更新时间（每次追加消息时由 `touch` 刷新）。
    pub updated_at: String,
}

// `Record` 辅助方法：将已落库记录回转为受校验的作用域输入，用于后续权限与守卫复用。
impl Record {
    /// 重新校验落库记录的用途与作用域组合；若持久层数据违背不变量，统一归类为 `Error::Store`。
    fn validated_scope(&self) -> Result<Input, Error> {
        validate(Input {
            purpose: self.purpose.clone(),
            group_id: self.group_id,
            knowledge_scope: self.knowledge_scope.unwrap_or_default(),
            title: String::new(),
        })
        .map_err(|_| Error::Store)
    }
}

// `Input` 辅助方法：按对话用途派生下游知识检索范围或技能绑定的群组 ID。
impl Input {
    /// 解析 `knowledge` 对话对应的具体知识源范围；非知识用途返回 `Conflict`，作用域无法解析视作存储异常。
    fn knowledge_source_scope(&self) -> Result<Scope, Error> {
        if self.purpose != "knowledge" {
            return Err(Error::Conflict);
        }
        self.knowledge_scope
            .resolve(self.group_id)
            .ok_or(Error::Store)
    }

    /// 提取技能选择使用的群组 ID：仅 `group` 用途的对话按群组维度绑定技能（群组知识对话不复用此字段）。
    fn skill_group(&self) -> Option<i64> {
        self.group_id.filter(|_| self.purpose == "group")
    }
}

/// 对话列表游标分页结果。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ConversationPage {
    /// 当前页通过权限复核后的可见对话列表（按 `conversation_id` 升序）。
    pub items: Vec<Record>,
    /// 下一页游标（仅指向最后一条可见记录的 ID，避免泄露被过滤的越权记录 ID）。
    pub next_cursor: Option<String>,
}

/// 追加用户或助手消息成功后返回的轻量回执。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct UserMessage {
    /// 新生成的消息 UUIDv4 主键。
    pub message_id: String,
    /// 所属对话 ID。
    pub conversation_id: String,
    /// 对话内单调递增的消息序号（从 1 开始）。
    pub sequence_no: i64,
    /// 消息角色：`"user"` 或 `"assistant"`。
    pub role: &'static str,
}

/// 内部可信链路写入助手消息时提供的正文与乐观并发/模型元数据。
#[derive(Clone)]
pub struct AssistantInput {
    /// 助手回复原文（在知识/群组草稿/审核建议场景下会被外层编码为结构化载荷再落库）。
    pub content: String,
    /// 乐观并发期望的上一条消息序号；写入时要求 `next_sequence == expected_sequence + 1`。
    pub expected_sequence: i64,
    /// 生成本次回复的模型配置标识。
    pub model_id: String,
    /// 可选的模型版本号。
    pub model_version: Option<String>,
    /// 模型配置修订号，用于审计与追溯。
    pub config_revision: i64,
}

/// 查询对话历史或最近上下文时返回的单条消息视图（包含按用途动态还原的扩展字段）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct HistoryMessage {
    pub message_id: String,
    pub conversation_id: String,
    pub sequence_no: i64,
    pub role: String,
    /// 还原后的展示文本；当知识/草稿/审核源失效时降级为统一提示文案。
    pub content: String,
    pub model_id: Option<String>,
    pub model_version: Option<String>,
    pub config_revision: Option<i64>,
    pub created_at: String,
    /// `knowledge` 助手消息经引用校验后还原的引用列表。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub citations: Option<Vec<super::knowledge_history::Citation>>,
    /// 仅在 `recent`（模型推理上下文）模式下填充的知识依赖候选，供上下文选择与写入期快照校验使用。
    #[serde(skip_serializing_if = "Option::is_none")]
    knowledge_dependencies: Option<Vec<Candidate>>,
    /// `group` 助手草稿消息实时校验后返回的群组证据来源列表。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_sources: Option<Vec<super::group_draft::GroupSource>>,
    /// `group` 助手草稿生成过程中使用的工具名列表。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_tools: Option<Vec<String>>,
    /// `moderation` 助手消息实时校验后还原的审核建议 JSON（失效时为 `Value::Null`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moderation_advice: Option<serde_json::Value>,
    /// `moderation` 助手消息对应的审核反馈评分（仅建议有效且反馈表存在时查询）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moderation_feedback: Option<String>,
}

/// 审核辅助（`moderation`）对话的访问控制策略：支持全员放行开关或按用户名/邮箱白名单授权。
#[derive(Clone)]
pub struct ModerationPolicy {
    /// 是否允许所有已登录活跃用户使用审核辅助功能。
    allow_all: bool,
    /// 标准化为小写后的允许账号集合（匹配 `n_users.username` 或 `n_users.email`）。
    accounts: HashSet<String>,
}

/// 经由 `execute_operation` 统一分发的 AI 存储操作指令集。
/// 每个变体封装一次完整的数据库读写或守卫流程，便于在独立 Oracle 连接线程上安全执行。
#[derive(Clone)]
pub enum AiOperation {
    /// 查询当前用户可用的 AI 技能配置与功能可见性。
    Availability,
    /// 创建新对话。
    Create(Input),
    /// 读取单条自有对话元数据（含实时权限复核）。
    Read(String),
    /// 删除自有对话及其级联消息。
    Delete(String),
    /// 按游标与过滤条件分页列出当前用户拥有的可见对话。
    ListOwned {
        after: String,
        limit: i64,
        purpose: String,
        group_id: Option<i64>,
        knowledge_scope: Option<ScopeName>,
        target_title: String,
    },
    /// 追加一条用户消息。
    Append {
        id: String,
        content: String,
    },
    /// 分页查询对话历史消息（支持 `after` 正向翻页或 `before` 向上加载）。
    List {
        id: String,
        after: i64,
        before: i64,
        limit: i64,
    },
    /// 获取供模型推理使用的最近历史窗口（按时间正序返回，知识对话自动截断至连续有效后缀）。
    Recent(String),
    /// 在只读快照事务中按候选会话校验并读取包含文档历史的知识对话消息。
    DocumentHistory {
        id: String,
        page: Option<(i64, i64, i64)>,
        session: super::candidate_session::Session,
    },
    /// 校验知识对话的技能选择并返回当前技能配置代数（`generation`）。
    KnowledgeSkill(String, Option<&'static str>),
    /// 校验写作对话的技能选择并返回当前技能配置代数（`generation`）。
    WritingSkill(String, Option<&'static str>),
    /// 加载群组简报/草稿生成所需的证据材料、技能代数与可选上期情感对比数据。
    GroupDraftLoad {
        id: String,
        request: super::group_draft::Request,
        sentiment_requested: bool,
    },
    /// 在群组行锁与证据/技能/取消守卫下持久化群组草稿助手消息。
    GroupDraftSave {
        id: String,
        input: AssistantInput,
        draft: super::group_draft::DraftRecord,
        cancel: Option<tokio::sync::watch::Receiver<bool>>,
    },
    /// 加载审核建议生成所需的目标素材（含可选图片）及技能代数。
    ModerationAdviceLoad {
        id: String,
        request: super::moderation_advice::Request,
        include_images: bool,
    },
    /// 在无锁只读下复核审核目标当前关联的图片集合是否与模型输入一致。
    ModerationAdviceValidateImages {
        id: String,
        target: super::moderation_advice::Target,
        sources: Vec<crate::media::vision::ImageSource>,
    },
    /// 在审核建议证据守卫、技能代数守卫与取消信号检查下持久化审核建议助手消息。
    ModerationAdviceSave {
        id: String,
        input: AssistantInput,
        record: super::moderation_advice::AdviceRecord,
        cancel: Option<tokio::sync::watch::Receiver<bool>>,
    },
    /// 保存用户对指定审核建议助手消息的评分反馈。
    ModerationFeedbackSave {
        id: String,
        message_id: String,
        rating: String,
    },
    /// 持久化常规（写作等）助手回复，绑定技能配置代数与取消信号守卫。
    Assistant {
        id: String,
        input: AssistantInput,
        skill_generation: i64,
        cancel: Option<tokio::sync::watch::Receiver<bool>>,
    },
    /// 持久化知识问答助手回复，同时校验引用源、依赖、上下文快照、文档运行态与技能代数。
    KnowledgeAssistant {
        id: String,
        input: AssistantInput,
        scope: Scope,
        sources: Vec<Candidate>,
        dependencies: Option<Vec<Candidate>>,
        context_snapshot: Vec<serde_json::Value>,
        document_run: Option<DocumentRun>,
        skill_generation: i64,
        cancel: Option<tokio::sync::watch::Receiver<bool>>,
    },
}

/// 在给定的独占 Oracle 连接上执行单个 `AiOperation` 并返回序列化后的 JSON 结果。
/// 调用方必须先完成 `user` 的身份认证并提供可信的 `ModerationPolicy`。
pub fn execute_operation(
    connection: &oracle::Connection,
    user: u64,
    operation: AiOperation,
    policy: &ModerationPolicy,
) -> Result<serde_json::Value, Error> {
    // Oracle 绑定层使用有符号 `i64`，先做安全范围转换避免溢出。
    let user = i64::try_from(user).map_err(|_| Error::Invalid)?;
    match operation {
        AiOperation::Availability => {
            let config = super::skill_config_store::load_from_oracle(connection, user)
                .map_err(|_| Error::SchemaUnavailable)?;
            serde_json::to_value(config.registry.user_availability())
        }
        AiOperation::Create(input) => {
            serde_json::to_value(create(connection, user, input, policy)?)
        }
        AiOperation::Read(id) => serde_json::to_value(read(connection, user, &id, policy)?),
        AiOperation::ListOwned {
            after,
            limit,
            purpose,
            group_id,
            knowledge_scope,
            target_title,
        } => serde_json::to_value(list_conversations(
            connection,
            user,
            &after,
            limit,
            &purpose,
            group_id,
            knowledge_scope,
            &target_title,
            policy,
        )?),
        AiOperation::Delete(id) => {
            delete(connection, user, &id, policy)?;
            Ok(serde_json::Value::Null)
        }
        AiOperation::Append { id, content } => serde_json::to_value(append_user_message(
            connection, user, &id, &content, policy,
        )?),
        AiOperation::List {
            id,
            after,
            before,
            limit,
        } => serde_json::to_value(list_messages(
            connection, user, &id, after, before, limit, policy,
        )?),
        AiOperation::Recent(id) => {
            serde_json::to_value(recent_messages(connection, user, &id, policy)?)
        }
        AiOperation::DocumentHistory { id, page, session } => {
            // 开启只读事务确保会话校验与文档历史还原看到一致的数据库快照。
            connection.execute("SET TRANSACTION READ ONLY", &[]).map_err(|_| Error::SchemaUnavailable)?;
            // 校验候选文档会话归属于当前用户且仍处于有效激活状态。
            if i64::try_from(session.user_id).ok() != Some(user)
                || !super::candidate_session::active(connection, &session)
                    .map_err(|_| Error::SchemaUnavailable)?
            {
                return Err(Error::Session);
            }
            // `page` 为 `None` 表示按最近上下文窗口（newest=true，上限 50）读取；否则按显式分页游标读取。
            let (after, before, limit) = page.unwrap_or((0, 0, 50));
            let rows = run_history_ordered(
                &OracleConversation(connection), user, &id, after, before, limit, page.is_none(),
                super::knowledge_document::read_enabled(), policy,
            ).map_err(|error| if error == Error::Store { Error::SchemaUnavailable } else { error })?;
            serde_json::to_value(rows)
        }
        AiOperation::KnowledgeSkill(id, skill_id) => {
            let selection =
                select_configured_conversation_skill(connection, user, &id, skill_id, policy)
                    .map_err(|_| Error::SchemaUnavailable)?;
            serde_json::to_value(selection.generation)
        }
        AiOperation::WritingSkill(id, skill_id) => {
            let selection =
                select_configured_conversation_skill(connection, user, &id, skill_id, policy)
                    .map_err(|_| Error::SchemaUnavailable)?;
            serde_json::to_value(selection.generation)
        }
        AiOperation::GroupDraftLoad {
            id,
            request,
            sentiment_requested,
        } => {
            let tx = OracleConversation(connection);
            let loaded = (|| {
                // 验证对话归属、用途确为 `group` 且携带有效群组 ID。
                let record = read(connection, user, &id, policy)?;
                let group = record
                    .group_id
                    .filter(|_| record.purpose == "group")
                    .ok_or(Error::Invalid)?;
                // 读取目标时间窗口与检索词对应的群组证据快照。
                let evidence = super::group_draft::read_evidence(
                    connection,
                    user,
                    group,
                    super::group_evidence::EvidenceQuery {
                        lookback_days: request.lookback()?,
                        window_end: None,
                        search_term: request.search_term.as_deref(),
                        match_excerpt: request.search_term.is_some(),
                    },
                )?;
                // 预检查对话消息序号，尽早拒绝过期请求，避免无效的模型推理开销。
                if tx.next_sequence(&id)? != request.expected_sequence + 1 {
                    return Err(Error::Conflict);
                }
                // 读取技能配置代数并核对所选技能的工具授权集合与群组草稿要求一致。
                let selected = select_configured_conversation_skill(
                    connection,
                    user,
                    &id,
                    request.explicit_skill.then_some("group-brief"),
                    policy,
                )
                .map_err(|_| Error::SchemaUnavailable)?;
                if !super::group_draft::tool_grants_match(&selected.skill.tools) {
                    return Err(Error::SchemaUnavailable);
                }
                // 情感趋势对比所需的上期基线数据采用尽力而为（best-effort）加载，缺失时不阻断主草稿流程。
                let sentiment_previous = if sentiment_requested {
                    super::group_draft::read_previous_evidence(
                        connection,
                        user,
                        group,
                        &evidence,
                        super::group_evidence::EvidenceQuery {
                            lookback_days: request.lookback()?,
                            window_end: None,
                            search_term: request.search_term.as_deref(),
                            match_excerpt: request.search_term.is_some(),
                        },
                    )
                    .ok()
                } else {
                    None
                };
                Ok(super::group_draft::Loaded {
                    evidence,
                    generation: selected.generation,
                    sentiment_previous,
                })
            })();
            // 加载流程纯只读，无论成功与否均显式回滚以释放连接上的隐式事务状态。
            tx.rollback()?;
            serde_json::to_value(loaded?)
        }
        AiOperation::GroupDraftSave {
            id,
            input,
            draft,
            cancel,
        } => {
            // 群组草稿允许在空对话上直接产出首条助手消息，因此 `expected_sequence` 下界放宽至 0。
            validate_assistant_from(&input, 0)?;
            // 序列化后立即做往返解码自检，保证落库 JSON 必能被历史回放路径正确解析。
            let content = serde_json::to_string(&draft).map_err(|_| Error::Invalid)?;
            if super::group_draft::decode_record(&content).is_none() {
                return Err(Error::Invalid);
            }
            serde_json::to_value(run_append_inner(
                &OracleConversation(connection),
                user,
                &id,
                &content,
                Some(&input),
                false,
                None,
                Some(draft.skill_generation),
                Some(EvidenceGuard::Group(&draft, cancel.as_ref())),
                policy,
            )?)
        }
        AiOperation::ModerationAdviceLoad {
            id,
            request,
            include_images,
        } => {
            let tx = OracleConversation(connection);
            let loaded = (|| {
                // 确认对话归属且用途为 `moderation`，并预检查序号防止对过期轮次生成建议。
                let record = read(connection, user, &id, policy)?;
                if record.purpose != "moderation" {
                    return Err(Error::Invalid);
                }
                if tx.next_sequence(&id)? != request.sequence + 1 {
                    return Err(Error::Conflict);
                }
                let selected = select_configured_conversation_skill(
                    connection,
                    user,
                    &id,
                    request.skill_id,
                    policy,
                )
                .map_err(|_| Error::SchemaUnavailable)?;
                let material = super::moderation_advice::read_material(
                    connection,
                    user,
                    &request,
                    include_images,
                )?;
                Ok(super::moderation_advice::Loaded {
                    material,
                    generation: selected.generation,
                })
            })();
            // 加载结束后显式回滚，避免只读查询残留未关闭事务。
            tx.rollback()?;
            serde_json::to_value(loaded?)
        }
        AiOperation::ModerationAdviceValidateImages {
            id,
            target,
            sources,
        } => {
            let record = read(connection, user, &id, policy)?;
            if record.purpose != "moderation" {
                return Err(Error::Invalid);
            }
            // 无锁复核目标对象的图片引用是否与推理前抓取的摘要集合保持一致。
            super::moderation_advice::ensure_current_images(
                connection, user, &target, &sources, false,
            )?;
            Ok(serde_json::Value::Null)
        }
        AiOperation::ModerationAdviceSave {
            id,
            input,
            record,
            cancel,
        } => {
            // 审核建议允许直接作为对话第 1 条消息落库（`expected_sequence` 可为 0）。
            validate_assistant_from(&input, 0)?;
            // 序列化后做往返解码自检，避免写入不可还原的审核建议记录。
            let content = serde_json::to_string(&record).map_err(|_| Error::Invalid)?;
            if super::moderation_advice::decode_record(&content).is_none() {
                return Err(Error::Invalid);
            }
            serde_json::to_value(run_append_inner(
                &OracleConversation(connection),
                user,
                &id,
                &content,
                Some(&input),
                false,
                None,
                Some(record.skill_generation),
                Some(EvidenceGuard::Moderation(&record, cancel.as_ref())),
                policy,
            )?)
        }
        AiOperation::ModerationFeedbackSave {
            id,
            message_id,
            rating,
        } => {
            save_moderation_feedback(connection, user, &id, &message_id, &rating, policy)?;
            Ok(serde_json::json!({"message_id": message_id, "rating": rating}))
        }
        AiOperation::Assistant {
            id,
            input,
            skill_generation,
            cancel,
        } => serde_json::to_value(append_assistant_message(
            connection,
            user,
            &id,
            &input,
            skill_generation,
            cancel.as_ref(),
            policy,
        )?),
        AiOperation::KnowledgeAssistant {
            id,
            input,
            scope,
            sources,
            dependencies,
            context_snapshot,
            document_run,
            skill_generation,
            cancel,
        } => serde_json::to_value(append_knowledge_assistant_message(
            connection,
            user,
            &id,
            &input,
            scope,
            &sources,
            dependencies.as_deref(),
            &context_snapshot,
            document_run.as_ref(),
            skill_generation,
            cancel.as_ref(),
            policy,
        )?),
    }
    .map_err(|_| Error::Store)
}

// `ModerationPolicy` 构造与数据库实时鉴权逻辑。
impl ModerationPolicy {
    /// 判断标准化小写账号是否被显式列入白名单（不包含 `allow_all` 通配逻辑）。
    pub(crate) fn explicitly_lists(&self, normalized_account: &str) -> bool {
        self.accounts.contains(normalized_account)
    }

    /// 解析环境变量/配置文本：识别布尔真值开关与逗号分隔的用户名/邮箱白名单。
    pub fn new(allow_all: &str, accounts: &str) -> Self {
        let allow_all = matches!(
            js_trim(allow_all).to_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        );
        let accounts: HashSet<_> = accounts
            .split(',')
            .map(|s| js_trim(s).to_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        Self {
            allow_all,
            accounts,
        }
    }

    /// 检查给定活跃用户 `actor` 是否满足审核策略：优先短路 `allow_all` 与空白名单，否则查库匹配用户名或邮箱。
    pub(crate) fn allows(
        &self,
        connection: &oracle::Connection,
        actor: i64,
    ) -> Result<bool, oracle::Error> {
        if self.allow_all {
            return Ok(true);
        }
        if self.accounts.is_empty() {
            return Ok(false);
        }
        // 仅允许处于启用且 `status='active'` 的账号通过审核白名单校验。
        let mut rows = connection.query_named(
            "SELECT username,email FROM n_users WHERE user_id=:user_id AND is_active=1 AND status='active'",
            &[("user_id", &actor)],
        )?;
        let Some(row) = rows.next().transpose()? else {
            return Ok(false);
        };
        let username: Option<String> = row.get(0)?;
        let email: Option<String> = row.get(1)?;
        Ok(username
            .into_iter()
            .chain(email)
            .any(|value| self.accounts.contains(&value.to_lowercase())))
    }
}

/// 校验并规范化对话创建/作用域输入：
/// 1. 强约束 `(purpose, knowledge_scope, group_id)` 合法矩阵；
/// 2. 对标题执行 JS 语义裁剪，并限制 UTF-16 码元长度不超过 200（对齐前端与数据库字段约束）。
pub(crate) fn validate(mut input: Input) -> Result<Input, Error> {
    match (
        input.purpose.as_str(),
        input.knowledge_scope,
        input.group_id,
    ) {
        ("knowledge", scope, group_id) if scope.resolve(group_id).is_some() => {}
        ("group", ScopeName::Public, Some(id)) if (1..=MAX_SAFE_ID).contains(&id) => {}
        ("writing" | "moderation", ScopeName::Public, None) => {}
        _ => return Err(Error::Invalid),
    }
    input.title = js_trim(&input.title).to_owned();
    if input.title.encode_utf16().count() > 200 {
        return Err(Error::Invalid);
    }
    Ok(input)
}

/// 严格校验字符串是否为标准 36 字符带连字符的 RFC 4122 UUIDv4（忽略 ASCII 大小写）。
pub(crate) fn valid_uuid(id: &str) -> bool {
    id.len() == 36
        && uuid::Uuid::parse_str(id).is_ok_and(|u| {
            u.get_version_num() == 4
                && u.get_variant() == uuid::Variant::RFC4122
                && u.hyphenated().to_string().eq_ignore_ascii_case(id)
        })
}
/// 基础对话事务抽象，将纯业务编排（参数校验、双重鉴权、事务提交/回滚）与 Oracle 具体实现解耦，便于单元测试。
trait Transaction {
    /// 校验 AI 对话所需的数据库表结构与特性就绪快照，未就绪时拒绝后续操作。
    fn check_schema(&self) -> Result<(), Error>;
    /// 按对话用途校验 `user` 当前权限（群组知识需成员资格，群组助手需群组 admin，审核需满足 `ModerationPolicy`）。
    fn authorize(&self, user: i64, input: &Input, policy: &ModerationPolicy) -> Result<(), Error>;
    /// 向 `n_ai_conversations` 插入新对话行。
    fn insert(&self, user: i64, id: &str, input: &Input) -> Result<(), Error>;
    /// 无锁读取当前用户拥有的指定对话记录。
    fn read(&self, user: i64, id: &str) -> Result<Option<Record>, Error>;
    /// 提交当前事务。
    fn commit(&self) -> Result<(), Error>;
    /// 回滚当前事务并释放行锁。
    fn rollback(&self) -> Result<(), Error>;
    /// 对群组范围的知识对话锁定用户成员资格行，防止并发退群/移出导致权限竞态；默认空实现供测试替身复用。
    fn lock_knowledge_scope(&self, _user: i64, _input: &Input) -> Result<(), Error> {
        Ok(())
    }
    /// 读路径还原知识助手消息正文与引用；当引用源变更或格式不可解析时返回 `Ok(None)` 以触发温和降级。
    fn restore_knowledge(
        &self,
        _user: i64,
        _scope: Scope,
        _content: &str,
    ) -> Result<Option<super::knowledge_history::Restored>, Error> {
        Err(Error::Store)
    }
    /// 写路径严格还原并校验知识助手消息引用（不可降级，任何失效均阻断写入并触发回滚）。
    fn restore_knowledge_for_write(
        &self,
        user: i64,
        scope: Scope,
        content: &str,
    ) -> Result<super::knowledge_history::Restored, Error> {
        self.restore_knowledge(user, scope, content)?
            .ok_or(Error::Store)
    }
}

/// 基于给定技能注册表为指定自有对话选择技能，并通过回调延迟执行实时权限校验。
/// 所有异常均收敛为 `SkillError::Unavailable`，避免通过技能接口探测他人对话存在性或权限细节。
fn run_select_conversation_skill(
    tx: &impl Transaction,
    registry: &super::skill_selection::Registry,
    user: i64,
    id: &str,
    skill_id: Option<&str>,
    policy: &ModerationPolicy,
) -> Result<super::skill_selection::Selection, super::skill_selection::Error> {
    use super::skill_selection::{Error as SkillError, Scope};
    if !(1..=MAX_SAFE_ID).contains(&user) || !valid_uuid(id) {
        return Err(SkillError::Unavailable);
    }
    tx.check_schema().map_err(|_| SkillError::Unavailable)?;
    let record = tx
        .read(user, id)
        .map_err(|_| SkillError::Unavailable)?
        .ok_or(SkillError::Unavailable)?;
    let input = record
        .validated_scope()
        .map_err(|_| SkillError::Unavailable)?;
    let scope = Scope {
        actor_id: user,
        purpose: input.purpose.clone(),
        group_id: input.skill_group(),
    };
    registry.select(&scope, skill_id, |_| {
        tx.authorize(user, &input, policy)
            .map_err(|_| SkillError::Unavailable)
    })
}

/// 动态配置加载后的技能选择结果，附带配置版本号 `generation` 供后续写入期做乐观并发校验。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfiguredSkillSelection {
    /// 当前生效的技能配置代数；写入助手回复时须在持锁下核对未漂移。
    pub generation: i64,
    /// 选中的具体技能定义及工具授权。
    pub skill: super::skill_selection::Selection,
}

/// 先从配置存储加载用户最新技能配置（含 `generation`），再在当前对话上下文下完成技能选择。
fn run_select_configured_skill(
    tx: &impl Transaction,
    reader: &impl super::skill_config_store::Reader,
    user: i64,
    id: &str,
    skill_id: Option<&str>,
    policy: &ModerationPolicy,
) -> Result<ConfiguredSkillSelection, super::skill_selection::Error> {
    let config = super::skill_config_store::load(reader, user)
        .map_err(|_| super::skill_selection::Error::Unavailable)?;
    let skill = run_select_conversation_skill(tx, &config.registry, user, id, skill_id, policy)?;
    Ok(ConfiguredSkillSelection {
        generation: config.generation,
        skill,
    })
}

/// 支持游标分页扫描自有对话候选集的事务扩展 trait。
trait ListingTransaction: Transaction {
    /// 查询 `conversation_id > after` 的候选对话（按 `conversation_id ASC` 排序，最多返回 `limit` 条），
    /// 并允许在 SQL 层利用 `moderation_allowed` 与各类过滤条件做前置筛选。
    fn candidates(
        &self,
        user: i64,
        after: &str,
        limit: i64,
        moderation_allowed: bool,
        purpose: &str,
        group_id: Option<i64>,
        knowledge_scope: Option<ScopeName>,
        target_title: &str,
    ) -> Result<Vec<Record>, Error>;
}

/// 校验列表查询的 `purpose` 过滤参数（空串表示不限用途）。
pub(crate) fn valid_list_purpose(purpose: &str) -> bool {
    matches!(
        purpose,
        "" | "knowledge" | "writing" | "group" | "moderation"
    )
}

/// 校验列表查询中 `(purpose, knowledge_scope, group_id)` 过滤条件的合法组合：
/// - `knowledge_scope` 仅能在 `purpose == "knowledge"` 时指定；
/// - `group_id` 仅能在 `purpose == "group"` 或 `purpose == "knowledge"` 且 `knowledge_scope == Group` 时指定。
pub(crate) fn valid_list_scope(
    purpose: &str,
    knowledge_scope: Option<ScopeName>,
    group_id: Option<i64>,
) -> bool {
    (knowledge_scope.is_none() || purpose == "knowledge")
        && group_id.is_none_or(|id| {
            (1..=MAX_SAFE_ID).contains(&id)
                && (purpose == "group"
                    || purpose == "knowledge" && knowledge_scope == Some(ScopeName::Group))
        })
}

/// 执行自有对话的游标分页查询，在逐条复核实时权限后构造仅包含可见记录游标的 `ConversationPage`。
/// 通过最多 10 轮扫描跳过权限已撤销的记录，防止被隐藏项占满整页或泄露其 ID 到 `next_cursor`。
fn run_conversation_listing(
    tx: &impl ListingTransaction,
    user: i64,
    after: &str,
    limit: i64,
    purpose: &str,
    group_id: Option<i64>,
    knowledge_scope: Option<ScopeName>,
    target_title: &str,
    policy: &ModerationPolicy,
) -> Result<ConversationPage, Error> {
    // 校验所有分页与过滤入参；`target_title` 仅用于按目标标题检索审核对话。
    if !(1..=MAX_SAFE_ID).contains(&user)
        || (!after.is_empty() && !valid_uuid(after))
        || !(1..=50).contains(&limit)
        || !valid_list_purpose(purpose)
        || !valid_list_scope(purpose, knowledge_scope, group_id)
        || (!target_title.is_empty() && purpose != "moderation")
    {
        return Err(Error::Invalid);
    }
    tx.check_schema()?;
    let result = (|| {
        // 预先评估当前用户的审核访问资格，下推给 SQL 候选查询以减少无效扫描。
        let moderation = Input {
            purpose: "moderation".into(),
            group_id: None,
            knowledge_scope: ScopeName::Public,
            title: String::new(),
        };
        let moderation_allowed = match tx.authorize(user, &moderation, policy) {
            Ok(()) => true,
            Err(Error::Forbidden) => false,
            Err(error) => return Err(error),
        };
        let mut page = ConversationPage {
            items: Vec::new(),
            next_cursor: None,
        };
        // UUID 统一转为小写后再参与字典序单调推进校验。
        let mut scan_after = after.to_ascii_lowercase();
        // 有界循环（最多 10 轮）避免在大量已撤销记录上发生无界扫表。
        for _ in 0..10 {
            // 每次多取 1 条（`limit + 1`）用于判断是否仍有后续页。
            let rows = tx.candidates(
                user,
                &scan_after,
                limit + 1,
                moderation_allowed,
                purpose,
                group_id,
                knowledge_scope,
                target_title,
            )?;
            let count = rows.len();
            for record in rows {
                // 防御性校验底层返回行：必须严格单调递增且完全匹配请求的过滤条件。
                if !valid_uuid(&record.id)
                    || record.id <= scan_after
                    || (!purpose.is_empty() && record.purpose != purpose)
                    || (group_id.is_some() && record.group_id != group_id)
                    || (knowledge_scope.is_some() && record.knowledge_scope != knowledge_scope)
                    || (!target_title.is_empty()
                        && (record.title.as_deref() != Some(target_title)
                            || record.group_id.is_some()))
                {
                    return Err(Error::Store);
                }
                scan_after = record.id.clone();
                let scope = record.validated_scope()?;
                // 逐条复核实时权限：仅静默跳过 `Forbidden`，其它存储/数据库错误立即上抛。
                match tx.authorize(user, &scope, policy) {
                    Ok(()) => (),
                    Err(Error::Forbidden) => continue,
                    Err(error) => return Err(error),
                }
                // 已凑满 `limit` 条可见记录且又发现了第 `limit + 1` 条可见项：
                // 仅将 `next_cursor` 设为当前页最后一条可见项 ID，绝不暴露被过滤记录的 ID。
                if page.items.len() == limit as usize {
                    page.next_cursor = page.items.last().map(|item| item.id.clone());
                    return Ok(page);
                }
                page.items.push(record);
            }
            // 本轮候选数不足 `limit + 1`，说明表内数据已扫描完毕，无下一页。
            if count < (limit + 1) as usize {
                return Ok(page);
            }
            // 本轮虽未满页但已有可见项，为控制延迟立即返回并以最后一条可见项作为游标。
            if !page.items.is_empty() {
                page.next_cursor = page.items.last().map(|item| item.id.clone());
                return Ok(page);
            }
        }
        // 连续 10 轮扫描均被权限过滤且未触底，视为异常扫描放大并终止返回 `Error::Store`。
        Err(Error::Store)
    })();
    match result {
        Ok(page) => {
            tx.commit()?;
            Ok(page)
        }
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}

/// 在已锁定技能配置行后校验：
/// 1. 当前配置代数 `config.generation` 仍等于推理前记录的 `generation`（否则 `Error::Conflict`）；
/// 2. 对应对话用途的标准技能在注册表中仍处于启用且授权状态（否则 `Error::SchemaUnavailable`）。
fn verify_locked_knowledge_skill(
    tx: &impl Transaction,
    user: i64,
    scope: &Input,
    generation: i64,
    policy: &ModerationPolicy,
    config: super::skill_config_store::Config,
) -> Result<(), Error> {
    if config.generation != generation {
        return Err(Error::Conflict);
    }
    let selected = super::skill_selection::Scope {
        actor_id: user,
        purpose: scope.purpose.clone(),
        group_id: scope.skill_group(),
    };
    let skill = match scope.purpose.as_str() {
        "knowledge" => "knowledge-answer",
        "writing" => "writing-draft",
        "group" => "group-brief",
        "moderation" => "moderation-advice",
        _ => return Err(Error::SchemaUnavailable),
    };
    config
        .registry
        .select(&selected, Some(skill), |_| {
            tx.authorize(user, scope, policy)
                .map_err(|_| super::skill_selection::Error::Unavailable)
        })
        .map_err(|_| Error::SchemaUnavailable)?;
    Ok(())
}

/// 支持对话删除、消息写入以及各类领域守卫（群组草稿、审核建议、文档运行态、技能配置）的写事务 trait。
trait MessageTransaction: HistoryTransaction {
    /// 校验（并在 `lock=true` 时加行锁保护）审核建议所依赖的目标内容未发生变更。
    fn guard_moderation_advice(
        &self,
        _actor: i64,
        _record: &super::moderation_advice::AdviceRecord,
        _lock: bool,
    ) -> Result<(), Error> {
        Err(Error::SchemaUnavailable)
    }
    /// 校验知识文档问答会话与引用文档运行态在写入前后仍然有效且未被撤销。
    fn guard_document_run(&self, _user: i64, _scope: Scope, _run: &DocumentRun) -> Result<(), Error> {
        Err(Error::SchemaUnavailable)
    }
    /// 校验群组草稿证据摘要仍与最新群组数据一致；`lock=true` 时先对 `n_groups` 行加 `FOR UPDATE` 锁。
    fn guard_group_draft(
        &self,
        _actor: i64,
        _group: i64,
        _draft: &super::group_draft::DraftRecord,
        _lock: bool,
    ) -> Result<(), Error> {
        Err(Error::SchemaUnavailable)
    }
    /// 锁定技能配置并校验技能代数及启用状态未在生成期间发生漂移。
    fn guard_knowledge_skill(
        &self,
        _user: i64,
        _scope: &Input,
        _generation: i64,
        _policy: &ModerationPolicy,
    ) -> Result<(), Error> {
        Err(Error::SchemaUnavailable)
    }
    /// 使用 `FOR UPDATE` 悲观锁定并读取当前用户拥有的对话行。
    fn read_locked(&self, user: i64, id: &str) -> Result<Option<Record>, Error>;
    /// 删除当前用户拥有的对话行（关联消息由数据库外键级联删除）。
    fn delete(&self, user: i64, id: &str) -> Result<(), Error>;
    /// 计算指定对话的下一条可用消息序号（`NVL(MAX(sequence_no), 0) + 1`）。
    fn next_sequence(&self, id: &str) -> Result<i64, Error>;
    /// 向 `n_ai_messages` 插入一条用户或助手消息（助手消息附带模型元数据）。
    fn insert_message(
        &self,
        id: &str,
        message_id: &str,
        sequence: i64,
        content: &str,
        assistant: Option<&AssistantInput>,
    ) -> Result<(), Error>;
    /// 刷新对话的 `updated_at` 时间戳。
    fn touch(&self, user: i64, id: &str) -> Result<(), Error>;
}

/// 在悲观锁与双重鉴权保护下删除自有对话：
/// 流程为 `read_locked -> authorize -> lock_knowledge_scope -> delete -> 再次 authorize -> commit`，
/// 防止删除执行期间因群组/审核权限被撤销而非法完成提交。
fn run_delete(
    tx: &impl MessageTransaction,
    user: i64,
    id: &str,
    policy: &ModerationPolicy,
) -> Result<(), Error> {
    if !(1..=MAX_SAFE_ID).contains(&user) {
        return Err(Error::Invalid);
    }
    if !valid_uuid(id) {
        return Err(Error::NotFound);
    }
    tx.check_schema()?;
    let result = (|| {
        let record = tx.read_locked(user, id)?.ok_or(Error::NotFound)?;
        let scope = record.validated_scope()?;
        tx.authorize(user, &scope, policy)?;
        tx.lock_knowledge_scope(user, &scope)?;
        tx.delete(user, id)?;
        // 提交前二次鉴权，阻断并发撤销权限的 TOCTOU 窗口。
        tx.authorize(user, &scope, policy)
    })();
    match result {
        Ok(()) => tx.commit(),
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}

/// 支持读取对话历史消息并按用途动态还原结构化载荷（知识引用、群组草稿、审核建议及评分反馈）的事务 trait。
trait HistoryTransaction: Transaction {
    /// 检测审核反馈表是否已在当前库中部署，用于在历史查询中惰性决定是否查评分。
    fn feedback_table_present(&self) -> Result<bool, Error> {
        Ok(false)
    }
    /// 查询单条审核建议助手消息对应的用户评分（不存在则返回 `Ok(None)`）。
    fn read_moderation_rating(&self, _id: &str) -> Result<Option<String>, Error> {
        Ok(None)
    }
    /// 实时复核并还原审核建议 JSON；若源数据已变化或能力不可用，Oracle 实现会优雅降级为 `Value::Null`。
    fn restore_moderation_advice(
        &self,
        _actor: i64,
        _record: &super::moderation_advice::AdviceRecord,
    ) -> Result<serde_json::Value, Error> {
        Ok(serde_json::Value::Null)
    }
    /// 实时复核群组草稿并返回其证据来源列表；若权限或源数据漂移，返回 `Ok(None)` 触发降级文案。
    fn restore_group_draft(
        &self,
        _actor: i64,
        _group: i64,
        _draft: &super::group_draft::DraftRecord,
    ) -> Result<Option<Vec<super::group_draft::GroupSource>>, Error> {
        Ok(None)
    }
    /// 按游标与排序方向查询自有对话的原始消息行。
    fn messages(
        &self,
        user: i64,
        id: &str,
        after: i64,
        before: i64,
        limit: i64,
        newest: bool,
    ) -> Result<Vec<HistoryMessage>, Error>;
}

/// 仅测试使用的正向历史查询便捷封装（`before=0, newest=false, documents=false`）。
#[cfg(test)]
fn run_history(
    tx: &impl HistoryTransaction,
    user: i64,
    id: &str,
    after: i64,
    limit: i64,
    policy: &ModerationPolicy,
) -> Result<Vec<HistoryMessage>, Error> {
    run_history_ordered(tx, user, id, after, 0, limit, false, false, policy)
}

/// 查询最近 50 条消息用于模型推理上下文（内部先倒序裁剪有效后缀，最终翻转为时间正序）。
fn run_recent_history(
    tx: &impl HistoryTransaction,
    user: i64,
    id: &str,
    policy: &ModerationPolicy,
) -> Result<Vec<HistoryMessage>, Error> {
    run_history_ordered(tx, user, id, 0, 0, 50, true, false, policy)
}

/// 统一的历史消息读取与按用途还原主流程：
/// - 支持正向游标（`after`）、反向游标（`before`）及最近窗口（`newest`）三种互斥模式；
/// - 根据对话用途（`knowledge` / `group` / `moderation`）实时复核助手消息证据，并在失效时降级或截断上下文；
/// - 读前后各执行一次 `check_access`，确保查询期间对话作用域与用户权限未发生变更或撤销。
fn run_history_ordered(
    tx: &impl HistoryTransaction,
    user: i64,
    id: &str,
    after: i64,
    before: i64,
    limit: i64,
    newest: bool,
    documents: bool,
    policy: &ModerationPolicy,
) -> Result<Vec<HistoryMessage>, Error> {
    // 校验参数边界：`before` 向上翻页不能与 `after` 或 `newest` 同时启用。
    if !(1..=MAX_SAFE_ID).contains(&user)
        || !(0..=9_999_999_999).contains(&after)
        || !(0..=10_000_000_000).contains(&before)
        || (before > 0 && (after > 0 || newest))
        || !(1..=50).contains(&limit)
    {
        return Err(Error::Invalid);
    }
    if !valid_uuid(id) {
        return Err(Error::NotFound);
    }
    tx.check_schema()?;
    // 封装可读性鉴权闭环，用于读消息前与还原完成后两次校验一致性。
    let check_access = || {
        let record = tx.read(user, id)?.ok_or(Error::NotFound)?;
        let scope = record.validated_scope()?;
        tx.authorize(user, &scope, policy)?;
        Ok((scope.purpose, scope.group_id, scope.knowledge_scope))
    };
    let result = (|| {
        let (purpose, group, knowledge_scope) = check_access()?;
        let mut messages = tx.messages(user, id, after, before, limit, newest)?;
        if purpose == "knowledge" {
            let source_scope = knowledge_scope.resolve(group).ok_or(Error::Store)?;
            let mut usable = messages.len();
            for (index, message) in messages.iter_mut().enumerate() {
                // 知识对话不应持久落库 `tool` 角色消息，出现即判定存储异常。
                if message.role == "tool" {
                    return Err(Error::Store);
                }
                if message.role == "assistant" {
                    // 未开启文档读开关时，跳过文档型知识历史的还原并将其视为不可用。
                    let restored = if !documents && super::knowledge_history::is_document_history(&message.content) {
                        None
                    } else {
                        tx.restore_knowledge(user, source_scope, &message.content)?
                    };
                    match restored {
                        Some(restored) => {
                            message.content = restored.answer.ok_or(Error::Store)?;
                            message.citations = Some(restored.citations);
                            // 仅在推理上下文模式（`newest`）透出依赖项，避免在普通前端历史接口泄露内部依赖结构。
                            if newest {
                                message.knowledge_dependencies = restored.dependencies;
                            }
                        }
                        None if newest => {
                            // Rows are newest first. Keep only the contiguous newer suffix.
                            // 推理上下文遇到首条失效助手消息即截断更早历史，防止模型继续引用陈旧语境。
                            usable = index;
                            break;
                        }
                        None => {
                            // 普通分页历史保留消息占位与序号连续性，仅替换为脱敏降级提示。
                            message.content = if source_scope == Scope::Public {
                                "公开资料已变更，历史回答不可用。"
                            } else {
                                "资料已变更，历史回答不可用。"
                            }
                            .into()
                        }
                    }
                }
            }
            messages.truncate(usable);
        }
        if let Some(group) = group.filter(|_| purpose == "group") {
            for message in &mut messages {
                if message.role != "assistant" {
                    continue;
                }
                // 群组草稿助手消息须实时复核证据来源；任一解码或复核失败均降级为不可用提示并清空来源。
                let draft = super::group_draft::decode_record(&message.content);
                let sources = if let Some(ref draft) = draft {
                    tx.restore_group_draft(user, group, draft)?
                } else {
                    None
                };
                message.content = match (&sources, draft) {
                    (Some(_), Some(draft)) => {
                        message.group_tools = draft.tools_used;
                        draft.draft
                    }
                    _ => "资料已变更，历史草稿不可用。".into(),
                };
                message.group_sources = Some(sources.unwrap_or_default());
            }
        }
        if purpose == "moderation" {
            // 在单次查询内缓存反馈表存在性，避免为每条助手消息重复探测元数据。
            let mut has_feedback = None;
            for message in &mut messages {
                if message.role != "assistant" {
                    continue;
                }
                let advice = match super::moderation_advice::decode_record(&message.content) {
                    Some(record) => tx.restore_moderation_advice(user, &record)?,
                    None => serde_json::Value::Null,
                };
                message.content = advice["reason"]
                    .as_str()
                    .unwrap_or("公开资料已变更，历史审核建议不可用。")
                    .into();
                // 仅当审核建议仍有效（非 Null）时查询对应消息的审核反馈评分。
                if !advice.is_null() {
                    let present = match has_feedback {
                        Some(value) => value,
                        None => {
                            let value = tx.feedback_table_present()?;
                            has_feedback = Some(value);
                            value
                        }
                    };
                    if present {
                        message.moderation_feedback =
                            tx.read_moderation_rating(&message.message_id)?;
                    }
                }
                message.moderation_advice = Some(advice);
            }
        }
        // `newest` 模式按倒序取数并截断后再翻转，保证对外始终按 `sequence_no ASC` 返回。
        if newest {
            messages.reverse();
        }
        // 读后二次校验对话元数据与权限未在查询窗口内漂移，否则放弃结果并回滚。
        if check_access()? != (purpose, group, knowledge_scope) {
            return Err(Error::Store);
        }
        Ok(messages)
    })();
    match result {
        Ok(messages) => {
            tx.commit()?;
            Ok(messages)
        }
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}
/// 追加普通用户消息的事务编排入口（不携带助手元数据与领域证据守卫）。
fn run_append(
    tx: &impl MessageTransaction,
    user: i64,
    id: &str,
    content: &str,
    policy: &ModerationPolicy,
) -> Result<UserMessage, Error> {
    run_append_inner(tx, user, id, content, None, false, None, None, None, policy)
}

/// 追加常规（如写作）助手消息：先校验模型元数据与技能代数，再带 `EvidenceGuard::Generation` 进入核心写事务。
fn run_append_assistant(
    tx: &impl MessageTransaction,
    user: i64,
    id: &str,
    input: &AssistantInput,
    skill_generation: i64,
    cancel: Cancellation<'_>,
    policy: &ModerationPolicy,
) -> Result<UserMessage, Error> {
    validate_assistant(input)?;
    if !(1..=999_999_999_999_999).contains(&skill_generation) {
        return Err(Error::Invalid);
    }
    run_append_inner(
        tx,
        user,
        id,
        &input.content,
        Some(input),
        false,
        None,
        Some(skill_generation),
        Some(EvidenceGuard::Generation(cancel)),
        policy,
    )
}

/// 校验标准助手回复元数据（要求对话内至少已有 1 条前置用户消息，即 `expected_sequence >= 1`）。
fn validate_assistant(input: &AssistantInput) -> Result<(), Error> {
    validate_assistant_from(input, 1)
}

/// 校验助手回复的并发序号下界、配置修订号、模型 ID 格式（1..=64 ASCII 字母数字及 `._-` 且首字符为字母数字）与版本号合法性。
fn validate_assistant_from(input: &AssistantInput, first_sequence: i64) -> Result<(), Error> {
    let id_ok = !input.model_id.is_empty()
        && input.model_id.len() <= 64
        && input.model_id.as_bytes()[0].is_ascii_alphanumeric()
        && input
            .model_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'));
    if !(first_sequence..9_999_999_999).contains(&input.expected_sequence)
        || !(1..=999_999_999_999_999).contains(&input.config_revision)
        || !id_ok
        || input
            .model_version
            .as_deref()
            .is_some_and(|version| !super::model_config::valid_model_version(version))
    {
        return Err(Error::Invalid);
    }
    Ok(())
}

/// 仅测试使用的公开知识助手写入便捷封装。
#[cfg(test)]
fn run_append_knowledge(
    tx: &impl MessageTransaction,
    user: i64,
    id: &str,
    input: &AssistantInput,
    sources: &[super::knowledge_source::Candidate],
    policy: &ModerationPolicy,
) -> Result<UserMessage, Error> {
    run_append_knowledge_guarded(
        tx,
        user,
        id,
        input,
        Scope::Public,
        sources,
        None,
        None,
        None,
        1,
        None,
        policy,
    )
}

/// 在知识作用域、依赖闭环、文档运行态与上下文快照多重校验下编码并持久化知识助手回复。
fn run_append_knowledge_guarded(
    tx: &impl MessageTransaction,
    user: i64,
    id: &str,
    input: &AssistantInput,
    scope: Scope,
    sources: &[Candidate],
    dependencies: Option<&[Candidate]>,
    snapshot: Option<&[serde_json::Value]>,
    document_run: Option<&DocumentRun>,
    skill_generation: i64,
    cancel: Cancellation<'_>,
    policy: &ModerationPolicy,
) -> Result<UserMessage, Error> {
    validate_assistant(input)?;
    if !(1..=999_999_999_999_999).contains(&skill_generation) {
        return Err(Error::Invalid);
    }
    // 强约束：公开知识回答不记录额外依赖集（`None`），非公开（个人/群组）知识回答必须显式提供依赖集（`Some`）。
    if (scope == Scope::Public) != dependencies.is_none() {
        return Err(Error::Invalid);
    }
    // 若关联文档问答运行态，先校验全部引用源均合法隶属于该文档运行态。
    if let Some(run) = document_run {
        run.check_sources(dependencies.unwrap_or(sources)).map_err(|_| Error::SchemaUnavailable)?;
    }
    // 防御性校验：任何携带文档标识的引用必须具备对应的 `document_run` 且目标群组与当前知识范围完全一致。
    for reference in dependencies.unwrap_or(sources) {
        if let Some(identity) = reference.document {
            if document_run.is_none() || scope != Scope::Group(identity.group_id) {
                return Err(Error::SchemaUnavailable);
            }
        }
    }
    // 若携带推理前历史快照，提前验证快照自身自洽：长度匹配、末条序号对齐 `expected_sequence`、且快照内引用的源全部包含在本次依赖中。
    if let Some(snapshot) = snapshot {
        let selected = super::knowledge_context::select(snapshot, 4_000_000, 20)
            .map_err(|_| Error::Invalid)?;
        if selected.snapshot.len() != snapshot.len()
            || selected
                .snapshot
                .last()
                .and_then(|m| m["sequence_no"].as_i64())
                != Some(input.expected_sequence)
            || selected
                .sources
                .iter()
                .any(|s| !dependencies.unwrap_or(sources).contains(s))
        {
            return Err(Error::Invalid);
        }
    }
    // 将正文、引用源和依赖列表编码为结构化载荷，供后续写入期守卫与读路径引用还原使用。
    let encoded =
        super::knowledge_history::encode_with_dependencies(&input.content, sources, dependencies)
            .map_err(|_| Error::Invalid)?;
    run_append_inner(
        tx,
        user,
        id,
        &encoded,
        Some(input),
        true,
        snapshot,
        Some(skill_generation),
        Some(EvidenceGuard::Knowledge { scope, cancel, document_run }),
        policy,
    )
}

/// 在写事务持锁状态下重新读取并还原历史消息切片，核对当前数据库状态经 `knowledge_context::select`
/// 投影后与推理前传入的 `snapshot` 完全一致；任一消息或历史引用源发生变更即返回 `Error::Conflict`。
fn check_context_snapshot(
    tx: &impl MessageTransaction,
    user: i64,
    id: &str,
    scope: Scope,
    snapshot: &[serde_json::Value],
) -> Result<(), Error> {
    let first = snapshot
        .first()
        .and_then(|m| m["sequence_no"].as_i64())
        .ok_or(Error::Invalid)?;
    let mut messages = tx.messages(user, id, first - 1, 0, snapshot.len() as i64, false)?;
    if messages.len() != snapshot.len() {
        return Err(Error::Conflict);
    }
    // 逐条按当前数据库最新知识源重新还原历史助手回复，捕获底层资料变更。
    for msg in &mut messages {
        if msg.role == "assistant" {
            let restored = tx
                .restore_knowledge(user, scope, &msg.content)?
                .ok_or(Error::Conflict)?;
            msg.content = restored.answer.ok_or(Error::Store)?;
            msg.citations = Some(restored.citations);
            msg.knowledge_dependencies = restored.dependencies;
        }
    }
    let values: Vec<_> = messages
        .iter()
        .map(serde_json::to_value)
        .collect::<Result<_, _>>()
        .map_err(|_| Error::Store)?;
    let current =
        super::knowledge_context::select(&values, 4_000_000, 20).map_err(|_| Error::Conflict)?;
    if current.snapshot != snapshot {
        return Err(Error::Conflict);
    }
    Ok(())
}

/// 可选的异步取消监听通道引用：若在提交前检测到 `*signal.borrow() == true`，则主动回滚并拒绝落库。
type Cancellation<'a> = Option<&'a tokio::sync::watch::Receiver<bool>>;

/// 按对话用途区分的助手消息写入证据守卫策略。
#[derive(Clone, Copy)]
enum EvidenceGuard<'a> {
    /// 通用写作等助手回复：仅校验技能代数与取消信号。
    Generation(Cancellation<'a>),
    /// 知识问答助手回复：校验知识范围、文档运行态、引用源一致性、上下文快照与取消信号。
    Knowledge {
        scope: Scope,
        cancel: Cancellation<'a>,
        document_run: Option<&'a DocumentRun>,
    },
    /// 群组草稿助手回复：锁定群组行并前后两次复核草稿证据摘要及取消信号。
    Group(&'a super::group_draft::DraftRecord, Cancellation<'a>),
    /// 审核建议助手回复：锁定并前后两次复核审核目标当前状态及取消信号。
    Moderation(&'a super::moderation_advice::AdviceRecord, Cancellation<'a>),
}

/// 消息追加核心事务编排（统一承接用户消息与四类助手消息的落库）：
/// 1. 事务外校验用户 ID、UUID、正文 UTF-8 字节长度（1..=65536）与 schema 就绪状态；
/// 2. `read_locked` 悲观锁定对话行 -> 首次 `authorize` -> 锁定群组知识成员资格（如适用）；
/// 3. 核对助手写入类型与对话用途严格匹配，并执行写入前领域加锁与守卫（群组草稿、技能代数、审核建议）；
/// 4. 计算 `next_sequence` 并对助手写入执行乐观序号 CAS（`sequence == expected_sequence + 1`）；
/// 5. 写入前执行 `verify_knowledge`，插入消息并 `touch` 更新时间；
/// 6. 提交前执行二次鉴权、二次 `verify_knowledge`、无锁复核群组/审核证据并检查取消信号；
/// 7. 全部通过后 `commit`，任一环节失败立即 `rollback`。
fn run_append_inner(
    tx: &impl MessageTransaction,
    user: i64,
    id: &str,
    content: &str,
    assistant: Option<&AssistantInput>,
    knowledge: bool,
    snapshot: Option<&[serde_json::Value]>,
    skill_generation: Option<i64>,
    evidence: Option<EvidenceGuard<'_>>,
    policy: &ModerationPolicy,
) -> Result<UserMessage, Error> {
    // 事务外前置校验：避免非法或超长（>64KiB UTF-8 字节）载荷触达数据库。
    if !(1..=MAX_SAFE_ID).contains(&user) {
        return Err(Error::Invalid);
    }
    if !valid_uuid(id) {
        return Err(Error::NotFound);
    }
    if content.is_empty() || content.len() > 65536 {
        return Err(Error::Invalid);
    }
    tx.check_schema()?;
    let result = (|| {
        // 悲观锁定对话行以串行化同一对话下的并发序号分配与删除/写入操作。
        let record = tx.read_locked(user, id)?.ok_or(Error::NotFound)?;
        let scope = record.validated_scope()?;
        tx.authorize(user, &scope, policy)?;
        tx.lock_knowledge_scope(user, &scope)?;
        // 阻止将普通助手写入路由到知识对话，或将知识助手写入路由到非知识对话。
        if assistant.is_some() && ((scope.purpose == "knowledge") != knowledge) {
            return Err(Error::Conflict);
        }
        // 强约束 `group` / `moderation` 助手写入必须携带对应的证据守卫，防止绕过证据核验。
        if assistant.is_some() {
            if (scope.purpose == "group") != matches!(evidence, Some(EvidenceGuard::Group(..)))
                || (scope.purpose == "moderation")
                    != matches!(evidence, Some(EvidenceGuard::Moderation(..)))
            {
                return Err(Error::Conflict);
            }
        }
        // 写入前加锁守卫顺序：群组草稿锁 -> 技能配置锁 -> 审核目标锁（固定顺序以降低死锁风险）。
        if let Some(EvidenceGuard::Group(draft, _)) = evidence {
            tx.guard_group_draft(user, scope.group_id.ok_or(Error::Conflict)?, draft, true)?;
        }
        if knowledge || (assistant.is_some() && scope.purpose == "writing") || evidence.is_some() {
            tx.guard_knowledge_skill(
                user,
                &scope,
                skill_generation.ok_or(Error::Invalid)?,
                policy,
            )?;
        }
        if let Some(EvidenceGuard::Moderation(record, _)) = evidence {
            tx.guard_moderation_advice(user, record, true)?;
        }
        // 分配下一条消息序号；助手消息须严格匹配 `expected_sequence + 1` 以防并发插队导致答非所问。
        let sequence = tx.next_sequence(id)?;
        if !(1..=9_999_999_999).contains(&sequence) {
            return Err(Error::Store);
        }
        if assistant.is_some_and(|input| sequence != input.expected_sequence + 1) {
            return Err(Error::Conflict);
        }
        // 封装知识写入校验闭包，将在消息插入前与提交前各执行一次，封堵引用源或文档运行态并发变更窗口。
        let verify_knowledge = || {
            if let Some(EvidenceGuard::Knowledge {
                scope: expected, document_run, ..
            }) = evidence
            {
                let source_scope = scope.knowledge_source_scope()?;
                if source_scope != expected {
                    return Err(Error::Conflict);
                }
                if let Some(run) = document_run {
                    tx.guard_document_run(user, source_scope, run)?;
                }
                tx.restore_knowledge_for_write(user, source_scope, content)?;
                if let Some(snapshot) = snapshot {
                    check_context_snapshot(tx, user, id, source_scope, snapshot)?;
                }
                if let Some(run) = document_run {
                    tx.guard_document_run(user, source_scope, run)?;
                }
            }
            Ok(())
        };
        verify_knowledge()?;
        let message_id = uuid::Uuid::new_v4().to_string();
        tx.insert_message(id, &message_id, sequence, content, assistant)?;
        tx.touch(user, id)?;
        // 提交前二次复核：依次复验用户权限、知识源/上下文快照、群组草稿/审核目标证据以及外部取消信号。
        tx.authorize(user, &scope, policy)?;
        verify_knowledge()?;
        if let Some(evidence) = evidence {
            let cancel = match evidence {
                EvidenceGuard::Generation(cancel) | EvidenceGuard::Knowledge { cancel, .. } => {
                    cancel
                }
                EvidenceGuard::Group(draft, cancel) => {
                    tx.guard_group_draft(
                        user,
                        scope.group_id.ok_or(Error::Conflict)?,
                        draft,
                        false,
                    )?;
                    cancel
                }
                EvidenceGuard::Moderation(record, cancel) => {
                    tx.guard_moderation_advice(user, record, false)?;
                    cancel
                }
            };
            // 若调用方已发出取消信号（例如客户端断开或任务中止），放弃提交并回滚。
            if cancel.is_some_and(|signal| *signal.borrow()) {
                return Err(Error::SchemaUnavailable);
            }
        }
        Ok(UserMessage {
            message_id,
            conversation_id: id.to_owned(),
            sequence_no: sequence,
            role: if assistant.is_some() {
                "assistant"
            } else {
                "user"
            },
        })
    })();
    match result {
        Ok(message) => {
            tx.commit()?;
            Ok(message)
        }
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}

/// 统一的对话创建（`input = Some`）与读取（`input = None`）事务编排：
/// 创建路径采用“首次鉴权 -> 锁定知识群组成员 -> 插入 -> 回读校验作用域 -> 二次鉴权 -> 提交”流程，
/// 确保权限在事务中途被撤销时能可靠回滚。
fn run(
    tx: &impl Transaction,
    user: i64,
    id: &str,
    input: Option<Input>,
    policy: &ModerationPolicy,
) -> Result<Record, Error> {
    if !(1..=MAX_SAFE_ID).contains(&user) {
        return Err(Error::Invalid);
    }
    if !valid_uuid(id) {
        return Err(Error::NotFound);
    }
    let input = input.map(validate).transpose()?;
    tx.check_schema()?;
    let result = (|| {
        if let Some(ref input) = input {
            tx.authorize(user, input, policy)?;
            tx.lock_knowledge_scope(user, input)?;
            tx.insert(user, id, input)?;
        }
        let record = tx.read(user, id)?.ok_or(Error::NotFound)?;
        let scope = record.validated_scope()?;
        // 读取或创建回读后再次鉴权，防止权限在插入/读取窗口内被撤销。
        tx.authorize(user, &scope, policy)?;
        Ok(record)
    })();
    match result {
        Ok(record) => {
            tx.commit()?;
            Ok(record)
        }
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}

/// 基于独占 Oracle 连接实现的对话存储事务包装器，承载四类事务 trait 的具体 SQL/行锁执行。
struct OracleConversation<'a>(&'a oracle::Connection);

/// 在悲观锁与双重审核证据校验下保存用户对单条审核建议消息的反馈评分：
/// 流程：校验 UUID 与评分枚举 -> 锁定自有对话 -> 审核权限校验 -> 解码原审核建议并加锁复核目标内容 ->
/// 检查反馈表已部署并执行写入（最多影响 1 行） -> 二次鉴权与无锁复核审核建议 -> 提交或回滚。
fn save_moderation_feedback(
    connection: &oracle::Connection,
    actor: i64,
    id: &str,
    message_id: &str,
    rating: &str,
    policy: &ModerationPolicy,
) -> Result<(), Error> {
    if !valid_uuid(id) || !valid_uuid(message_id) {
        return Err(Error::NotFound);
    }
    if !feedback::valid_rating(rating) {
        return Err(Error::Invalid);
    }
    let tx = OracleConversation(connection);
    tx.check_schema()?;
    let sql = feedback::queries();
    let result = (|| {
        // 先锁定当前用户拥有的目标审核对话，防止反馈写入与对话删除/变更竞态。
        let locked = feedback::optional_text(
            connection,
            &sql.lock,
            &[("conversation_id", &id), ("owner_user_id", &actor)],
        )?;
        if locked.as_deref() != Some(id) {
            return Err(Error::NotFound);
        }
        let scope = Input {
            purpose: "moderation".into(),
            group_id: None,
            knowledge_scope: ScopeName::Public,
            title: String::new(),
        };
        tx.authorize(actor, &scope, policy)?;
        // 读取目标消息原文并解析为审核建议结构，仅允许对未失效的审核建议评分。
        let content = feedback::optional_text(
            connection,
            &sql.message,
            &[("conversation_id", &id), ("message_id", &message_id)],
        )?
        .ok_or(Error::NotFound)?;
        let record = super::moderation_advice::decode_record(&content).ok_or(Error::Conflict)?;
        // 加锁复核该建议对应的审核目标仍有效且未漂移。
        super::moderation_advice::current_advice(connection, actor, &record, true)?;
        if !feedback::table_present(connection)? {
            return Err(Error::SchemaUnavailable);
        }
        let affected = OracleTx::new(connection)
            .execute(
                &sql.save,
                BindMap::from([
                    ("message_id".into(), DbValue::String(message_id.into())),
                    ("rating".into(), DbValue::String(rating.into())),
                ]),
            )
            .map_err(|_| Error::SchemaUnavailable)?
            .rows_affected;
        // 幂等 UPSERT/UPDATE 最多只允许影响 1 行，超出说明主键/约束异常。
        if affected > 1 {
            return Err(Error::SchemaUnavailable);
        }
        // 提交前二次复核审核权限与审核建议有效性，阻断并发撤销或目标内容突变。
        tx.authorize(actor, &scope, policy)?;
        super::moderation_advice::current_advice(connection, actor, &record, false)?;
        Ok(())
    })();
    match result {
        Ok(()) => tx.commit().map_err(|_| Error::SchemaUnavailable),
        Err(error) => {
            tx.rollback().map_err(|_| Error::SchemaUnavailable)?;
            // 审核反馈能力为可选扩展表，底层存储异常统一收敛为 `SchemaUnavailable` 供前端温和降级。
            if error == Error::Store {
                Err(Error::SchemaUnavailable)
            } else {
                Err(error)
            }
        }
    }
}

// `OracleConversation` 的游标分页列表查询实现。
impl ListingTransaction for OracleConversation<'_> {
    // 按 `conversation_id ASC` 查询当前用户拥有的候选对话；在 SQL 层预先下推用途/群组/知识范围/目标标题过滤
    // 以及各类可见性条件（群组成员资格、群组 admin 权限函数、审核开关），随后再交由上层做逐条二次鉴权。
    fn candidates(
        &self,
        user: i64,
        after: &str,
        limit: i64,
        moderation_allowed: bool,
        purpose: &str,
        group_id: Option<i64>,
        knowledge_scope: Option<ScopeName>,
        target_title: &str,
    ) -> Result<Vec<Record>, Error> {
        let values = bind_values(BindMap::from([
            ("owner_user_id".into(), DbValue::I64(user)),
            (
                "after_id".into(),
                if after.is_empty() {
                    DbValue::Null
                } else {
                    DbValue::String(after.into())
                },
            ),
            (
                "moderation_allowed".into(),
                DbValue::I64(i64::from(moderation_allowed)),
            ),
            ("row_limit".into(), DbValue::I64(limit)),
            (
                "target_title".into(),
                if target_title.is_empty() {
                    DbValue::Null
                } else {
                    DbValue::String(target_title.into())
                },
            ),
            (
                "group_id".into(),
                group_id.map_or(DbValue::Null, DbValue::I64),
            ),
            (
                "knowledge_scope".into(),
                knowledge_scope.map_or(DbValue::Null, |scope| {
                    DbValue::String(scope.as_str().into())
                }),
            ),
            (
                "purpose".into(),
                if purpose.is_empty() {
                    DbValue::Null
                } else {
                    DbValue::String(purpose.into())
                },
            ),
        ]));
        let rows = self.0.query_named("SELECT c.conversation_id,c.owner_user_id,c.purpose,c.group_id,c.knowledge_scope,c.title,c.created_at,c.updated_at
            FROM n_ai_conversations c WHERE c.owner_user_id=:owner_user_id
              AND (:after_id IS NULL OR c.conversation_id>:after_id)
              AND (:purpose IS NULL OR c.purpose=:purpose)
              AND (:group_id IS NULL OR c.group_id=:group_id)
              AND (:knowledge_scope IS NULL OR (c.purpose='knowledge' AND c.knowledge_scope=:knowledge_scope))
              AND (:target_title IS NULL OR (c.title=:target_title AND c.group_id IS NULL))
              AND (c.purpose='writing' OR (c.purpose='knowledge' AND (c.knowledge_scope<>'group' OR EXISTS (
                SELECT 1 FROM n_group_members gm JOIN n_groups g ON g.group_id=gm.group_id AND g.is_active=1 AND g.is_deleted=0
                WHERE gm.group_id=c.group_id AND gm.user_id=:owner_user_id AND gm.status='active')))
                OR (c.purpose='group' AND fn_has_group_permission(:owner_user_id,c.group_id,'admin')=1)
                OR (c.purpose='moderation' AND :moderation_allowed=1))
            ORDER BY c.conversation_id ASC FETCH FIRST :row_limit ROWS ONLY", &bind_refs(&values)).map_err(|_| Error::Store)?;
        rows.map(|row| {
            let row =
                oracle_row_to_db_row(&row.map_err(|_| Error::Store)?).map_err(|_| Error::Store)?;
            // 防御性校验返回行归属，防止异常结果集跨用户泄露。
            if row_number(&row, "OWNER_USER_ID") != user {
                return Err(Error::Store);
            }
            record_from_row(&row)
        })
        .collect()
    }
}

// `OracleConversation` 的基础事务实现：schema 就绪检查、按用途鉴权、对话插入、行锁及知识源还原。
impl Transaction for OracleConversation<'_> {
    fn check_schema(&self) -> Result<(), Error> {
        // 通过 `readiness` 快照确认 `ai-conversations` 相关表、列与函数完整就绪。
        let snapshot = readiness::collect_ai_conversation_snapshot(self.0)
            .map_err(|_| Error::SchemaUnavailable)?;
        readiness::validate_feature_snapshot(&snapshot, "ai-conversations")
            .map_err(|_| Error::SchemaUnavailable)
    }
    fn authorize(&self, user: i64, input: &Input, policy: &ModerationPolicy) -> Result<(), Error> {
        match input.purpose.as_str() {
            "knowledge" if input.knowledge_scope == ScopeName::Group => {
                // 群组知识对话要求用户为目标群组有效成员。
                let group_id = input.group_id.ok_or(Error::Store)?;
                knowledge_source::check_membership(self.0, user, group_id).map_err(source_error)?;
            }
            "group" => {
                // 群组助手（简报/草稿）对话要求用户拥有该群组 `admin` 权限（经数据库函数实时判定）。
                let values = bind_values(BindMap::from([
                    ("user_id".into(), DbValue::I64(user)),
                    (
                        "group_id".into(),
                        DbValue::I64(input.group_id.ok_or(Error::Store)?),
                    ),
                    ("role".into(), DbValue::String("admin".into())),
                ]));
                let allowed = self.0.query_row_as_named::<Option<i64>>("SELECT fn_has_group_permission(:user_id,:group_id,:role) AS allowed FROM dual", &bind_refs(&values)).map_err(|_| Error::Store)?;
                if allowed != Some(1) {
                    return Err(Error::Forbidden);
                }
            }
            "moderation" => {
                // 审核对话要求命中配置传入的 `ModerationPolicy`（全员开关或活跃账号白名单）。
                if !policy.allows(self.0, user).map_err(|_| Error::Store)? {
                    return Err(Error::Forbidden);
                }
            }
            // `writing` 与公开/个人范围的 `knowledge` 对话对已认证的所有者直接放行。
            _ => {}
        }
        Ok(())
    }
    fn insert(&self, user: i64, id: &str, input: &Input) -> Result<(), Error> {
        // 空标题统一落为 SQL `NULL`，保持 Oracle 空串与 `NULL` 语义一致。
        let binds = BindMap::from([
            ("conversation_id".into(), DbValue::String(id.into())),
            ("owner_user_id".into(), DbValue::I64(user)),
            ("purpose".into(), DbValue::String(input.purpose.clone())),
            (
                "group_id".into(),
                input.group_id.map(DbValue::I64).unwrap_or(DbValue::Null),
            ),
            (
                "knowledge_scope".into(),
                DbValue::String(input.knowledge_scope.as_str().into()),
            ),
            (
                "title".into(),
                if input.title.is_empty() {
                    DbValue::Null
                } else {
                    DbValue::String(input.title.clone())
                },
            ),
        ]);
        let result = OracleTx::new(self.0).execute("INSERT INTO n_ai_conversations (conversation_id,owner_user_id,purpose,group_id,knowledge_scope,title) VALUES (:conversation_id,:owner_user_id,:purpose,:group_id,:knowledge_scope,:title)", binds).map_err(|_| Error::Store)?;
        if result.rows_affected != 1 {
            return Err(Error::Store);
        }
        Ok(())
    }
    fn read(&self, user: i64, id: &str) -> Result<Option<Record>, Error> {
        self.read_owned(user, id, false)
    }
    fn commit(&self) -> Result<(), Error> {
        OracleTx::new(self.0).commit().map_err(|_| Error::Store)
    }
    fn rollback(&self) -> Result<(), Error> {
        OracleTx::new(self.0).rollback().map_err(|_| Error::Store)
    }
    fn lock_knowledge_scope(&self, user: i64, input: &Input) -> Result<(), Error> {
        // 群组知识对话写操作前锁定用户在 `n_group_members` 的成员行，防止事务期间并发移出群组。
        if let ("knowledge", ScopeName::Group, Some(group_id)) = (
            input.purpose.as_str(),
            input.knowledge_scope,
            input.group_id,
        ) {
            knowledge_source::lock_group_membership(self.0, user, group_id)
                .map_err(source_error)?;
        }
        Ok(())
    }
    fn restore_knowledge(
        &self,
        user: i64,
        scope: Scope,
        content: &str,
    ) -> Result<Option<super::knowledge_history::Restored>, Error> {
        use super::knowledge_history::{HistoryError, restore};
        // 读路径水合引用源：要求公开范围与 `dependencies` 存在性契约严格匹配；
        // 格式异常或源版本变化温和降级为 `Ok(None)`，权限拒绝与底层故障则直接上抛。
        match restore(content, |refs| {
            knowledge_source::hydrate_scoped_sources(self.0, user, scope, refs)
                .map_err(history_source_error)
        }) {
            Ok(restored) if (scope == Scope::Public) == restored.dependencies.is_none() => {
                Ok(Some(restored))
            }
            Ok(_) => Ok(None),
            Err(HistoryError::Invalid | HistoryError::SourceChanged) => Ok(None),
            Err(HistoryError::Forbidden) => Err(Error::Forbidden),
            Err(HistoryError::Store) => Err(Error::Store),
        }
    }
    fn restore_knowledge_for_write(
        &self,
        user: i64,
        scope: Scope,
        content: &str,
    ) -> Result<super::knowledge_history::Restored, Error> {
        // 借助外部 `document_error` 保留文档校验的细粒度错误（如 `Hidden -> NotFound`、`SourceChanged -> Conflict`），
        // 避免穿透 `knowledge_history::restore` 回调后丢失语义。
        let mut document_error = None;
        let restored = super::knowledge_history::restore(content, |refs| {
            // 群组知识写入需先核验所有文档类引用的可见性与版本一致性。
            if let Scope::Group(group_id) = scope {
                if let Err(failure) = super::knowledge_document::check_references(self.0, user, group_id, refs) {
                    use super::knowledge_turn::TurnError;
                    document_error = Some(match failure {
                        TurnError::Hidden => Error::NotFound,
                        TurnError::SourceChanged => Error::Conflict,
                        _ => Error::SchemaUnavailable,
                    });
                    return Err(super::knowledge_history::HistoryError::Store);
                }
            }
            // 公开知识若引用了平台条款（`kind == "terms"`），需对公开条款权威表加锁读取，防止条款版本并发切换。
            if scope == Scope::Public && refs.iter().any(|r| r.kind == "terms") {
                let raw: serde_json::Value = serde_json::from_str(include_str!(
                    "../../contracts/requirements/ai-public-terms-catalog.json"
                ))
                .map_err(|_| super::knowledge_history::HistoryError::Store)?;
                super::public_terms_authority::read_from_oracle_locked(self.0, user, &raw)
                    .map_err(|_| super::knowledge_history::HistoryError::Store)?;
            }
            knowledge_source::hydrate_scoped_sources(self.0, user, scope, refs)
                .map_err(history_source_error)
        })
        .map_err(|error| match error {
            super::knowledge_history::HistoryError::Forbidden => Error::Forbidden,
            // 非公开范围在写入瞬间检测到源变更映射为 `Conflict` 便于上层提示重试。
            super::knowledge_history::HistoryError::SourceChanged if scope != Scope::Public => {
                Error::Conflict
            }
            _ => Error::Store,
        });
        match document_error {
            Some(error) => Err(error),
            None => restored,
        }
    }
}

/// 将 `knowledge_source` 层错误映射为对话存储错误（成员锁争用 -> `Conflict`）。
fn source_error(error: knowledge_source::Error) -> Error {
    match error {
        knowledge_source::Error::Forbidden => Error::Forbidden,
        knowledge_source::Error::Contended => Error::Conflict,
        _ => Error::Store,
    }
}

/// 将 `knowledge_source` 层错误映射为 `knowledge_history::HistoryError`。
fn history_source_error(error: knowledge_source::Error) -> super::knowledge_history::HistoryError {
    use super::knowledge_history::HistoryError;
    match error {
        knowledge_source::Error::Forbidden => HistoryError::Forbidden,
        _ => HistoryError::Store,
    }
}

/// 将数据库查询行反序列化为 `Record`，并强校验持久层不变量：
/// 非 `knowledge` 对话在表中必须固定存储 `knowledge_scope = public`，且在对外结构中隐藏该字段（设为 `None`）。
fn record_from_row(row: &crate::db::row::DbRow) -> Result<Record, Error> {
    let purpose = row_text(row, "PURPOSE");
    let stored_scope = ScopeName::parse(&row_text(row, "KNOWLEDGE_SCOPE")).ok_or(Error::Store)?;
    if purpose != "knowledge" && stored_scope != ScopeName::Public {
        return Err(Error::Store);
    }
    Ok(Record {
        id: row_text(row, "CONVERSATION_ID"),
        knowledge_scope: (purpose == "knowledge").then_some(stored_scope),
        purpose,
        group_id: nullable_text(row, "GROUP_ID").map(|_| row_number(row, "GROUP_ID")),
        title: nullable_text(row, "TITLE"),
        created_at: nullable_text(row, "CREATED_AT")
            .map(|s| profile_date(&s))
            .unwrap_or_default(),
        updated_at: nullable_text(row, "UPDATED_AT")
            .map(|s| profile_date(&s))
            .unwrap_or_default(),
    })
}

// `OracleConversation` 私有查询辅助方法。
impl OracleConversation<'_> {
    /// 按 `(conversation_id, owner_user_id)` 精确查询自有对话；`lock=true` 时附加 `FOR UPDATE` 行锁，
    /// 并断言结果最多 1 行（超过 1 行视为主键异常并返回 `Error::Store`）。
    fn read_owned(&self, user: i64, id: &str, lock: bool) -> Result<Option<Record>, Error> {
        let values = bind_values(BindMap::from([
            ("conversation_id".into(), DbValue::String(id.into())),
            ("owner_user_id".into(), DbValue::I64(user)),
        ]));
        let query = if lock {
            "SELECT conversation_id,purpose,group_id,knowledge_scope,title,created_at,updated_at FROM n_ai_conversations WHERE conversation_id=:conversation_id AND owner_user_id=:owner_user_id FOR UPDATE"
        } else {
            "SELECT conversation_id,purpose,group_id,knowledge_scope,title,created_at,updated_at FROM n_ai_conversations WHERE conversation_id=:conversation_id AND owner_user_id=:owner_user_id"
        };
        let mut rows = self
            .0
            .query_named(query, &bind_refs(&values))
            .map_err(|_| Error::Store)?;
        let Some(row) = rows.next().transpose().map_err(|_| Error::Store)? else {
            return Ok(None);
        };
        let row = oracle_row_to_db_row(&row).map_err(|_| Error::Store)?;
        if rows.next().is_some() {
            return Err(Error::Store);
        }
        record_from_row(&row).map(Some)
    }
}

// `OracleConversation` 的写事务与领域守卫实现。
impl MessageTransaction for OracleConversation<'_> {
    fn guard_moderation_advice(
        &self,
        actor: i64,
        record: &super::moderation_advice::AdviceRecord,
        lock: bool,
    ) -> Result<(), Error> {
        super::moderation_advice::current_advice(self.0, actor, record, lock).map(|_| ())
    }
    fn guard_document_run(&self, user: i64, scope: Scope, run: &DocumentRun) -> Result<(), Error> {
        run.check(self.0, user, scope).map_err(|error| match error {
            super::knowledge_turn::TurnError::Session => Error::Session,
            super::knowledge_turn::TurnError::Forbidden => Error::Forbidden,
            _ => Error::SchemaUnavailable,
        })
    }
    fn guard_group_draft(
        &self,
        actor: i64,
        group: i64,
        draft: &super::group_draft::DraftRecord,
        lock: bool,
    ) -> Result<(), Error> {
        // 首次进入守卫时先锁定 `n_groups` 对应群组行，再重新核验草稿引用的群组证据摘要未变更。
        if lock {
            self.0
                .query_row_as_named::<i64>(
                    "SELECT group_id FROM n_groups WHERE group_id=:group_id FOR UPDATE",
                    &[("group_id", &group)],
                )
                .map_err(|_| Error::Store)?;
        }
        super::group_draft::recheck(self.0, actor, group, draft).map(|_| ())
    }
    fn guard_knowledge_skill(
        &self,
        user: i64,
        scope: &Input,
        generation: i64,
        policy: &ModerationPolicy,
    ) -> Result<(), Error> {
        // 对技能配置表加行锁加载最新配置，保证配置代数与技能启用状态在提交前不被并发改写。
        let config = super::skill_config_store::lock_from_oracle(self.0, user)
            .map_err(|_| Error::SchemaUnavailable)?;
        verify_locked_knowledge_skill(self, user, scope, generation, policy, config)
    }
    fn read_locked(&self, user: i64, id: &str) -> Result<Option<Record>, Error> {
        self.read_owned(user, id, true)
    }
    fn delete(&self, user: i64, id: &str) -> Result<(), Error> {
        let binds = BindMap::from([
            ("conversation_id".into(), DbValue::String(id.into())),
            ("owner_user_id".into(), DbValue::I64(user)),
        ]);
        let result = OracleTx::new(self.0).execute("DELETE FROM n_ai_conversations WHERE conversation_id=:conversation_id AND owner_user_id=:owner_user_id", binds).map_err(|_| Error::Store)?;
        if result.rows_affected != 1 {
            return Err(Error::Store);
        }
        Ok(())
    }
    fn next_sequence(&self, id: &str) -> Result<i64, Error> {
        let values = bind_values(BindMap::from([(
            "conversation_id".into(),
            DbValue::String(id.into()),
        )]));
        self.0.query_row_as_named::<i64>("SELECT NVL(MAX(sequence_no),0)+1 AS next_sequence FROM n_ai_messages WHERE conversation_id=:conversation_id", &bind_refs(&values)).map_err(|_| Error::Store)
    }
    fn insert_message(
        &self,
        id: &str,
        message_id: &str,
        sequence: i64,
        content: &str,
        assistant: Option<&AssistantInput>,
    ) -> Result<(), Error> {
        use oracle::sql_type::{Clob, ToSql};
        use std::io::Write;
        // 显式分配临时 Oracle CLOB 写入消息内容，避免超过 4000 字节的 UTF-8 正文或结构化 JSON 触发 VARCHAR2 长度限制。
        let mut clob = Clob::new(self.0).map_err(|_| Error::Store)?;
        clob.write_all(content.as_bytes())
            .map_err(|_| Error::Store)?;
        let role = if assistant.is_some() {
            "assistant"
        } else {
            "user"
        };
        let model_id = assistant.map(|input| input.model_id.clone());
        let model_version = assistant.and_then(|input| input.model_version.clone());
        let revision = assistant.map(|input| input.config_revision);
        let binds: &[(&str, &dyn ToSql)] = &[
            ("message_id", &message_id),
            ("conversation_id", &id),
            ("sequence_no", &sequence),
            ("role", &role),
            ("content", &clob),
            ("model_id", &model_id),
            ("model_version", &model_version),
            ("config_revision", &revision),
        ];
        let result = self.0.execute_named("INSERT INTO n_ai_messages (message_id,conversation_id,sequence_no,role,content,model_id,model_version,config_revision) VALUES (:message_id,:conversation_id,:sequence_no,:role,:content,:model_id,:model_version,:config_revision)", binds).map_err(|_| Error::Store)?;
        if result.row_count().map_err(|_| Error::Store)? != 1 {
            return Err(Error::Store);
        }
        Ok(())
    }
    fn touch(&self, user: i64, id: &str) -> Result<(), Error> {
        let binds = BindMap::from([
            ("conversation_id".into(), DbValue::String(id.into())),
            ("owner_user_id".into(), DbValue::I64(user)),
        ]);
        let result = OracleTx::new(self.0).execute("UPDATE n_ai_conversations SET updated_at=CURRENT_TIMESTAMP WHERE conversation_id=:conversation_id AND owner_user_id=:owner_user_id", binds).map_err(|_| Error::Store)?;
        if result.rows_affected != 1 {
            return Err(Error::Store);
        }
        Ok(())
    }
}

// `OracleConversation` 的历史消息读取与用途还原实现。
impl HistoryTransaction for OracleConversation<'_> {
    fn feedback_table_present(&self) -> Result<bool, Error> {
        feedback::table_present(self.0)
    }
    fn read_moderation_rating(&self, id: &str) -> Result<Option<String>, Error> {
        feedback::read_rating(self.0, id)
    }
    fn restore_moderation_advice(
        &self,
        actor: i64,
        record: &super::moderation_advice::AdviceRecord,
    ) -> Result<serde_json::Value, Error> {
        // 读路径无锁复核审核建议：目标内容变动或依赖不可用时降级为 `Value::Null`，由上层替换为失效提示。
        match super::moderation_advice::current_advice(self.0, actor, record, false) {
            Err(Error::SchemaUnavailable | Error::Conflict) => Ok(serde_json::Value::Null),
            other => other,
        }
    }
    fn restore_group_draft(
        &self,
        actor: i64,
        group: i64,
        draft: &super::group_draft::DraftRecord,
    ) -> Result<Option<Vec<super::group_draft::GroupSource>>, Error> {
        // 读路径复核群组草稿证据：权限不足或群组源数据已变动时温和降级为 `Ok(None)`。
        match super::group_draft::recheck(self.0, actor, group, draft) {
            Ok(data) => Ok(Some(
                data.examples
                    .into_iter()
                    .map(|example| super::group_draft::GroupSource {
                        kind: example.kind,
                        source_id: example.source_id,
                        post_id: example.post_id,
                    })
                    .collect(),
            )),
            Err(Error::Forbidden | Error::Conflict) => Ok(None),
            Err(error) => Err(error),
        }
    }
    fn messages(
        &self,
        user: i64,
        id: &str,
        after: i64,
        before: i64,
        limit: i64,
        newest: bool,
    ) -> Result<Vec<HistoryMessage>, Error> {
        // 根据游标模式选择过滤条件与排序：
        // - `before > 0`：内层倒序取紧邻 `before` 之前的 `limit` 条，外层再按 `sequence_no ASC` 排正；
        // - `newest = true`：直接按 `DESC` 返回，便于上层对知识历史截断连续有效后缀后再翻转；
        // - 其余情况（正向 `after` 翻页）：按 `sequence_no ASC` 返回。
        let (cursor_name, cursor, predicate) = if before > 0 {
            ("before_sequence", before, "<:before_sequence")
        } else {
            ("after_sequence", after, ">:after_sequence")
        };
        let values = bind_values(BindMap::from([
            ("conversation_id".into(), DbValue::String(id.into())),
            ("owner_user_id".into(), DbValue::I64(user)),
            (cursor_name.into(), DbValue::I64(cursor)),
            ("row_limit".into(), DbValue::I64(limit)),
        ]));
        let order = if newest || before > 0 { "DESC" } else { "ASC" };
        // 关联 `n_ai_conversations` 在 SQL 层二次锁定 `owner_user_id` 归属。
        let query = format!(
            "SELECT m.message_id,m.conversation_id,m.sequence_no,m.role,m.content,m.model_id,m.model_version,m.config_revision,m.created_at FROM n_ai_messages m JOIN n_ai_conversations c ON c.conversation_id=m.conversation_id WHERE m.conversation_id=:conversation_id AND c.owner_user_id=:owner_user_id AND m.sequence_no{predicate} ORDER BY m.sequence_no {order} FETCH FIRST :row_limit ROWS ONLY"
        );
        let query = if before > 0 {
            format!("SELECT * FROM ({query}) ORDER BY sequence_no ASC")
        } else {
            query
        };
        let rows = self
            .0
            .query_named(&query, &bind_refs(&values))
            .map_err(|_| Error::Store)?;
        rows.map(|row| {
            let row =
                oracle_row_to_db_row(&row.map_err(|_| Error::Store)?).map_err(|_| Error::Store)?;
            let content = row
                .get("CONTENT")
                .and_then(DbValue::as_str)
                .ok_or(Error::Store)?
                .to_owned();
            let revision =
                nullable_text(&row, "CONFIG_REVISION").map(|_| row_number(&row, "CONFIG_REVISION"));
            Ok(HistoryMessage {
                message_id: row_text(&row, "MESSAGE_ID"),
                conversation_id: row_text(&row, "CONVERSATION_ID"),
                sequence_no: row_number(&row, "SEQUENCE_NO"),
                role: row_text(&row, "ROLE"),
                content,
                model_id: nullable_text(&row, "MODEL_ID"),
                model_version: nullable_text(&row, "MODEL_VERSION"),
                config_revision: revision,
                created_at: nullable_text(&row, "CREATED_AT")
                    .map(|s| profile_date(&s))
                    .unwrap_or_default(),
                citations: None,
                knowledge_dependencies: None,
                group_sources: None,
                group_tools: None,
                moderation_advice: None,
                moderation_feedback: None,
            })
        })
        .collect()
    }
}

/// 为已认证用户生成新 UUIDv4 并在事务双重鉴权保护下创建对话记录。
pub fn create(
    connection: &oracle::Connection,
    user: i64,
    input: Input,
    policy: &ModerationPolicy,
) -> Result<Record, Error> {
    run(
        &OracleConversation(connection),
        user,
        &uuid::Uuid::new_v4().to_string(),
        Some(input),
        policy,
    )
}

/// 读取当前用户拥有的单条对话记录并实时复核其访问权限。
pub fn read(
    connection: &oracle::Connection,
    user: i64,
    id: &str,
    policy: &ModerationPolicy,
) -> Result<Record, Error> {
    run(&OracleConversation(connection), user, id, None, policy)
}

/// Authenticated callers provide a dedicated connection and an owned conversation ID.
/// 基于调用方提供的技能注册表为指定自有对话解析可用技能（含实时权限校验）。
pub fn select_conversation_skill(
    connection: &oracle::Connection,
    registry: &super::skill_selection::Registry,
    user: i64,
    id: &str,
    skill_id: Option<&str>,
    policy: &ModerationPolicy,
) -> Result<super::skill_selection::Selection, super::skill_selection::Error> {
    run_select_conversation_skill(
        &OracleConversation(connection),
        registry,
        user,
        id,
        skill_id,
        policy,
    )
}

/// The caller supplies an authenticated identity and a dedicated connection.
/// 从 Oracle 加载当前用户的最新技能配置（含配置代数 `generation`），并据此为目标对话选择技能。
pub fn select_configured_conversation_skill(
    connection: &oracle::Connection,
    user: i64,
    id: &str,
    skill_id: Option<&str>,
    policy: &ModerationPolicy,
) -> Result<ConfiguredSkillSelection, super::skill_selection::Error> {
    run_select_configured_skill(
        &OracleConversation(connection),
        &super::skill_config_store::OracleReader(connection),
        user,
        id,
        skill_id,
        policy,
    )
}

/// Lists owned conversations after filtering and rechecking their current permissions.
/// 按给定过滤条件与游标分页列出当前用户拥有的可见对话，自动过滤权限已撤销的记录。
pub fn list_conversations(
    connection: &oracle::Connection,
    user: i64,
    after: &str,
    limit: i64,
    purpose: &str,
    group_id: Option<i64>,
    knowledge_scope: Option<ScopeName>,
    target_title: &str,
    policy: &ModerationPolicy,
) -> Result<ConversationPage, Error> {
    run_conversation_listing(
        &OracleConversation(connection),
        user,
        after,
        limit,
        purpose,
        group_id,
        knowledge_scope,
        target_title,
        policy,
    )
}

/// Deletes the owned conversation and its cascading messages after authorization.
/// 锁定并删除自有对话及其级联消息，在提交前二次复核权限防止并发撤销越权。
pub fn delete(
    connection: &oracle::Connection,
    user: i64,
    id: &str,
    policy: &ModerationPolicy,
) -> Result<(), Error> {
    run_delete(&OracleConversation(connection), user, id, policy)
}

/// The caller must authenticate the actor and supply a trusted moderation policy.
/// 向自有对话追加一条用户消息并刷新对话更新时间。
pub fn append_user_message(
    connection: &oracle::Connection,
    user: i64,
    id: &str,
    content: &str,
    policy: &ModerationPolicy,
) -> Result<UserMessage, Error> {
    run_append(&OracleConversation(connection), user, id, content, policy)
}

/// Trusted internal generation only; clients cannot supply assistant metadata.
/// 仅供内部可信生成链路调用：在技能配置代数与取消信号守卫下追加非知识类助手消息。
pub fn append_assistant_message(
    connection: &oracle::Connection,
    user: i64,
    id: &str,
    input: &AssistantInput,
    skill_generation: i64,
    cancel: Cancellation<'_>,
    policy: &ModerationPolicy,
) -> Result<UserMessage, Error> {
    run_append_assistant(
        &OracleConversation(connection),
        user,
        id,
        input,
        skill_generation,
        cancel,
        policy,
    )
}

/// 仅供内部可信知识问答链路调用：在引用源、依赖、上下文快照、文档运行态、技能代数与取消信号多重守卫下持久化知识助手消息。
pub fn append_knowledge_assistant_message(
    connection: &oracle::Connection,
    user: i64,
    id: &str,
    input: &AssistantInput,
    scope: Scope,
    sources: &[Candidate],
    dependencies: Option<&[Candidate]>,
    context_snapshot: &[serde_json::Value],
    document_run: Option<&DocumentRun>,
    skill_generation: i64,
    cancel: Cancellation<'_>,
    policy: &ModerationPolicy,
) -> Result<UserMessage, Error> {
    run_append_knowledge_guarded(
        &OracleConversation(connection),
        user,
        id,
        input,
        scope,
        sources,
        dependencies,
        Some(context_snapshot),
        document_run,
        skill_generation,
        cancel,
        policy,
    )
}

/// The caller must authenticate the actor and supply a trusted moderation policy.
/// 按游标分页读取自有对话历史消息（不含文档型知识还原，遇失效引用时保留占位并降级提示）。
pub fn list_messages(
    connection: &oracle::Connection,
    user: i64,
    id: &str,
    after: i64,
    before: i64,
    limit: i64,
    policy: &ModerationPolicy,
) -> Result<Vec<HistoryMessage>, Error> {
    run_history_ordered(
        &OracleConversation(connection),
        user,
        id,
        after,
        before,
        limit,
        false,
        false,
        policy,
    )
}

/// Internal history window for model inference, returned in chronological order.
/// 获取最近 50 条对话消息作为模型推理上下文，按时间正序返回且对知识对话自动截断至最新连续有效后缀。
pub fn recent_messages(
    connection: &oracle::Connection,
    user: i64,
    id: &str,
    policy: &ModerationPolicy,
) -> Result<Vec<HistoryMessage>, Error> {
    run_recent_history(&OracleConversation(connection), user, id, policy)
}

// 单元测试：基于内存事务替身验证双重鉴权、行锁顺序、技能代数/上下文快照守卫、分页游标隐藏越权项、降级与边界校验。
#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    /// 模拟仅持有群组对话（`user=42, group_id=7`）的事务替身，用于验证技能选择时的所有权与实时权限校验。
    struct SkillFake {
        allowed: bool,
        calls: Cell<usize>,
    }
    /// 模拟动态技能配置读取器，每次 `load` 自增 `GENERATION` 并按 `enabled` 切换 `group-brief` 启用状态。
    struct SkillConfigFake {
        enabled: Cell<bool>,
        calls: Cell<usize>,
    }
    impl super::super::skill_config_store::Reader for SkillConfigFake {
        fn load(
            &self,
        ) -> Result<Vec<crate::db::row::DbRow>, super::super::skill_config_store::Error> {
            self.calls.set(self.calls.get() + 1);
            Ok(vec![crate::db::row::DbRow::from([
                (
                    "GENERATION".into(),
                    DbValue::String(self.calls.get().to_string()),
                ),
                (
                    "ENABLED_IDS".into(),
                    DbValue::String(
                        if self.enabled.get() {
                            r#"["group-brief"]"#
                        } else {
                            "[]"
                        }
                        .into(),
                    ),
                ),
            ])])
        }
    }
    impl Transaction for SkillFake {
        fn check_schema(&self) -> Result<(), Error> {
            Ok(())
        }
        fn authorize(&self, user: i64, input: &Input, _: &ModerationPolicy) -> Result<(), Error> {
            self.calls.set(self.calls.get() + 1);
            if user == 42 && input.purpose == "group" && input.group_id == Some(7) && self.allowed {
                Ok(())
            } else {
                Err(Error::Forbidden)
            }
        }
        fn read(&self, user: i64, id: &str) -> Result<Option<Record>, Error> {
            Ok(if user == 42 {
                Some(Record {
                    id: id.into(),
                    purpose: "group".into(),
                    group_id: Some(7),
                    knowledge_scope: None,
                    title: None,
                    created_at: String::new(),
                    updated_at: String::new(),
                })
            } else {
                None
            })
        }
        fn insert(&self, _: i64, _: &str, _: &Input) -> Result<(), Error> {
            unreachable!()
        }
        fn commit(&self) -> Result<(), Error> {
            unreachable!()
        }
        fn rollback(&self) -> Result<(), Error> {
            unreachable!()
        }
    }
    // 验证技能选择会基于自有对话记录执行实时权限回调，并拒绝无权或非所有者请求。
    #[test]
    fn skill_selection_uses_owned_record_and_current_permission() {
        let reg = super::super::skill_selection::Registry::new(&["group-brief".into()]).unwrap();
        let policy = ModerationPolicy::new("", "");
        let id = "f1b5c80f-a1f4-44d6-898d-a5df6bc18bbb";
        let good = SkillFake {
            allowed: true,
            calls: Cell::new(0),
        };
        let result = run_select_conversation_skill(&good, &reg, 42, id, None, &policy).unwrap();
        assert_eq!(result.id, "group-brief");
        assert_eq!(good.calls.get(), 1);
        let denied = SkillFake {
            allowed: false,
            calls: Cell::new(0),
        };
        assert!(run_select_conversation_skill(&denied, &reg, 42, id, None, &policy).is_err());
        assert!(run_select_conversation_skill(&good, &reg, 43, id, None, &policy).is_err());
    }
    // 验证配置化技能选择每次都会重新读取配置存储，技能被动态禁用后立即返回错误。
    #[test]
    fn configured_skill_selection_reloads_configuration_and_scope() {
        let config = SkillConfigFake {
            enabled: Cell::new(true),
            calls: Cell::new(0),
        };
        let tx = SkillFake {
            allowed: true,
            calls: Cell::new(0),
        };
        let policy = ModerationPolicy::new("", "");
        let id = "f1b5c80f-a1f4-44d6-898d-a5df6bc18bbb";
        let result = run_select_configured_skill(&tx, &config, 42, id, None, &policy).unwrap();
        assert_eq!(result.generation, 1);
        assert_eq!(result.skill.id, "group-brief");
        config.enabled.set(false);
        assert!(run_select_configured_skill(&tx, &config, 42, id, None, &policy).is_err());
        assert_eq!(config.calls.get(), 2);
    }

    /// 模拟包含写作/群组/知识三条对话的列表事务替身，可配置 `fail_group` 区分权限撤销（`Forbidden`）与存储异常（`Store`）。
    struct ListingFake {
        records: Vec<Record>,
        fail_group: bool,
    }
    impl ListingFake {
        fn new(fail_group: bool) -> Self {
            let ids = [
                "0f9da41c-7296-4f51-91f4-141f5c6e3c01",
                "1f9da41c-7296-4f51-91f4-141f5c6e3c01",
                "2f9da41c-7296-4f51-91f4-141f5c6e3c01",
            ];
            let records = ids
                .iter()
                .enumerate()
                .map(|(i, id)| Record {
                    id: (*id).into(),
                    purpose: ["writing", "group", "knowledge"][i].into(),
                    group_id: if i == 1 { Some(7) } else { None },
                    knowledge_scope: (i == 2).then_some(ScopeName::Public),
                    title: Some(["first", "hidden", "third"][i].into()),
                    created_at: String::new(),
                    updated_at: String::new(),
                })
                .collect();
            Self {
                records,
                fail_group,
            }
        }
    }
    impl Transaction for ListingFake {
        fn check_schema(&self) -> Result<(), Error> {
            Ok(())
        }
        fn authorize(&self, _: i64, input: &Input, _: &ModerationPolicy) -> Result<(), Error> {
            match input.purpose.as_str() {
                "moderation" => Err(Error::Forbidden),
                "group" if self.fail_group => Err(Error::Store),
                "group" => Err(Error::Forbidden),
                _ => Ok(()),
            }
        }
        fn insert(&self, _: i64, _: &str, _: &Input) -> Result<(), Error> {
            unreachable!()
        }
        fn read(&self, _: i64, _: &str) -> Result<Option<Record>, Error> {
            unreachable!()
        }
        fn commit(&self) -> Result<(), Error> {
            Ok(())
        }
        fn rollback(&self) -> Result<(), Error> {
            Ok(())
        }
    }
    impl ListingTransaction for ListingFake {
        fn candidates(
            &self,
            user: i64,
            after: &str,
            limit: i64,
            moderation_allowed: bool,
            purpose: &str,
            group_id: Option<i64>,
            knowledge_scope: Option<ScopeName>,
            _target_title: &str,
        ) -> Result<Vec<Record>, Error> {
            assert_eq!(user, 42);
            assert!(!moderation_allowed);
            Ok(self
                .records
                .iter()
                .filter(|r| {
                    r.id.as_str() > after
                        && (purpose.is_empty() || r.purpose == purpose)
                        && (group_id.is_none() || r.group_id == group_id)
                        && (knowledge_scope.is_none() || r.knowledge_scope == knowledge_scope)
                })
                .take(limit as usize)
                .cloned()
                .collect())
        }
    }

    // 验证列表分页会跳过权限已撤销的群组对话、仅用可见项作为 `next_cursor`，且遇到存储错误时立即失败而不是静默吞掉。
    #[test]
    fn listing_filters_revoked_items_and_uses_only_visible_cursor() {
        let tx = ListingFake::new(false);
        let policy = ModerationPolicy::new("", "");
        let first = run_conversation_listing(&tx, 42, "", 1, "", None, None, "", &policy).unwrap();
        assert_eq!(first.items[0].title.as_deref(), Some("first"));
        assert_eq!(
            first.next_cursor.as_deref(),
            Some("0f9da41c-7296-4f51-91f4-141f5c6e3c01")
        );
        let second = run_conversation_listing(
            &tx,
            42,
            first.next_cursor.as_deref().unwrap(),
            1,
            "",
            None,
            None,
            "",
            &policy,
        )
        .unwrap();
        assert_eq!(second.items[0].title.as_deref(), Some("third"));
        assert_eq!(
            second.next_cursor.as_deref(),
            Some("2f9da41c-7296-4f51-91f4-141f5c6e3c01")
        );
        assert_eq!(
            run_conversation_listing(&tx, 42, "invalid", 1, "", None, None, "", &policy),
            Err(Error::Invalid)
        );
        let failed = ListingFake::new(true);
        assert_eq!(
            run_conversation_listing(
                &failed,
                42,
                "1f9da41c-7296-4f51-91f4-141f5c6e3c01",
                1,
                "",
                None,
                None,
                "",
                &policy
            ),
            Ok(ConversationPage {
                items: vec![failed.records[2].clone()],
                next_cursor: None
            })
        );
        assert_eq!(
            run_conversation_listing(
                &failed,
                42,
                "0f9da41c-7296-4f51-91f4-141f5c6e3c01",
                1,
                "",
                None,
                None,
                "",
                &policy
            ),
            Err(Error::Store)
        );
    }

    // 验证 `purpose` 过滤条件在分页裁剪之前生效，避免不匹配用途的记录占用页大小或触发错误分支。
    #[test]
    fn listing_applies_purpose_before_page_limit() {
        let tx = ListingFake::new(true);
        let policy = ModerationPolicy::new("", "");
        let page =
            run_conversation_listing(&tx, 42, "", 1, "knowledge", None, None, "", &policy).unwrap();
        assert_eq!(page.items, vec![tx.records[2].clone()]);
        assert!(page.next_cursor.is_none());
    }

    /// 通用事务事件记录替身：按序收集 `schema/lock/read/authorize/delete/message/commit/rollback` 等事件，
    /// 并通过 `revoked` 模拟“首次鉴权通过、提交前二次鉴权被撤销”的 TOCTOU 竞态。
    struct Fake {
        events: RefCell<Vec<&'static str>>,
        checks: Cell<u32>,
        revoked: bool,
    }
    /// 知识与写作场景事务替身：通过 `history_mode` 与 `revoke` 切换源变更、快照漂移、群组成员撤销及技能代数过期等分支。
    struct KnowledgeFake {
        events: RefCell<Vec<&'static str>>,
        checks: Cell<u32>,
        write_checks: Cell<u32>,
        revoke: bool,
        encoded: String,
        history_mode: &'static str,
        history_checks: Cell<u32>,
    }
    impl Transaction for KnowledgeFake {
        fn check_schema(&self) -> Result<(), Error> {
            Ok(())
        }
        fn authorize(&self, _: i64, input: &Input, _: &ModerationPolicy) -> Result<(), Error> {
            if input.knowledge_scope == ScopeName::Group
                && self.history_mode == "group-revoked"
                && self.write_checks.get() > 0
            {
                return Err(Error::Forbidden);
            }
            Ok(())
        }
        fn insert(&self, _: i64, _: &str, _: &Input) -> Result<(), Error> {
            Ok(())
        }
        fn read(&self, _: i64, id: &str) -> Result<Option<Record>, Error> {
            Ok(Some(Record {
                id: id.into(),
                purpose: if self.history_mode.starts_with("writing-") {
                    "writing"
                } else {
                    "knowledge"
                }
                .into(),
                group_id: self.history_mode.starts_with("group-").then_some(42),
                knowledge_scope: match self.history_mode {
                    mode if mode.starts_with("writing-") => None,
                    mode if mode.starts_with("group-") => Some(ScopeName::Group),
                    _ => Some(ScopeName::Public),
                },
                title: None,
                created_at: String::new(),
                updated_at: String::new(),
            }))
        }
        fn restore_knowledge(
            &self,
            _: i64,
            scope: Scope,
            content: &str,
        ) -> Result<Option<super::super::knowledge_history::Restored>, Error> {
            self.checks.set(self.checks.get() + 1);
            if self.revoke && self.checks.get() > 1 {
                return Err(Error::Store);
            };
            use super::super::knowledge_history::{HistoryError, restore};
            match restore(content, |refs| {
                Ok(refs
                    .iter()
                    .map(|r| super::super::knowledge_source::Source {
                        revision: None,
                        kind: r.kind.clone(),
                        id: r.id,
                        post_id: r.id,
                        group_id: match scope {
                            Scope::Group(id) => id,
                            _ => 0,
                        },
                        content: "public".into(),
                        version: r.version.clone(),
                    })
                    .collect())
            }) {
                Ok(restored) => Ok(Some(restored)),
                Err(HistoryError::Invalid | HistoryError::SourceChanged) => Ok(None),
                Err(HistoryError::Forbidden) => Err(Error::Forbidden),
                Err(HistoryError::Store) => Err(Error::Store),
            }
        }
        fn restore_knowledge_for_write(
            &self,
            user: i64,
            scope: Scope,
            content: &str,
        ) -> Result<super::super::knowledge_history::Restored, Error> {
            self.write_checks.set(self.write_checks.get() + 1);
            self.restore_knowledge(user, scope, content)?
                .ok_or(Error::Store)
        }
        fn lock_knowledge_scope(&self, _: i64, input: &Input) -> Result<(), Error> {
            if input.knowledge_scope == ScopeName::Group {
                assert_eq!(input.group_id, Some(42));
                self.events.borrow_mut().push("group-lock");
            }
            Ok(())
        }
        fn commit(&self) -> Result<(), Error> {
            self.events.borrow_mut().push("commit");
            Ok(())
        }
        fn rollback(&self) -> Result<(), Error> {
            self.events.borrow_mut().push("rollback");
            Ok(())
        }
    }
    impl MessageTransaction for KnowledgeFake {
        fn guard_knowledge_skill(
            &self,
            user: i64,
            scope: &Input,
            generation: i64,
            policy: &ModerationPolicy,
        ) -> Result<(), Error> {
            self.events.borrow_mut().push("skill-lock");
            let enabled = if self.history_mode.ends_with("disabled") {
                vec![]
            } else if self.history_mode.starts_with("writing-") {
                vec!["writing-draft".to_string()]
            } else {
                vec!["knowledge-answer".to_string()]
            };
            let config = super::super::skill_config_store::Config {
                generation: if self.history_mode.ends_with("stale") {
                    2
                } else {
                    1
                },
                registry: super::super::skill_selection::Registry::new(&enabled).unwrap(),
            };
            verify_locked_knowledge_skill(self, user, scope, generation, policy, config)
        }
        fn read_locked(&self, user: i64, id: &str) -> Result<Option<Record>, Error> {
            self.read(user, id)
        }
        fn delete(&self, _: i64, _: &str) -> Result<(), Error> {
            Ok(())
        }
        fn next_sequence(&self, _: &str) -> Result<i64, Error> {
            Ok(2)
        }
        fn insert_message(
            &self,
            _: &str,
            _: &str,
            _: i64,
            _: &str,
            _: Option<&AssistantInput>,
        ) -> Result<(), Error> {
            Ok(())
        }
        fn touch(&self, _: i64, _: &str) -> Result<(), Error> {
            Ok(())
        }
    }
    impl HistoryTransaction for KnowledgeFake {
        fn messages(
            &self,
            _: i64,
            id: &str,
            _: i64,
            _: i64,
            _: i64,
            _: bool,
        ) -> Result<Vec<HistoryMessage>, Error> {
            if !self.history_mode.is_empty() {
                self.history_checks.set(self.history_checks.get() + 1);
                let changed = self.history_mode == "before"
                    || (self.history_mode == "during" && self.history_checks.get() > 1);
                return Ok(vec![HistoryMessage {
                    message_id: "msg".into(),
                    conversation_id: id.into(),
                    sequence_no: 1,
                    role: "user".into(),
                    content: if changed { "changed" } else { "question" }.into(),
                    model_id: None,
                    model_version: None,
                    config_revision: None,
                    created_at: String::new(),
                    citations: None,
                    knowledge_dependencies: None,
                    group_sources: None,
                    group_tools: None,
                    moderation_advice: None,
                    moderation_feedback: None,
                }]);
            }
            Ok(vec![HistoryMessage {
                message_id: "msg".into(),
                conversation_id: id.into(),
                sequence_no: 2,
                role: "assistant".into(),
                content: self.encoded.clone(),
                model_id: None,
                model_version: None,
                config_revision: None,
                created_at: String::new(),
                citations: None,
                knowledge_dependencies: None,
                group_sources: None,
                group_tools: None,
                moderation_advice: None,
                moderation_feedback: None,
            }])
        }
    }
    // 验证失效的知识历史回答在分页视图中保留序号占位并展示降级文案，而在 `recent` 推理上下文中直接截断。
    #[test]
    fn unavailable_knowledge_answer_preserves_history_position_and_cuts_context() {
        let id = "bf9da41c-7296-4f51-91f4-141f5c6e3c01";
        let policy = ModerationPolicy::new("", "");
        let tx = KnowledgeFake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            write_checks: Cell::new(0),
            revoke: false,
            encoded: "old unreferenced answer".into(),
            history_mode: "",
            history_checks: Cell::new(0),
        };
        let rows = run_history(&tx, 1, id, 0, 10, &policy).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].sequence_no, 2);
        assert_eq!(rows[0].content, "公开资料已变更，历史回答不可用。");
        assert!(rows[0].citations.is_none());
        assert!(run_recent_history(&tx, 1, id, &policy).unwrap().is_empty());
    }
    // 验证知识助手写入前后均会复核知识源（共 2 次），二次复核失败时回滚，且禁止普通助手接口写入知识对话。
    #[test]
    fn knowledge_writes_and_history_recheck_sources() {
        let ref_ = super::super::knowledge_source::Candidate {
            document: None,
            kind: "post".into(),
            id: 1,
            version: "a".repeat(64),
        };
        let encoded =
            super::super::knowledge_history::encode("answer", std::slice::from_ref(&ref_)).unwrap();
        let id = "bf9da41c-7296-4f51-91f4-141f5c6e3c01";
        let policy = ModerationPolicy::new("", "");
        let tx = KnowledgeFake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            write_checks: Cell::new(0),
            revoke: false,
            encoded: encoded.clone(),
            history_mode: "",
            history_checks: Cell::new(0),
        };
        let input = AssistantInput {
            content: "answer".into(),
            expected_sequence: 1,
            model_id: "profile-a".into(),
            model_version: None,
            config_revision: 12,
        };
        run_append_knowledge(&tx, 1, id, &input, std::slice::from_ref(&ref_), &policy).unwrap();
        assert_eq!(tx.checks.get(), 2);
        assert_eq!(tx.write_checks.get(), 2);
        let rows = run_history(&tx, 1, id, 0, 10, &policy).unwrap();
        assert_eq!(tx.write_checks.get(), 2);
        assert_eq!(rows[0].content, "answer");
        assert_eq!(
            rows[0].citations.as_ref().unwrap(),
            &vec![super::super::knowledge_history::Citation {
                revision: None,
                kind: ref_.kind.clone(),
                id: ref_.id,
                version: ref_.version.clone(),
                post_id: ref_.id,
                group_id: 0,
            }]
        );
        let bad = KnowledgeFake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            write_checks: Cell::new(0),
            revoke: true,
            encoded,
            history_mode: "",
            history_checks: Cell::new(0),
        };
        assert_eq!(
            run_append_knowledge(&bad, 1, id, &input, &[ref_], &policy),
            Err(Error::Store)
        );
        assert_eq!(*bad.events.borrow(), vec!["skill-lock", "rollback"]);
        assert_eq!(
            run_append_assistant(&tx, 1, id, &input, 1, None, &policy),
            Err(Error::Conflict)
        );
    }
    // 验证带上下文快照的知识写入在插入前（`before`）和提交前（`during`）都会检测历史漂移并回滚返回 `Conflict`。
    #[test]
    fn knowledge_write_guards_exact_history_before_insert_and_commit() {
        let reference = super::super::knowledge_source::Candidate {
            document: None,
            kind: "post".into(),
            id: 1,
            version: "a".repeat(64),
        };
        let input = AssistantInput {
            content: "answer".into(),
            expected_sequence: 1,
            model_id: "profile".into(),
            model_version: None,
            config_revision: 1,
        };
        let snapshot =
            vec![serde_json::json!({"sequence_no":1,"role":"user","content":"question"})];
        for mode in ["ok", "before", "during"] {
            let tx = KnowledgeFake {
                events: RefCell::new(vec![]),
                checks: Cell::new(0),
                write_checks: Cell::new(0),
                revoke: false,
                encoded: String::new(),
                history_mode: mode,
                history_checks: Cell::new(0),
            };
            let result = run_append_knowledge_guarded(
                &tx,
                1,
                "bf9da41c-7296-4f51-91f4-141f5c6e3c01",
                &input,
                Scope::Public,
                std::slice::from_ref(&reference),
                None,
                Some(&snapshot),
                None,
                1,
                None,
                &ModerationPolicy::new("", ""),
            );
            if mode == "ok" {
                assert!(result.is_ok());
                assert_eq!(tx.history_checks.get(), 2)
            } else {
                assert_eq!(result, Err(Error::Conflict));
                assert_eq!(*tx.events.borrow(), vec!["skill-lock", "rollback"])
            }
        }
    }

    // 验证群组知识写入遵循 `group-lock -> skill-lock` 加锁顺序，且在群组成员资格中途被撤销时回滚并返回 `Forbidden`。
    #[test]
    fn group_knowledge_write_locks_group_and_rolls_back_on_revocation() {
        let reference = Candidate {
            document: None,
            kind: "group_post".into(),
            id: 11,
            version: "a".repeat(64),
        };
        let input = AssistantInput {
            content: "answer".into(),
            expected_sequence: 1,
            model_id: "profile".into(),
            model_version: None,
            config_revision: 1,
        };
        for mode in ["group-active", "group-revoked"] {
            let tx = KnowledgeFake {
                events: RefCell::new(vec![]),
                checks: Cell::new(0),
                write_checks: Cell::new(0),
                revoke: false,
                encoded: String::new(),
                history_mode: mode,
                history_checks: Cell::new(0),
            };
            let refs = std::slice::from_ref(&reference);
            let result = run_append_knowledge_guarded(
                &tx,
                1,
                "bf9da41c-7296-4f51-91f4-141f5c6e3c01",
                &input,
                Scope::Group(42),
                refs,
                Some(refs),
                None,
                None,
                1,
                None,
                &ModerationPolicy::new("", ""),
            );
            if mode == "group-active" {
                assert!(result.is_ok());
                assert_eq!(*tx.events.borrow(), ["group-lock", "skill-lock", "commit"]);
                assert_eq!(tx.write_checks.get(), 2);
            } else {
                assert_eq!(result, Err(Error::Forbidden));
                assert_eq!(
                    *tx.events.borrow(),
                    ["group-lock", "skill-lock", "rollback"]
                );
                assert_eq!(tx.write_checks.get(), 1);
            }
        }
    }
    // 验证技能配置代数过期（`Conflict`）或技能被禁用（`SchemaUnavailable`）会在写路径源校验之前拦截并回滚。
    #[test]
    fn knowledge_write_rejects_changed_or_disabled_skill_before_insert() {
        let reference = super::super::knowledge_source::Candidate {
            document: None,
            kind: "post".into(),
            id: 1,
            version: "a".repeat(64),
        };
        let input = AssistantInput {
            content: "answer".into(),
            expected_sequence: 1,
            model_id: "profile".into(),
            model_version: None,
            config_revision: 1,
        };
        for (mode, expected) in [
            ("skill-stale", Error::Conflict),
            ("skill-disabled", Error::SchemaUnavailable),
        ] {
            let tx = KnowledgeFake {
                events: RefCell::new(vec![]),
                checks: Cell::new(0),
                write_checks: Cell::new(0),
                revoke: false,
                encoded: String::new(),
                history_mode: mode,
                history_checks: Cell::new(0),
            };
            assert_eq!(
                run_append_knowledge(
                    &tx,
                    1,
                    "bf9da41c-7296-4f51-91f4-141f5c6e3c01",
                    &input,
                    std::slice::from_ref(&reference),
                    &ModerationPolicy::new("", "")
                ),
                Err(expected)
            );
            assert_eq!(*tx.events.borrow(), vec!["skill-lock", "rollback"]);
            assert_eq!(tx.write_checks.get(), 0);
        }
    }
    // 验证写作助手写入在加锁校验技能代数、技能启用状态以及提交前取消信号（`writing-cancelled`）不满足时均回滚。
    #[test]
    fn writing_write_rechecks_locked_skill_before_insert() {
        let input = AssistantInput {
            content: "draft".into(),
            expected_sequence: 1,
            model_id: "profile".into(),
            model_version: None,
            config_revision: 1,
        };
        for (mode, expected) in [
            ("writing-ok", None),
            ("writing-stale", Some(Error::Conflict)),
            ("writing-disabled", Some(Error::SchemaUnavailable)),
            ("writing-cancelled", Some(Error::SchemaUnavailable)),
        ] {
            let (_sender, cancel) = tokio::sync::watch::channel(mode == "writing-cancelled");
            let tx = KnowledgeFake {
                events: RefCell::new(vec![]),
                checks: Cell::new(0),
                write_checks: Cell::new(0),
                revoke: false,
                encoded: String::new(),
                history_mode: mode,
                history_checks: Cell::new(0),
            };
            let result = run_append_assistant(
                &tx,
                1,
                "bf9da41c-7296-4f51-91f4-141f5c6e3c01",
                &input,
                1,
                Some(&cancel),
                &ModerationPolicy::new("", ""),
            );
            assert_eq!(result.as_ref().err(), expected.as_ref());
            assert_eq!(
                *tx.events.borrow(),
                if expected.is_none() {
                    vec!["skill-lock", "commit"]
                } else {
                    vec!["skill-lock", "rollback"]
                }
            );
        }
    }
    impl Transaction for Fake {
        fn check_schema(&self) -> Result<(), Error> {
            self.events.borrow_mut().push("schema");
            Ok(())
        }
        fn authorize(&self, _: i64, _: &Input, _: &ModerationPolicy) -> Result<(), Error> {
            self.events.borrow_mut().push("authorize");
            self.checks.set(self.checks.get() + 1);
            if self.revoked && self.checks.get() > 1 {
                Err(Error::Forbidden)
            } else {
                Ok(())
            }
        }
        fn insert(&self, _: i64, _: &str, _: &Input) -> Result<(), Error> {
            self.events.borrow_mut().push("insert");
            Ok(())
        }
        fn read(&self, _: i64, id: &str) -> Result<Option<Record>, Error> {
            self.events.borrow_mut().push("read");
            Ok(Some(Record {
                id: id.into(),
                purpose: "group".into(),
                group_id: Some(12),
                knowledge_scope: None,
                title: None,
                created_at: String::new(),
                updated_at: String::new(),
            }))
        }
        fn commit(&self) -> Result<(), Error> {
            self.events.borrow_mut().push("commit");
            Ok(())
        }
        fn rollback(&self) -> Result<(), Error> {
            self.events.borrow_mut().push("rollback");
            Ok(())
        }
    }
    impl MessageTransaction for Fake {
        fn guard_group_draft(
            &self,
            _: i64,
            _: i64,
            _: &super::super::group_draft::DraftRecord,
            lock: bool,
        ) -> Result<(), Error> {
            self.events
                .borrow_mut()
                .push(if lock { "group-lock" } else { "group-recheck" });
            Ok(())
        }
        fn guard_knowledge_skill(
            &self,
            _: i64,
            _: &Input,
            _: i64,
            _: &ModerationPolicy,
        ) -> Result<(), Error> {
            self.events.borrow_mut().push("skill-lock");
            Ok(())
        }
        fn read_locked(&self, user: i64, id: &str) -> Result<Option<Record>, Error> {
            self.events.borrow_mut().push("lock");
            self.read(user, id)
        }
        fn delete(&self, _: i64, _: &str) -> Result<(), Error> {
            self.events.borrow_mut().push("delete");
            Ok(())
        }
        fn next_sequence(&self, id: &str) -> Result<i64, Error> {
            self.events.borrow_mut().push("sequence");
            Ok(if id.starts_with("bf9") { 2 } else { 1 })
        }
        fn insert_message(
            &self,
            _: &str,
            _: &str,
            _: i64,
            _: &str,
            assistant: Option<&AssistantInput>,
        ) -> Result<(), Error> {
            self.events.borrow_mut().push("message");
            if let Some(input) = assistant {
                assert_eq!(input.model_id, "profile-a");
                assert_eq!(input.config_revision, 12);
            }
            Ok(())
        }
        fn touch(&self, _: i64, _: &str) -> Result<(), Error> {
            self.events.borrow_mut().push("touch");
            Ok(())
        }
    }
    impl HistoryTransaction for Fake {
        fn messages(
            &self,
            _: i64,
            id: &str,
            after: i64,
            _: i64,
            limit: i64,
            newest: bool,
        ) -> Result<Vec<HistoryMessage>, Error> {
            self.events.borrow_mut().push("messages");
            if newest {
                assert_eq!((after, limit), (0, 50));
                return Ok([52, 51]
                    .into_iter()
                    .map(|sequence_no| HistoryMessage {
                        message_id: "message".into(),
                        conversation_id: id.into(),
                        sequence_no,
                        role: "user".into(),
                        content: "text".into(),
                        model_id: None,
                        model_version: None,
                        config_revision: None,
                        created_at: String::new(),
                        citations: None,
                        knowledge_dependencies: None,
                        group_sources: None,
                        group_tools: None,
                        moderation_advice: None,
                        moderation_feedback: None,
                    })
                    .collect());
            }
            assert_eq!((after, limit), (1, 10));
            Ok(vec![HistoryMessage {
                message_id: "message".into(),
                conversation_id: id.into(),
                sequence_no: 2,
                role: "user".into(),
                content: "第二条".into(),
                model_id: None,
                model_version: None,
                config_revision: None,
                created_at: String::new(),
                citations: None,
                knowledge_dependencies: None,
                group_sources: None,
                group_tools: None,
                moderation_advice: None,
                moderation_feedback: None,
            }])
        }
    }
    // 验证删除对话在 `delete` 之后二次鉴权失败时必须回滚事务，避免越权提交。
    #[test]
    fn delete_rechecks_permission_and_rolls_back_when_revoked() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: true,
        };
        assert_eq!(
            run_delete(
                &tx,
                1,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                &ModerationPolicy::new("", "")
            ),
            Err(Error::Forbidden)
        );
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "lock",
                "read",
                "authorize",
                "delete",
                "authorize",
                "rollback"
            ]
        );
    }
    // 验证删除对话的完整事件序列（锁行 -> 首次鉴权 -> 删除 -> 二次鉴权 -> 提交）。
    #[test]
    fn delete_commits_after_rechecking_access() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        assert_eq!(
            run_delete(
                &tx,
                1,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                &ModerationPolicy::new("", "")
            ),
            Ok(())
        );
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "lock",
                "read",
                "authorize",
                "delete",
                "authorize",
                "commit"
            ]
        );
    }
    // 验证 `recent_history` 按倒序拉取最新消息后翻转为升序（`[51, 52]`）并正常提交。
    #[test]
    fn recent_history_selects_latest_messages_and_keeps_chronological_order() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        let messages = run_recent_history(
            &tx,
            1,
            "af9da41c-7296-4f51-91f4-141f5c6e3c01",
            &ModerationPolicy::new("", ""),
        )
        .unwrap();
        assert_eq!(
            messages.iter().map(|m| m.sequence_no).collect::<Vec<_>>(),
            vec![51, 52]
        );
        assert_eq!(tx.events.borrow().last(), Some(&"commit"));
    }
    // 验证 `recent_history` 在读消息后权限被撤销时回滚并拒绝返回任何消息。
    #[test]
    fn recent_history_does_not_return_messages_after_permission_revocation() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: true,
        };
        assert_eq!(
            run_recent_history(
                &tx,
                1,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                &ModerationPolicy::new("", ""),
            ),
            Err(Error::Forbidden)
        );
        assert_eq!(tx.events.borrow().last(), Some(&"rollback"));
    }
    // 验证分页历史查询在返回消息前再次校验群组权限，防止查询期间权限失效仍泄露内容。
    #[test]
    fn history_rechecks_group_permission_before_returning_messages() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: true,
        };
        assert_eq!(
            run_history(
                &tx,
                1,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                1,
                10,
                &ModerationPolicy::new("", "")
            ),
            Err(Error::Forbidden)
        );
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "read",
                "authorize",
                "messages",
                "read",
                "authorize",
                "rollback"
            ]
        );
    }
    // 验证分页历史先在事务外拒绝负数游标，合法请求则返回有序消息并完成前后两次鉴权。
    #[test]
    fn history_returns_ordered_content_and_rejects_invalid_page() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        let id = "af9da41c-7296-4f51-91f4-141f5c6e3c01";
        assert_eq!(
            run_history(&tx, 1, id, -1, 10, &ModerationPolicy::new("", "")),
            Err(Error::Invalid)
        );
        assert!(tx.events.borrow().is_empty());
        let result = run_history(&tx, 1, id, 1, 10, &ModerationPolicy::new("", "")).unwrap();
        assert_eq!(
            (result[0].sequence_no, result[0].content.as_str()),
            (2, "第二条")
        );
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "read",
                "authorize",
                "messages",
                "read",
                "authorize",
                "commit"
            ]
        );
    }
    // 验证追加用户消息在插入与 `touch` 之后二次鉴权失败时回滚整个写事务。
    #[test]
    fn user_message_rechecks_group_permission_before_commit() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: true,
        };
        assert_eq!(
            run_append(
                &tx,
                1,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                "hello",
                &ModerationPolicy::new("", "")
            ),
            Err(Error::Forbidden)
        );
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "lock",
                "read",
                "authorize",
                "sequence",
                "message",
                "touch",
                "authorize",
                "rollback"
            ]
        );
    }
    // 验证用户消息长度按 UTF-8 字节数在触达数据库前校验（21846 × 3 字节 = 65538 > 65536）。
    #[test]
    fn user_message_checks_utf8_length_before_touching_database() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        let id = "af9da41c-7296-4f51-91f4-141f5c6e3c01";
        assert_eq!(
            run_append(
                &tx,
                1,
                id,
                &"猫".repeat(21846),
                &ModerationPolicy::new("", "")
            ),
            Err(Error::Invalid)
        );
        assert!(tx.events.borrow().is_empty());
    }
    // 验证恰好 65536 字节边界的用户消息可正常走完锁行、序号分配、落库、刷新时间、二次鉴权与提交全流程。
    #[test]
    fn user_message_commits_after_lock_and_permission_recheck() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        let id = "af9da41c-7296-4f51-91f4-141f5c6e3c01";
        let result = run_append(
            &tx,
            1,
            id,
            &"x".repeat(65536),
            &ModerationPolicy::new("", ""),
        )
        .unwrap();
        assert_eq!(result.sequence_no, 1);
        assert_eq!(result.role, "user");
        assert_eq!(result.conversation_id, id);
        assert!(valid_uuid(&result.message_id));
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "lock",
                "read",
                "authorize",
                "sequence",
                "message",
                "touch",
                "authorize",
                "commit"
            ]
        );
    }
    // 验证助手写入在期望序号过期时返回 `Conflict` 并回滚，超界 `config_revision` 则在触库前返回 `Invalid`。
    #[test]
    fn assistant_message_rejects_stale_sequence_and_invalid_revision() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        let id = "af9da41c-7296-4f51-91f4-141f5c6e3c01";
        let mut input = AssistantInput {
            content: "answer".into(),
            expected_sequence: 1,
            model_id: "profile-a".into(),
            model_version: None,
            config_revision: 12,
        };
        let draft = fixture_group_draft();
        assert_eq!(
            run_append_inner(
                &tx,
                1,
                id,
                &input.content,
                Some(&input),
                false,
                None,
                Some(1),
                Some(EvidenceGuard::Group(&draft, None)),
                &ModerationPolicy::new("", "")
            ),
            Err(Error::Conflict)
        );
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "lock",
                "read",
                "authorize",
                "group-lock",
                "skill-lock",
                "sequence",
                "rollback"
            ]
        );
        tx.events.borrow_mut().clear();
        input.config_revision = 1_000_000_000_000_000;
        assert_eq!(
            run_append_assistant(&tx, 1, id, &input, 1, None, &ModerationPolicy::new("", "")),
            Err(Error::Invalid)
        );
        assert!(tx.events.borrow().is_empty());
    }
    /// 构造用于助手写入测试的最小合法群组周报草稿夹具。
    fn fixture_group_draft() -> super::super::group_draft::DraftRecord {
        super::super::group_draft::DraftRecord {
            version: 1,
            kind: "weekly_report".into(),
            window_end: "2026-11-17T12:00:00.000000".into(),
            source_digest: "a".repeat(64),
            example_count: 1,
            skill_generation: 1,
            draft: "result".into(),
            tools_used: None,
            search_term: None,
            match_excerpt: false,
            sentiment_source_digest: None,
        }
    }
    // 验证群组草稿助手写入完整执行 `group-lock -> skill-lock -> message -> touch -> authorize -> group-recheck -> commit`，
    // 保留模型元数据，且权限撤销时回滚。
    #[test]
    fn assistant_message_preserves_model_metadata_and_rechecks_access() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        let id = "bf9da41c-7296-4f51-91f4-141f5c6e3c01";
        let input = AssistantInput {
            content: "result".into(),
            expected_sequence: 1,
            model_id: "profile-a".into(),
            model_version: None,
            config_revision: 12,
        };
        let draft = fixture_group_draft();
        let append = |tx: &Fake| {
            run_append_inner(
                tx,
                1,
                id,
                &input.content,
                Some(&input),
                false,
                None,
                Some(1),
                Some(EvidenceGuard::Group(&draft, None)),
                &ModerationPolicy::new("", ""),
            )
        };
        let result = append(&tx).unwrap();
        assert_eq!((result.sequence_no, result.role), (2, "assistant"));
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "lock",
                "read",
                "authorize",
                "group-lock",
                "skill-lock",
                "sequence",
                "message",
                "touch",
                "authorize",
                "group-recheck",
                "commit"
            ]
        );
        let revoked = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: true,
        };
        assert_eq!(append(&revoked), Err(Error::Forbidden));
        assert_eq!(revoked.events.borrow().last(), Some(&"rollback"));
    }
    // 验证创建群组对话后若提交前二次鉴权发现权限撤销，则立即回滚避免遗留孤立对话。
    #[test]
    fn revoked_group_permission_rolls_back_before_commit() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: true,
        };
        let input = Input {
            purpose: "group".into(),
            group_id: Some(12),
            knowledge_scope: ScopeName::Public,
            title: "hello".into(),
        };
        assert_eq!(
            run(
                &tx,
                1,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                Some(input),
                &ModerationPolicy::new("", "")
            ),
            Err(Error::Forbidden)
        );
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "authorize",
                "insert",
                "read",
                "authorize",
                "rollback"
            ]
        );
    }
    // 验证创建群组对话在插入前与回读后共执行两次权限校验，通过后才提交。
    #[test]
    fn group_creation_checks_permission_twice_before_commit() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        let input = Input {
            purpose: "group".into(),
            group_id: Some(12),
            knowledge_scope: ScopeName::Public,
            title: "hello".into(),
        };
        assert!(
            run(
                &tx,
                1,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                Some(input),
                &ModerationPolicy::new("", "")
            )
            .is_ok()
        );
        assert_eq!(
            *tx.events.borrow(),
            vec![
                "schema",
                "authorize",
                "insert",
                "read",
                "authorize",
                "commit"
            ]
        );
    }
    // 验证缺失 `group_id`、非法 UUID 或越界用户 ID 在触达存储层前直接短路返回错误。
    #[test]
    fn malformed_inputs_never_reach_storage() {
        let tx = Fake {
            events: RefCell::new(vec![]),
            checks: Cell::new(0),
            revoked: false,
        };
        let policy = ModerationPolicy::new("", "");
        let input = Input {
            purpose: "group".into(),
            group_id: None,
            knowledge_scope: ScopeName::Public,
            title: "".into(),
        };
        assert_eq!(
            run(
                &tx,
                1,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                Some(input),
                &policy
            ),
            Err(Error::Invalid)
        );
        assert_eq!(run(&tx, 1, "invalid", None, &policy), Err(Error::NotFound));
        assert_eq!(
            run(
                &tx,
                0,
                "af9da41c-7296-4f51-91f4-141f5c6e3c01",
                None,
                &policy
            ),
            Err(Error::Invalid)
        );
        assert!(tx.events.borrow().is_empty());
    }
    // 验证标题长度按 UTF-16 码元计量（100 个代理对 Emoji 恰为 200 码元），以及 `ModerationPolicy` 真值与小写账号归一化。
    #[test]
    fn input_limits_utf16_title_and_normalizes_policy() {
        let mut input = Input {
            purpose: "writing".into(),
            group_id: None,
            knowledge_scope: ScopeName::Public,
            title: format!("  {}  ", "😀".repeat(100)),
        };
        assert_eq!(
            validate(input.clone())
                .unwrap()
                .title
                .encode_utf16()
                .count(),
            200
        );
        input.title.push('a');
        assert!(matches!(validate(input), Err(Error::Invalid)));
        let policy = ModerationPolicy::new(" YES ", " Alice, BOB ");
        assert!(
            policy.allow_all
                && policy.accounts.contains("alice")
                && policy.accounts.contains("bob")
        );
        assert!(ModerationPolicy::new("", "").accounts.is_empty());
    }
}
