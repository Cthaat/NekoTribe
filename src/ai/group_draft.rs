// 群运营 AI 草稿（`group-brief` Skill）的端到端编排、证据摘要与落盘复核模块。
// 核心流程：加载初始群组证据与技能代数 -> 选取支持 tools 的 `agent` 模型并视预算决定是否开放情绪分析工具
// -> 扣减 2 单位配额并执行首轮工具提议 -> 校验工具集合与搜索词 -> 二次拉取证据（含可选上期窗口）并执行情绪统计
// -> 动态适配上下文预算（先降级情绪工具再裁剪样本） -> 终轮推理生成草稿 -> 携带证据/情绪 SHA-256 摘要原子落盘。
// 上游由 `conversation_http::generate_group` 调用，下游衔接 `group_evidence`、`sentiment`、`conversation_store` 与 `run_audit`。

use super::{
    conversation_store::{AiOperation, AssistantInput, Error as StoreError, ModerationPolicy},
    group_evidence::{self, EvidenceQuery, GroupEvidence},
    model_config::ModelRouter,
    model_quota::{self, AiModelQuota, QuotaError},
    sentiment::{self, Label, SentimentFlow, Signal},
    transport::{CredentialResolver, ToolProposal, Transport, TransportError},
};
use crate::auth::{login::js_trim, sessions::SessionRepository};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, OnceLock},
};
use tokio::sync::watch;

/// 群运营草稿契约配置（反序列化自 `contracts/requirements/ai-group-draft.json`）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    /// 基础系统提示词。
    system: String,
    /// `activity_plan` 类型草稿追加的专用指导语。
    activity_plan_instruction: String,
    /// 草稿类型到证据回看天数（7 或 30）的映射白名单。
    lookback_days: HashMap<String, i64>,
    /// 模型首轮工具提议中必须包含的核心取证工具名。
    required_tool: String,
    /// 契约声明的标准可用工具列表。
    tools: Vec<ToolDefinition>,
}

/// 发送给模型推理接口的工具模式定义。
#[derive(Deserialize, Serialize)]
struct ToolDefinition {
    name: String,
    description: String,
    parameters: Value,
}

/// 懒加载并缓存编译期内嵌的群运营草稿契约。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/ai-group-draft.json"
        ))
        .expect("valid group draft contract")
    })
}

/// 解析后的群运营草稿生成请求参数。
#[derive(Clone)]
pub struct Request {
    /// 草稿类型（须命中契约 `lookback_days` 白名单，如 `weekly_report` / `activity_plan`）。
    pub kind: String,
    /// 乐观锁期望的会话最新消息序号，用于写库防并发覆盖。
    pub expected_sequence: i64,
    /// 客户端是否显式指定 `skill_id = "group-brief"`，用于审计统计。
    pub explicit_skill: bool,
    /// 可选检索过滤词（可由客户端预先指定，或由模型在首轮工具提议中补充）。
    pub(crate) search_term: Option<String>,
}

impl Request {
    /// 严格解析并校验草稿生成请求 JSON：拒绝未知字段、非法技能 ID、非法检索词与过多重复键。
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        let value: Value = serde_json::from_slice(bytes).ok()?;
        let fields = value.as_object()?;
        let explicit_skill = match fields.get("skill_id") {
            None => false,
            Some(value) if value.as_str() == Some("group-brief") => true,
            Some(_) => return None,
        };
        let search_term = match fields.get("search_term") {
            None => None,
            Some(value) => Some(
                value
                    .as_str()
                    .filter(|term| valid_search_term(term))?
                    .to_owned(),
            ),
        };
        // 精确核对键数量与原始 JSON 成员计数，防止未知字段或重复键绕过。
        if fields.len() != 2 + usize::from(explicit_skill) + usize::from(search_term.is_some())
            || super::knowledge_search_body::has_too_many_members(bytes, fields.len())
        {
            return None;
        }
        let kind = fields.get("kind")?.as_str()?;
        let sequence = fields.get("expected_sequence")?.as_f64()?;
        if !contract().lookback_days.contains_key(kind)
            || !(0.0..9_999_999_999.0).contains(&sequence)
            || sequence.fract() != 0.0
        {
            return None;
        }
        Some(Self {
            kind: kind.into(),
            expected_sequence: sequence as i64,
            explicit_skill,
            search_term,
        })
    }
    /// 查询当前草稿类型对应的证据回看天数。
    pub fn lookback(&self) -> Result<i64, StoreError> {
        contract()
            .lookback_days
            .get(&self.kind)
            .copied()
            .ok_or(StoreError::Invalid)
    }
}

