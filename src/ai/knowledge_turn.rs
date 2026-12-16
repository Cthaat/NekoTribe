//! Internal source revalidation boundary; it is not a public knowledge-answer endpoint.
// 单轮知识问答的源重校验执行状态机。
// 串联“检索命中 -> 前置水合 -> 过期索引回退 -> 证据裁剪 -> 模型推理 -> 后置重水合防漂移”的完整闭环，
// 全程通过 `watch::Receiver<bool>` 支持协作式取消，确保推理期间资料若被修改、删除或失权则中止交付。
use super::knowledge_source::{self, Candidate, Source};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
};
use tokio::sync::watch;

/// 单轮知识问答流程中可能出现的业务、权限、一致性及基础设施错误。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnError {
    /// 用户会话失效或未通过实时检查。
    Session,
    /// 当前用户对目标作用域或群组无访问权限。
    Forbidden,
    /// 目标资源已不可见或隐藏。
    Hidden,
    /// 候选引用格式非法、超出作用域约束或包含重复/未知来源。
    InvalidSource,
    /// 推理前后或历史依赖中的资料内容/版本发生漂移或权限被回收。
    SourceChanged,
    /// 模型返回内容为空或超出最大长度限制。
    InvalidAnswer,
    /// 模型输出未通过 JSON 结构或引用编号/指纹校验。
    InvalidCitations,
    /// 系统提示词、历史上下文与当前证据总计超出模型窗口预算。
    ContextTooLarge,
    /// 收到调用方或客户端断开触发的取消信号。
    Cancelled,
    /// 存储、外部索引或模型推理等上游依赖失败。
    Dependency,
    /// 触发用户或服务级 AI 配额限流。
    Quota(super::model_quota::QuotaError),
}
/// 轮次各异步依赖步骤统一的 boxed future 返回类型。
pub type TurnFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, TurnError>> + Send + 'a>>;
/// 单条检索命中记录，携带候选引用、可选向量索引分块号以及是否来自外部索引的标记。
pub struct Hit {
    pub source: Candidate,
    pub chunk: Option<usize>,
    pub(crate) indexed: bool,
}

/// 根据资料三元组 `(kind, id, version)` 查找其在检索命中列表中的分块索引。
pub(super) fn chunk_for_source(hits: &[Hit], source: &Source) -> Option<usize> {
    hits.iter()
        .find(|hit| {
            hit.source.kind == source.kind
                && hit.source.id == source.id
                && hit.source.version == source.version
        })
        .and_then(|hit| hit.chunk)
}

/// 按固定滑窗策略（步长 640 字符、窗口 768 字符，分块号上限 102）提取索引分块正文。
/// 若分块超出正文范围或裁剪后仅剩空白则返回 `None`，驱动上层过滤或触发回退检索。
pub(super) fn indexed_chunk(content: &str, chunk: usize) -> Option<Vec<char>> {
    if chunk > 102 {
        return None;
    }
    let characters: Vec<char> = content.chars().skip(chunk * 640).take(768).collect();
    let excerpt: String = characters.iter().collect();
    (!crate::auth::login::js_trim(&excerpt).is_empty()).then_some(characters)
}

/// 将词法检索得到的 `Source` 列表转换为非索引、无分块偏移的 `Hit` 列表。
pub(super) fn lexical_hits(rows: &[Source]) -> Vec<Hit> {
    candidates(rows)
        .into_iter()
        .map(|source| Hit {
            source,
            chunk: None,
            indexed: false,
        })
        .collect()
}

