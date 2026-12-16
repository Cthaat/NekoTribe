//! Oracle reader for the group-brief Skill's public activity snapshot.
// 群运营草稿（`group-brief` Skill）的 Oracle 公开活动快照读取模块。
// 通过执行内嵌契约 `contracts/requirements/ai-group-evidence.json` 中的只读 SQL，
// 一次性拉取目标群组回看窗口（7 或 30 天）内的发帖/评论汇总计数及最多 8 条代表性摘录；
// 上游由 `group_draft` 及其落盘复核逻辑调用，关键不变量是严格校验时间窗口格式、行间汇总字段一致及样本约束。
use crate::db::{
    oracle::{bind_refs, bind_values, BindMap},
    value::DbValue,
};
use oracle::Connection;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

/// JavaScript 安全整数上限（2^53 - 1），作为 ID 与计数的合法边界。
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// 群组证据读取失败分类。
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// 调用参数越界或格式非法（如回看天数非 7/30、检索词含控制字符等）。
    Invalid,
    /// SQL 未返回任何记录，表示用户无权访问该群或群不可用。
    Forbidden,
    /// Oracle 查询异常或返回数据违背契约不变量。
    Store,
}

/// 群组公开活动快照查询条件。
pub struct EvidenceQuery<'a> {
    /// 窗口回看天数，仅允许 7 或 30。
    pub lookback_days: i64,
    /// 可选关键词过滤项。
    pub search_term: Option<&'a str>,
    /// 是否要求在摘录正文内匹配 `search_term`。
    pub match_excerpt: bool,
    /// 可选固定窗口截止时间（微秒级无时区 ISO 格式），用于复核或查询上一周期。
    pub window_end: Option<&'a str>,
}

/// 群组证据中的单条代表性内容摘录（帖子或评论）。
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceExample {
    pub kind: String,
    pub source_id: i64,
    pub post_id: i64,
    pub excerpt: String,
}

/// 单个时间窗口内的群组公开活动统计与样本快照。
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupEvidence {
    pub window_start: String,
    pub window_end: String,
    pub posts_count: i64,
    pub comments_count: i64,
    pub examples: Vec<EvidenceExample>,
}

/// 校验时间窗口字符串严格匹配 `YYYY-MM-DDTHH:MM:SS.ffffff` 格式。
pub(super) fn valid_timestamp(value: &str) -> bool {
    static TIMESTAMP: OnceLock<regex::Regex> = OnceLock::new();
    TIMESTAMP
        .get_or_init(|| {
            regex::Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}$")
                .expect("fixed timestamp format")
        })
        .is_match(value)
}