/// 持久化在助手消息中的群运营草稿结构化记录，兼供后续落盘复核与历史解码校验。
#[derive(Clone, Deserialize, Serialize)]
pub struct DraftRecord {
    pub version: u8,
    pub kind: String,
    pub window_end: String,
    /// 参与本次生成的当期证据（截断至 `example_count` 条）的 SHA-256 摘要。
    pub source_digest: String,
    pub example_count: usize,
    pub skill_generation: i64,
    pub draft: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools_used: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_term: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub match_excerpt: bool,
    /// 仅当本次真正使用了情绪工具时记录当期+上期采样证据的组合 SHA-256 摘要。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sentiment_source_digest: Option<String>,
}

/// 暴露给前端的群组证据来源引用条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GroupSource {
    pub kind: String,
    pub source_id: i64,
    pub post_id: i64,
}

/// 计算整份群组证据快照的 SHA-256 指纹。
pub fn evidence_digest(data: &GroupEvidence) -> String {
    evidence_digest_for_examples(data, data.examples.len())
}

/// 使用带长度前缀的字段编码计算证据窗口及前 `limit` 条样本的 SHA-256 摘要，避免字段拼接碰撞。
fn evidence_digest_for_examples(data: &GroupEvidence, limit: usize) -> String {
    let mut hash = Sha256::new();
    let mut add = |text: &str| {
        hash.update(format!("{}:", text.len()));
        hash.update(text);
    };
    for field in [
        "group-evidence-v1",
        &data.window_start,
        &data.window_end,
        &data.posts_count.to_string(),
        &data.comments_count.to_string(),
    ] {
        add(field);
    }
    for row in data.examples.iter().take(limit) {
        for field in [
            &row.kind,
            &row.source_id.to_string(),
            &row.post_id.to_string(),
            &row.excerpt,
        ] {
            add(field);
        }
    }
    hex::encode(hash.finalize())
}

/// 计算情绪分析所使用的当期与上期前 `sample_per_window()` 条样本的联合 SHA-256 摘要。
fn sentiment_digest(current: &GroupEvidence, previous: &GroupEvidence) -> String {
    let limit = sentiment::sample_per_window();
    let joined = format!(
        "{}\n{}",
        evidence_digest_for_examples(current, limit),
        evidence_digest_for_examples(previous, limit)
    );
    hex::encode(Sha256::digest(joined.as_bytes()))
}