/// 单轮知识问答的外部依赖抽象，由 `knowledge_service::Service` 或测试替身实现。
pub trait Dependencies {
    /// 词法发现候选知识源。
    fn discover(&self) -> TurnFuture<'_, Vec<Source>>;
    /// 发现检索命中（默认直接包装词法发现结果）。
    fn discover_hits(&self) -> TurnFuture<'_, Vec<Hit>> {
        let discovery = self.discover();
        Box::pin(async move { Ok(lexical_hits(&discovery.await?)) })
    }
    /// 推理前按候选列表水合实时资料内容。
    fn hydrate<'a>(&'a self, candidates: &'a [Candidate]) -> TurnFuture<'a, Vec<Source>>;
    /// 推理后重水合以校验资料未变更（默认复用 `hydrate`，群组文档场景会覆写为严格模式）。
    fn rehydrate<'a>(&'a self, candidates: &'a [Candidate]) -> TurnFuture<'a, Vec<Source>> {
        self.hydrate(candidates)
    }
    /// 当索引命中水合全为空时提供的降级刷新钩子（例如回退至词法搜索）。
    fn refresh_stale(&self, _hits: &[Hit]) -> Option<TurnFuture<'_, Vec<Hit>>> {
        None
    }
    /// 按上下文窗口预算对资料正文做片段截取与截断。
    fn select_evidence(&self, sources: &[Source], _hits: &[Hit]) -> Result<Vec<Source>, TurnError> {
        Ok(sources.to_vec())
    }
    /// 调用大模型依据裁剪后的证据生成原始回答文本。
    fn infer<'a>(&'a self, sources: &'a [Source]) -> TurnFuture<'a, String>;
}
/// 单轮状态机输出结果：未命中可用资料时 `answer` 为 `None`，否则返回原始回答文本与参与推理的源引用列表。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnResult {
    pub answer: Option<String>,
    pub sources: Vec<Candidate>,
}

fn candidates(rows: &[Source]) -> Vec<Candidate> {
    rows.iter().map(Source::reference).collect()
}
/// 校验水合返回的资料集合必须是 `expected` 的无重复子集，且每条 `(kind, id)` 对应的引用完全一致。
fn check_rows(expected: &[Candidate], rows: &[Source]) -> Result<(), TurnError> {
    if rows.len() > expected.len() {
        return Err(TurnError::InvalidSource);
    }
    let expected: HashMap<_, _> = expected
        .iter()
        .map(|v| ((&v.kind, v.id), v))
        .collect();
    let mut seen = HashSet::new();
    for row in rows {
        let key = (&row.kind, row.id);
        if !seen.insert(key) || expected.get(&key).copied() != Some(&row.reference()) {
            return Err(TurnError::InvalidSource);
        }
    }
    Ok(())
}
/// 持续监听取消通道直至值变为 `true`；未传入取消通道或发送端已关闭时永久挂起。
async fn cancelled(mut signal: Option<watch::Receiver<bool>>) {
    if let Some(ref mut receiver) = signal {
        loop {
            if *receiver.borrow() {
                return;
            }
            if receiver.changed().await.is_err() {
                break;
            }
        }
    }
    std::future::pending::<()>().await;
}
/// 使用偏向选择（`biased`）并发监听取消信号与异步任务，确保取消分支始终享有最高优先级。
async fn checked<T>(
    future: TurnFuture<'_, T>,
    signal: Option<watch::Receiver<bool>>,
) -> Result<T, TurnError> {
    tokio::select! { biased; _=cancelled(signal)=>Err(TurnError::Cancelled), result=future=>result }
}