/// 将单行 SQL 结果归并到 `GroupEvidence`：核对窗口/计数行间一致、样本最多 8 条及字段契约。
fn read_snapshot_row(row: &oracle::Row, result: &mut Option<GroupEvidence>) -> Result<(), Error> {
    let start: String = row.get("WINDOW_START").map_err(|_| Error::Store)?;
    let end: String = row.get("WINDOW_END").map_err(|_| Error::Store)?;
    let posts: i64 = row.get("POSTS_COUNT").map_err(|_| Error::Store)?;
    let comments: i64 = row.get("COMMENTS_COUNT").map_err(|_| Error::Store)?;
    let first = result.is_none();
    // 首行初始化前校验时间窗合法（start < end）以及帖子/评论计数落在非负安全整数范围内。
    if first
        && (!valid_timestamp(&start)
            || !valid_timestamp(&end)
            || start >= end
            || !(0..=MAX_SAFE_INTEGER).contains(&posts)
            || !(0..=MAX_SAFE_INTEGER).contains(&comments))
    {
        return Err(Error::Store);
    }
    let evidence = result.get_or_insert_with(|| GroupEvidence {
        window_start: start.clone(),
        window_end: end.clone(),
        posts_count: posts,
        comments_count: comments,
        examples: Vec::new(),
    });
    // 后续行必须携带完全相同的窗口汇总列，且样本总数不得超过 8 条。
    if !first
        && (evidence.window_start != start
            || evidence.window_end != end
            || evidence.posts_count != posts
            || evidence.comments_count != comments
            || evidence.examples.is_empty()
            || evidence.examples.len() >= 8)
    {
        return Err(Error::Store);
    }
    let kind: Option<String> = row.get("KIND").map_err(|_| Error::Store)?;
    let source_id: Option<i64> = row.get("SOURCE_ID").map_err(|_| Error::Store)?;
    let post_id: Option<i64> = row.get("POST_ID").map_err(|_| Error::Store)?;
    let excerpt: Option<String> = row.get("EXCERPT").map_err(|_| Error::Store)?;
    match (kind, source_id, post_id, excerpt) {
        // 当窗口内无匹配样本时，SQL 左连接仅返回 1 行且样本四列全为空。
        (None, None, None, None) if first => Ok(()),
        // 有效样本须满足类型白名单、主帖时 `source_id == post_id`、且摘录非空不超过 400 字符。
        (Some(kind), Some(source_id), Some(post_id), Some(excerpt))
            if matches!(kind.as_str(), "post" | "comment")
                && (1..=MAX_SAFE_INTEGER).contains(&source_id)
                && (1..=MAX_SAFE_INTEGER).contains(&post_id)
                && (kind != "post" || source_id == post_id)
                && !excerpt.is_empty()
                && excerpt.chars().count() <= 400 =>
        {
            evidence.examples.push(EvidenceExample {
                kind,
                source_id,
                post_id,
                excerpt,
            });
            Ok(())
        }
        _ => Err(Error::Store),
    }
}

/// The actor is authenticated by the caller and group_id comes from the current conversation.
/// 查询群组公开活动证据快照：先做参数边界校验，再执行契约 SQL 并将空集解释为无访问权限。
pub fn read_group_evidence(
    connection: &Connection,
    actor: i64,
    group_id: i64,
    query: EvidenceQuery<'_>,
) -> Result<GroupEvidence, Error> {
    // 入口白名单拦截：限制合法用户/群组 ID、7/30 天回看周期、检索词安全字符与可选截止时间格式。
    if !(1..=MAX_SAFE_INTEGER).contains(&actor)
        || !(1..=MAX_SAFE_INTEGER).contains(&group_id)
        || !matches!(query.lookback_days, 7 | 30)
        || query.search_term.is_some_and(|term| {
            term.is_empty() || term.len() > 256 || term.bytes().any(|ch| ch < 32 || ch == 127)
        })
        || query.window_end.is_some_and(|end| !valid_timestamp(end))
    {
        return Err(Error::Invalid);
    }
    #[derive(Deserialize)]
    struct Statements {
        query: String,
    }
    static SQL: OnceLock<Statements> = OnceLock::new();
    let sql = SQL.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/ai-group-evidence.json"
        ))
        .expect("valid group evidence contract")
    });
    let values = bind_values(BindMap::from([
        ("actor_id".into(), DbValue::I64(actor)),
        ("group_id".into(), DbValue::I64(group_id)),
        ("lookback_days".into(), DbValue::I64(query.lookback_days)),
        (
            "search_term".into(),
            DbValue::from_option_string(query.search_term.map(str::to_owned)),
        ),
        (
            "match_excerpt".into(),
            DbValue::I64(i64::from(query.match_excerpt)),
        ),
        (
            "window_end".into(),
            DbValue::from_option_string(query.window_end.map(str::to_owned)),
        ),
    ]));
    let rows = connection
        .query_named(&sql.query, &bind_refs(&values))
        .map_err(|_| Error::Store)?;
    let mut evidence = None;
    for row in rows {
        read_snapshot_row(&row.map_err(|_| Error::Store)?, &mut evidence)?;
    }
    // 契约 SQL 内置了群组可见性与成员/管理权限过滤，0 行即表示当前操作者无权读取。
    let result = evidence.ok_or(Error::Forbidden)?;
    // 若调用方指定了固定 `window_end`（如复核或上期窗口），校验数据库回显值精确一致。
    if query.window_end.is_some_and(|end| end != result.window_end) {
        return Err(Error::Store);
    }
    Ok(result)
}