/// 反序列化并全面校验已落盘的 `DraftRecord` 契约完整性（含摘要格式与情绪工具联动不变量）。
pub fn decode_record(content: &str) -> Option<DraftRecord> {
    let draft: DraftRecord = serde_json::from_str(content).ok()?;
    (draft.version == 1
        && contract().lookback_days.contains_key(&draft.kind)
        && group_evidence::valid_timestamp(&draft.window_end)
        && draft.source_digest.len() == 64
        && (1..=8).contains(&draft.example_count)
        && draft
            .source_digest
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && draft.skill_generation > 0
        && !draft.draft.is_empty()
        && draft.draft.len() <= 8192
        && draft.search_term.as_deref().is_none_or(valid_search_term)
        && (!draft.match_excerpt || draft.search_term.is_some())
        && draft
            .tools_used
            .as_ref()
            .is_none_or(|names| valid_tools(names, true))
        && draft
            .sentiment_source_digest
            .as_deref()
            .is_none_or(|digest| {
                digest.len() == 64
                    && digest
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
        // 情绪摘要的存在性必须与 `tools_used` 中包含情绪工具严格双向一致。
        && draft.sentiment_source_digest.is_some()
            == draft
                .tools_used
                .as_ref()
                .is_some_and(|names| names.iter().any(|name| name == sentiment::TOOL_NAME)))
    .then_some(draft)
}

/// 校验检索词非空、不超过 256 字节、无首尾 JS 空白且不含 ASCII 控制字符。
fn valid_search_term(term: &str) -> bool {
    !term.is_empty()
        && term.len() <= 256
        && js_trim(term) == term
        && !term.chars().any(|ch| ch < '\u{20}' || ch == '\u{7f}')
}

/// 校验工具名列表无重复、必须包含契约核心工具且全部落在允许集合（含可选情绪工具）内。
fn valid_tools(names: &[String], sentiment_enabled: bool) -> bool {
    let spec = contract();
    names.len() <= spec.tools.len() + usize::from(sentiment_enabled)
        && names.contains(&spec.required_tool)
        && names.iter().collect::<HashSet<_>>().len() == names.len()
        && names.iter().all(|name| {
            spec.tools.iter().any(|tool| &tool.name == name)
                || sentiment_enabled && name == sentiment::TOOL_NAME
        })
}

/// 检查技能配置授予的工具集是否覆盖了当前契约要求的全部标准工具。
pub(super) fn tool_grants_match(names: &[String]) -> bool {
    contract()
        .tools
        .iter()
        .all(|tool| names.contains(&tool.name))
}

/// 从 Oracle 读取群组证据并将底层错误映射为统一的 `StoreError`。
pub fn read_evidence(
    conn: &oracle::Connection,
    actor: i64,
    group: i64,
    query: EvidenceQuery<'_>,
) -> Result<GroupEvidence, StoreError> {
    group_evidence::read_group_evidence(conn, actor, group, query).map_err(|error| match error {
        group_evidence::Error::Invalid => StoreError::Invalid,
        group_evidence::Error::Forbidden => StoreError::Forbidden,
        group_evidence::Error::Store => StoreError::Store,
    })
}

/// 以当期窗口起点 `current.window_start` 作为截止点，读取紧邻的上一周期群组证据（供情绪趋势对比）。
pub(super) fn read_previous_evidence<'a>(
    conn: &oracle::Connection,
    actor: i64,
    group: i64,
    current: &'a GroupEvidence,
    mut query: EvidenceQuery<'a>,
) -> Result<GroupEvidence, StoreError> {
    query.window_end = Some(&current.window_start);
    read_evidence(conn, actor, group, query)
}

/// 落盘事务内的证据一致性复核：按原草稿窗口与检索条件重查当期（及可选上期）证据，摘要不等则返回冲突。
pub fn recheck(
    conn: &oracle::Connection,
    actor: i64,
    group: i64,
    draft: &DraftRecord,
) -> Result<GroupEvidence, StoreError> {
    let days = contract()
        .lookback_days
        .get(&draft.kind)
        .copied()
        .ok_or(StoreError::Invalid)?;
    let mut data = read_evidence(
        conn,
        actor,
        group,
        EvidenceQuery {
            lookback_days: days,
            window_end: Some(&draft.window_end),
            search_term: draft.search_term.as_deref(),
            match_excerpt: draft.match_excerpt,
        },
    )?;
    // 若草稿引用了情绪对比结果，先核验当期与上期采样指纹未发生变化。
    if let Some(ref expected) = draft.sentiment_source_digest {
        let previous = read_previous_evidence(
            conn,
            actor,
            group,
            &data,
            EvidenceQuery {
                lookback_days: days,
                window_end: None,
                search_term: draft.search_term.as_deref(),
                match_excerpt: draft.match_excerpt,
            },
        )?;
        if sentiment_digest(&data, &previous) != *expected {
            return Err(StoreError::Conflict);
        }
    }
    // 截断至生成时实际保留的样本数后再核对主证据摘要。
    data.examples.truncate(draft.example_count);
    if evidence_digest(&data) != draft.source_digest {
        return Err(StoreError::Conflict);
    }
    Ok(data)
}

/// 仓储加载操作返回的群组证据包，包含当前窗口证据、技能代数及可选的上一窗口证据。
#[derive(Serialize, Deserialize)]
pub struct Loaded {
    pub evidence: GroupEvidence,
    pub generation: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sentiment_previous: Option<GroupEvidence>,
}

/// 群运营草稿生成编排错误。
#[derive(Debug)]
pub enum Error {
    Unavailable,
    Store(StoreError),
    Quota(QuotaError),
}

/// 通过仓储层执行 `GroupDraftLoad`，在数据库侧完成权限、会话与技能代数检查后拉取证据窗口。
async fn load(
    repository: &dyn SessionRepository,
    actor: u64,
    id: &str,
    policy: &ModerationPolicy,
    request: &Request,
    sentiment_requested: bool,
) -> Result<Loaded, Error> {
    let value = repository
        .ai_conversation(
            actor,
            AiOperation::GroupDraftLoad {
                id: id.into(),
                request: request.clone(),
                sentiment_requested,
            },
            policy.clone(),
        )
        .await
        .map_err(|_| Error::Unavailable)?
        .map_err(Error::Store)?;
    serde_json::from_value(value).map_err(|_| Error::Unavailable)
}

/// 根据模型首轮提出的 `toolCalls` 组装终轮对话消息，将样本摘录、情绪汇总或活动计数注入对应的 `tool` 响应。
fn followup(
    messages: &[Value],
    calls: &[&ToolProposal],
    evidence: &GroupEvidence,
    sentiment: Option<&Value>,
) -> Value {
    let mut messages = messages.to_vec();
    messages.push(json!({"role":"assistant","content":"","toolCalls":calls}));
    for call in calls {
        let data = if call.name == contract().required_tool {
            json!({"window_start":evidence.window_start,"window_end":evidence.window_end,"examples":evidence.examples})
        } else if call.name == sentiment::TOOL_NAME {
            sentiment
                .cloned()
                .unwrap_or_else(|| json!({"status":"unavailable"}))
        } else {
            json!({"window_start":evidence.window_start,"window_end":evidence.window_end,
                "posts_count":evidence.posts_count,"comments_count":evidence.comments_count})
        };
        messages
            .push(json!({"role":"tool","content":encode_group_input(&data),"toolCallId":call.id}));
    }
    json!({"messages":messages})
}

/// 对当期与上期已采样非空摘录批量调用情绪模型，聚合正/中/负分布及负面占比环比变化。
async fn sentiment_summary(
    client: &SentimentFlow,
    current: &GroupEvidence,
    previous: &GroupEvidence,
) -> Option<Value> {
    // 仅当两期时间窗口严密首尾相接时才计算环比情绪趋势。
    if current.window_start != previous.window_end {
        return None;
    }
    let samples = |window: &GroupEvidence| {
        window
            .examples
            .iter()
            .take(sentiment::sample_per_window())
            .filter(|example| !js_trim(&example.excerpt).is_empty())
            .count()
    };
    let current_size = samples(current);
    // 将两期有效样本合并为一次批量预测请求，再按 `current_size` 切分还原。
    let texts: Vec<_> = [current, previous]
        .into_iter()
        .flat_map(|window| {
            window
                .examples
                .iter()
                .take(sentiment::sample_per_window())
                .map(|example| example.excerpt.as_str())
                .filter(|text| !js_trim(text).is_empty())
        })
        .collect();
    let results = client.predict(&texts).await?;
    let (now, before) = results.split_at(current_size);
    fn aggregate(window: &GroupEvidence, predictions: &[Signal]) -> (Value, Option<f64>) {
        let count = |label| {
            predictions
                .iter()
                .filter(|prediction| prediction.label == label)
                .count()
        };
        let negative = count(Label::Negative);
        let share = (!predictions.is_empty()).then(|| negative as f64 / predictions.len() as f64);
        (
            json!({"window_start":window.window_start,"window_end":window.window_end,"sample_size":predictions.len(),
            "positive":count(Label::Positive),"neutral":count(Label::Neutral),"negative":negative}),
            share,
        )
    }
    let (current, now_share) = aggregate(current, now);
    let (previous, before_share) = aggregate(previous, before);
    Some(
        json!({"status":"available","current":current,"previous":previous,
        "negative_share_change":now_share.zip(before_share).map(|(current, previous)| current - previous)}),
    )
}

/// 序列化 JSON 载荷并转义 Unicode 行/段分隔符（U+2028/U+2029），防止模型传输或 JS 消费边界异常。
fn encode_group_input(value: &Value) -> String {
    value
        .to_string()
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// 执行群运营草稿的完整两轮工具调用生成与原子落盘流程；若范围内无证据样本则返回 `Ok(None)`。
pub async fn generate(
    repository: &dyn SessionRepository,
    actor: u64,
    id: &str,
    policy: ModerationPolicy,
    settings: &super::writing::Settings,
    mut request: Request,
    cancel: Option<watch::Receiver<bool>>,
    quota: Option<&AiModelQuota>,
    sentiment_client: Option<&SentimentFlow>,
) -> Result<Option<Value>, Error> {
    let check_cancelled = || {
        if cancel.as_ref().is_some_and(|s| *s.borrow()) {
            Err(Error::Unavailable)
        } else {
            Ok(())
        }
    };
    check_cancelled()?;
    // 首次取证确认权限、获取 `skill_generation` 并在无公开样本时提前返回 `insufficient_evidence`。
    let initial = load(repository, actor, id, &policy, &request, false).await?;
    let mut audit = super::run_audit::AiRunAudit::new("group_draft", initial.generation);
    if request.explicit_skill {
        audit.skill_selection = "explicit";
    }
    let result = async {
        check_cancelled()?;
        if initial.evidence.examples.is_empty() {
            return Ok(None);
        }
        audit.stage = "configuration";
        let configuration = settings.configuration().await.ok_or(Error::Unavailable)?;
        if configuration.is_empty() || configuration.len() > 65536 {
            return Err(Error::Unavailable);
        }
        // 选择具备 `tools` 能力的 `agent` 角色模型配置。
        let selection = ModelRouter::from_json(&configuration)
            .and_then(|r| r.select("agent", &["tools"]))
            .map_err(|_| Error::Unavailable)?;
        audit.config_revision = selection.configuration_revision;
        let system = if request.kind == "activity_plan" {
            format!(
                "{}\n{}",
                contract().system,
                contract().activity_plan_instruction
            )
        } else {
            contract().system.clone()
        };
        // 将提示词预算限制在模型上下文余量与 16KB 两者中的较小值。
        let budget = (i64::from(selection.context_window_tokens)
            - i64::from(selection.max_output_tokens)
            - 512)
            .min(16384);
        let mut task = json!({"kind":request.kind});
        if let Some(term) = &request.search_term {
            task["search_term"] = json!(term);
        }
        let base_messages = [
            json!({"role":"system","content":system}),
            json!({"role":"user","content":encode_group_input(&task)}),
        ];
        let fits = |packet: &Value| (encode_group_input(packet).len() + 64) as i64 <= budget;
        let mut messages = base_messages.clone();
        let mut intro = json!({"messages":messages,"tools":contract().tools});
        if !fits(&intro) {
            return Err(Error::Unavailable);
        }
        // 若情绪服务存在且追加工具定义与指令后仍未超出上下文预算，则向模型开放情绪工具。
        let mut sentiment_advertised = false;
        if sentiment_client.is_some() {
            let mut optional = intro.clone();
            optional["tools"].as_array_mut().ok_or(Error::Unavailable)?.push(sentiment::tool().clone());
            let instruction = "需要了解样本情绪趋势时，可同时以空对象请求 community_sentiment_summary。情绪统计只反映已采样公开讨论。工具不可用时不推断情绪趋势。";
            let extended_system = json!(format!("{system}\n{instruction}"));
            optional["messages"][0]["content"] = extended_system.clone();
            if fits(&optional) {
                messages[0]["content"] = extended_system;
                intro = optional;
                sentiment_advertised = true;
            }
        }
        let resolver: CredentialResolver = Arc::new(|reference| {
            std::env::var(reference).map_err(|_| TransportError("MISSING_CREDENTIAL"))
        });
        let transport = Transport::new(Some(resolver), None).map_err(|_| Error::Unavailable)?;
        check_cancelled()?;
        audit.stage = "quota";
        // 草稿生成固定包含“工具提议 + 终轮生成”两轮模型推理，预先扣减 2 单位配额。
        model_quota::require(quota, actor, 2)
            .await
            .map_err(Error::Quota)?;
        check_cancelled()?;
        audit.stage = "proposal";
        let proposal = transport
            .infer(&selection, &intro, cancel.clone())
            .await
            .map_err(|_| Error::Unavailable)?;
        check_cancelled()?;
        let mut names: Vec<_> = proposal
            .tool_calls
            .iter()
            .map(|call| call.name.clone())
            .collect();
        // 首轮必须以工具调用结束，且调用集合符合契约及情绪开关约束。
        if proposal.finish_reason != "tool-calls" || !valid_tools(&names, sentiment_advertised) {
            return Err(Error::Unavailable);
        }
        // 校验工具入参：仅必选取证工具允许携带单一 `search_term`，且若用户已指定则不得被模型篡改。
        for call in &proposal.tool_calls {
            if call.arguments.is_empty() || call.name == sentiment::TOOL_NAME {
                continue;
            }
            if call.name != contract().required_tool || call.arguments.len() != 1 {
                return Err(Error::Unavailable);
            }
            let term = call
                .arguments
                .get("search_term")
                .and_then(Value::as_str)
                .filter(|term| {
                    valid_search_term(term)
                        && request
                            .search_term
                            .as_deref()
                            .is_none_or(|expected| expected == *term)
                })
                .ok_or(Error::Unavailable)?;
            request.search_term = Some(term.to_owned());
        }
        // 仅当情绪工具已对外声明、客户端可用且模型以空参数显式请求时，才拉取上期窗口并执行情绪预测。
        let sentiment_client = sentiment_client.filter(|client| sentiment_advertised && client.available() && proposal.tool_calls.iter().any(|call| {
            call.name == sentiment::TOOL_NAME && call.arguments.is_empty()
        }));
        audit.stage = "evidence";
        let Loaded {
            mut evidence,
            generation,
            sentiment_previous,
        } = load(repository, actor, id, &policy, &request, sentiment_client.is_some()).await?;
        check_cancelled()?;
        // 技能配置代数变更意味着中途权限或配置已切换，返回冲突终止本次生成。
        if generation != initial.generation {
            return Err(Error::Store(StoreError::Conflict));
        }
        if evidence.examples.is_empty() {
            return Ok(None);
        }
        let mut sentiment_source_digest = None;
        let summary = if let Some((client, previous)) = sentiment_client.zip(sentiment_previous.as_ref()) {
            let summary = sentiment_summary(client, &evidence, previous).await;
            if summary.is_some() { sentiment_source_digest = Some(sentiment_digest(&evidence, previous)); }
            summary
        } else { None };
        check_cancelled()?;
        let mut calls = proposal.tool_calls.iter().collect::<Vec<_>>();
        // 循环将终轮工具响应压入上下文预算内：优先剥离可选情绪工具与提示，再逐条裁剪样本直至至少留 1 条。
        let packet = loop {
            let packet = followup(&messages, &calls, &evidence, summary.as_ref());
            if fits(&packet) {
                break packet;
            }
            if sentiment_advertised {
                sentiment_advertised = false;
                sentiment_source_digest = None;
                calls.retain(|call| call.name != sentiment::TOOL_NAME);
                messages = base_messages.clone();
                continue;
            }
            if evidence.examples.len() <= 1 {
                return Err(Error::Unavailable);
            }
            evidence.examples.pop();
        };
        // 若情绪工具最终未产出有效摘要或因预算被剥离，将其从审计记录的 `tools_used` 中移除以维持契约一致。
        if sentiment_source_digest.is_none() { names.retain(|name| name != sentiment::TOOL_NAME); }
        audit.tool_count = names.len();
        audit.stage = "inference";
        let inference = transport.infer(&selection, &packet, cancel.clone());
        // 使用了情绪摘要时抑制流式增量透出，确保在落盘复核通过前不提前向客户端暴露文本。
        let result = if sentiment_source_digest.is_some() {
            super::stream_response::without_deltas(inference).await
        } else {
            inference.await
        }
        .map_err(|_| Error::Unavailable)?;
        check_cancelled()?;
        if result.finish_reason != "stop"
            || !result.tool_calls.is_empty()
            || js_trim(&result.text).is_empty()
            || result.text.len() > 8192
        {
            return Err(Error::Unavailable);
        }
        let digest = evidence_digest(&evidence);
        let draft = DraftRecord {
            version: 1,
            kind: request.kind,
            window_end: evidence.window_end,
            source_digest: digest,
            example_count: evidence.examples.len(),
            skill_generation: generation,
            draft: result.text,
            tools_used: Some(names),
            match_excerpt: request.search_term.is_some(),
            search_term: request.search_term,
            sentiment_source_digest,
        };
        audit.stage = "persist";
        // 由仓储事务重新校验 `expected_sequence` 与 `recheck` 证据摘要后原子保存助手消息。
        let message = repository
            .ai_conversation(
                actor,
                AiOperation::GroupDraftSave {
                    id: id.into(),
                    draft,
                    cancel: cancel.clone(),
                    input: AssistantInput {
                        content: String::new(),
                        expected_sequence: request.expected_sequence,
                        model_id: selection.profile_id,
                        model_version: selection.model_version,
                        config_revision: selection.configuration_revision as i64,
                    },
                },
                policy,
            )
            .await
            .map_err(|_| Error::Unavailable)?
            .map_err(Error::Store)?;
        Ok(Some(message))
    }
    .await;
    audit.finish(&result, check_cancelled().is_err(), |error| match error {
        Error::Quota(error) => Some(*error),
        _ => None,
    });
    result
}

#[cfg(test)]
mod sentiment_tests {
    use super::super::group_evidence::EvidenceExample;
    use super::*;

    #[test]
    fn digest_covers_both_windows_and_only_the_first_four_examples() {
        let sample = |start: &str, end: &str| GroupEvidence {
            window_start: start.into(),
            window_end: end.into(),
            posts_count: 5,
            comments_count: 0,
            examples: (1..=5)
                .map(|id| EvidenceExample {
                    kind: "post".into(),
                    source_id: id,
                    post_id: id,
                    excerpt: format!("evidence-{id}"),
                })
                .collect(),
        };
        let mut current = sample("2026-11-15T00:00:00.000000", "2026-11-22T00:00:00.000000");
        let mut previous = sample("2026-11-08T00:00:00.000000", "2026-11-15T00:00:00.000000");
        let digest = sentiment_digest(&current, &previous);
        current.examples[4].excerpt = "unused".into();
        assert_eq!(sentiment_digest(&current, &previous), digest);
        previous.examples[3].excerpt = "changed".into();
        assert_ne!(sentiment_digest(&current, &previous), digest);

        let mut record = json!({"version":1,"kind":"weekly_report","window_end":current.window_end,
            "source_digest":evidence_digest(&current),"example_count":5,"skill_generation":4,"draft":"review",
            "tools_used":["public_search",sentiment::TOOL_NAME],"sentiment_source_digest":digest});
        assert!(decode_record(&record.to_string()).is_some());
        record["tools_used"] = json!(["public_search"]);
        assert!(decode_record(&record.to_string()).is_none());
    }
}