/// 校验命中引用格式、回源水合正文，并剔除索引分块已超出当前正文边界的过期条目。
async fn hydrate_hits(
    deps: &impl Dependencies,
    hits: &[Hit],
    signal: Option<watch::Receiver<bool>>,
) -> Result<Vec<Source>, TurnError> {
    let found: Vec<_> = hits.iter().map(|hit| hit.source.clone()).collect();
    knowledge_source::validate(1, &found).map_err(|_| TurnError::InvalidSource)?;
    let mut sources = checked(deps.hydrate(&found), signal).await?;
    check_rows(&found, &sources)?;
    sources.retain(|source| {
        chunk_for_source(hits, source)
            .is_none_or(|chunk| indexed_chunk(&source.content, chunk).is_some())
    });
    Ok(sources)
}
/// Authentication and releasing any database connection before inference are caller responsibilities.
/// 执行单轮知识问答的防漂移状态机；调用方需预先完成鉴权并确保推理阶段不占用数据库连接。
pub async fn run(
    deps: &impl Dependencies,
    signal: Option<watch::Receiver<bool>>,
) -> Result<TurnResult, TurnError> {
    // 阶段 1：发现候选并首次水合；若索引命中全部因版本/分块过期被滤空，尝试回退刷新。
    let mut hits = checked(deps.discover_hits(), signal.clone()).await?;
    let mut sources = hydrate_hits(deps, &hits, signal.clone()).await?;
    if !hits.is_empty() && sources.is_empty() {
        if let Some(refresh) = deps.refresh_stale(&hits) {
            hits = checked(refresh, signal.clone()).await?;
            sources = hydrate_hits(deps, &hits, signal.clone()).await?;
        }
    }
    // 无任何有效可引用资料时直接短路返回，避免在无证据情况下调用模型。
    if sources.is_empty() {
        return Ok(TurnResult {
            answer: None,
            sources: vec![],
        });
    }
    // 阶段 2：按预算裁剪证据，并仅保留真正进入提示词的前缀源集合用于后置校验。
    let evidence = deps.select_evidence(&sources, &hits)?;
    let sources = &sources[..evidence.len()];
    let used = candidates(sources);
    // 阶段 3：执行模型推理并校验输出非空且不超过 64KB。
    let answer = checked(deps.infer(&evidence), signal.clone()).await?;
    if answer.is_empty() || answer.len() > 65536 {
        return Err(TurnError::InvalidAnswer);
    }
    // 阶段 4：推理后重水合已使用的源集合，验证归属字段与完整正文均未在推理期间发生变更。
    let after = checked(deps.rehydrate(&used), signal.clone()).await?;
    check_rows(&used, &after)?;
    if signal.as_ref().is_some_and(|s| *s.borrow()) {
        return Err(TurnError::Cancelled);
    }
    let current: HashMap<_, _> = after.iter().map(|row| ((&row.kind, row.id), row)).collect();
    if after.len() != sources.len()
        || sources.iter().any(|row| {
            current.get(&(&row.kind, row.id)).is_none_or(|item| {
                item.post_id != row.post_id
                    || item.group_id != row.group_id
                    || item.content != row.content
            })
        })
    {
        return Err(TurnError::SourceChanged);
    }
    Ok(TurnResult {
        answer: Some(answer),
        sources: used,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct IndexedHit;

    impl Dependencies for IndexedHit {
        fn discover(&self) -> TurnFuture<'_, Vec<Source>> {
            Box::pin(async { Ok(vec![source()]) })
        }

        fn discover_hits(&self) -> TurnFuture<'_, Vec<Hit>> {
            Box::pin(async {
                let mut hits = lexical_hits(&[source()]);
                hits[0].chunk = Some(1);
                hits[0].indexed = true;
                Ok(hits)
            })
        }

        fn hydrate<'a>(&'a self, _: &'a [Candidate]) -> TurnFuture<'a, Vec<Source>> {
            self.discover()
        }

        fn refresh_stale(&self, hits: &[Hit]) -> Option<TurnFuture<'_, Vec<Hit>>> {
            assert_eq!(hits[0].chunk, Some(1));
            Some(Box::pin(async { Ok(lexical_hits(&[source()])) }))
        }

        fn select_evidence(&self, sources: &[Source], hits: &[Hit]) -> Result<Vec<Source>, TurnError> {
            assert_eq!(hits[0].chunk, None);
            Ok(sources.to_vec())
        }

        fn infer<'a>(&'a self, _: &'a [Source]) -> TurnFuture<'a, String> {
            Box::pin(async { Ok("answer".into()) })
        }
    }

    fn source() -> Source {
        Source {
            revision: None,
            kind: "post".into(),
            id: 1,
            post_id: 1,
            group_id: 0,
            content: "公开内容".into(),
            version: "a".repeat(64),
        }
    }

    #[tokio::test]
    async fn refreshes_when_indexed_chunk_is_outside_the_current_body() {
        let result = run(&IndexedHit, None).await.unwrap();
        assert_eq!(result.answer.as_deref(), Some("answer"));
        assert_eq!(result.sources, candidates(&[source()]));
    }
}
