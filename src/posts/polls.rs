// 普通帖与群组帖投票（Poll）领域逻辑与 Oracle 事务存储模块。
// 核心流程：创建阶段通过 `parse_draft` 校验选项数量、文案、去重及 UTC 毫秒截止时间，并在发帖事务内由 `attach` 写入主表与选项表；查询与投票由 `execute -> run -> transact` 执行，写路径加锁校验帖子可见性、群组权限、截止状态、重复投票及选项合法性后原子写入选票并回读最新统计。
// 关键不变量：选项百分比基于总选票数保留 1 位小数（0 票时为 `0.0`）；并发重复投票由数据库唯一约束（ORA-00001）兜底映射为 `Outcome::Duplicate`；旧库尚未迁移任何投票表时，带 `allow_legacy` 的历史读取遇到 ORA-00942 优雅返回 `None`。

use crate::{
    auth::{login::js_trim, readiness},
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::errors::ApiError,
};
use chrono::{DateTime, Datelike, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, sync::OnceLock};

/// `post-polls.json` 契约配置，定义选项数量/字节上限及投票读写 SQL 集合。
#[derive(Deserialize)]
struct Contract {
    min_options: usize,
    max_options: usize,
    max_option_bytes: usize,
    sql: Sql,
}

/// 投票主表、选项表、统计查询、选票/投票记录写入及表存在性探测 SQL。
#[derive(Deserialize)]
struct Sql {
    insert_poll: String,
    insert_option: String,
    read: String,
    insert_ballot: String,
    insert_vote: String,
    any_table_present: String,
}

/// 懒加载并全局缓存 `post-polls.json` 契约配置。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!("../../contracts/requirements/post-polls.json"))
            .expect("valid post polls contract")
    })
}

/// 经校验并规范化后的投票创建草稿，用于正式发帖落库与草稿箱持久化。
#[derive(Clone, Debug, Serialize)]
pub struct Draft {
    options: Vec<String>,
    multiple: bool,
    closes_at: String,
}

impl Draft {
    /// 返回已标准化为 UTC 毫秒级 RFC3339 的投票截止时间字符串，供定时草稿比较先后关系。
    pub(super) fn cutoff(&self) -> &str {
        &self.closes_at
    }
}

/// 外部投票创建请求反序列化载荷，严格拒绝未知字段。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DraftBody {
    options: Vec<String>,
    multiple: bool,
    closes_at: String,
}

/// 解析并校验投票创建草稿：验证选项数量范围、JS 空白裁剪后的非空与字节上限、选项严格去重，并将截止时间规范化为 UTC 毫秒串。
pub(crate) fn parse_draft(raw: &str) -> Result<Draft, ApiError> {
    let invalid = || ApiError::bad_request("poll 参数错误");
    let DraftBody {
        options,
        multiple,
        closes_at,
    } = serde_json::from_str(raw).map_err(|_| invalid())?;
    let policy = contract();
    if !(policy.min_options..=policy.max_options).contains(&options.len()) {
        return Err(invalid());
    }
    let options: Vec<_> = options
        .iter()
        .map(|value| js_trim(value).to_owned())
        .collect();
    // 逐项校验裁剪后的选项非空、未超字节上限且不与先前选项重复。
    let mut unique = HashSet::with_capacity(options.len());
    for text in &options {
        if text.is_empty() || text.len() > policy.max_option_bytes {
            return Err(ApiError::bad_request("投票选项参数错误"));
        }
        if !unique.insert(text) {
            return Err(ApiError::bad_request("投票选项不能重复"));
        }
    }
    let closes_at = utc_milliseconds(&closes_at)
        .ok_or_else(|| ApiError::bad_request("投票截止时间参数错误"))?;
    Ok(Draft { options, multiple, closes_at })
}

/// 严格解析 RFC3339 时间字符串并统一输出为 UTC 毫秒精度格式（`YYYY-MM-DDTHH:MM:SS.sssZ`）。
/// 额外约束：要求大写 `'T'` 分隔符、拒绝小写末尾 `'z'`、拒绝闰秒（`>= 60`）并将年份限制在 `1..=9999`，确保与 Oracle 时间戳格式和字典序比较一致。
pub(super) fn utc_milliseconds(raw: &str) -> Option<String> {
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .filter(|_| {
            let bytes = raw.as_bytes();
            bytes.get(10) == Some(&b'T')
                && !raw.ends_with('z')
                && bytes.get(17..19).is_some_and(|second| second < &b"60"[..])
        })
        .map(|date| date.with_timezone(&Utc))
        .filter(|date| (1..=9999).contains(&date.year()))
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
}

/// 投票提交请求体结构，严格拒绝除 `option_ids` 之外的未知字段。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BallotBody {
    option_ids: Vec<f64>,
}

/// 解析并校验选票选项列表：要求数量在 `1..=max_options` 之间，且每项为无小数、范围内、互不重复的 1-based 整数编号。
pub(crate) fn parse_ballot(raw: &[u8]) -> Result<Vec<i64>, ApiError> {
    let invalid = || ApiError::bad_request("option_ids 参数错误");
    let BallotBody { option_ids } = serde_json::from_slice(raw).map_err(|_| invalid())?;
    let max = contract().max_options;
    if !(1..=max).contains(&option_ids.len()) {
        return Err(invalid());
    }
    let mut choices = Vec::with_capacity(option_ids.len());
    for choice in option_ids {
        if !(1.0..=max as f64).contains(&choice)
            || choice.fract() != 0.0
            || choices.contains(&(choice as i64))
        {
            return Err(invalid());
        }
        choices.push(choice as i64);
    }
    Ok(choices)
}

/// 判定当前会话是否运行在默认模式属主下，用于旧库缺表降级安全检查。
const OWNER_SCHEMA: &str = "SELECT 1 FROM dual WHERE USER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA')";
/// 分配新投票主键 ID 的 Oracle 序列查询。
const NEXT_ID: &str = "SELECT seq_post_poll_id.NEXTVAL AS id FROM dual";

/// 在当前事务内校验 `post-polls` 所需全部表、约束与序列是否就绪。
pub(crate) fn require_schema(tx: &impl Transaction) -> Result<(), DbError> {
    let snapshot = readiness::collect_feature_with("post-polls", |sql, binds| {
        tx.query(sql, binds)?
            .iter()
            .map(|row| serde_json::to_value(row).map_err(|_| DbError::SchemaNotReady))
            .collect()
    })?;
    readiness::validate_feature_snapshot(&snapshot, "post-polls")
        .map_err(|_| DbError::SchemaNotReady)
}

/// 检查当前是否处于属主模式且完全未创建任何投票相关表（用以区分未迁移旧库与半迁移/无权异常）。
fn no_owned_poll_tables(tx: &impl Transaction) -> Result<bool, DbError> {
    Ok(!tx.query(OWNER_SCHEMA, BindMap::new())?.is_empty()
        && tx
            .query(&contract().sql.any_table_present, BindMap::new())?
            .is_empty())
}

/// 投票归属目标：普通帖子或群组帖子。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
    Regular(i64),
    Group { group_id: i64, post_id: i64 },
}

impl Target {
    /// 提取目标对应的帖子主键（普通帖 ID 或群组帖 ID）。
    fn post_id(self) -> i64 {
        match self {
            Self::Regular(id) | Self::Group { post_id: id, .. } => id,
        }
    }
}

/// 构造 `i64` 类型的 SQL 命名绑定键值对。
fn number(key: &str, number: i64) -> (String, DbValue) {
    (key.into(), DbValue::I64(number))
}

/// 从查询结果行提取必填整数列，缺失或类型不符时返回 `DbError::ExpectedNumber`。
fn integer(row: &DbRow, field: &str) -> Result<i64, DbError> {
    row.get(field)
        .and_then(DbValue::as_i64)
        .ok_or_else(|| DbError::ExpectedNumber(field.into()))
}

/// 在发帖事务内为指定普通帖或群组帖挂载投票主记录及 1-based 编号的选项记录。
/// 若 SQL 条件判定截止时间不晚于数据库当前时间（影响 0 行），返回 `Ok(false)` 交由调用方拒绝发帖。
pub(crate) fn attach(
    tx: &impl Transaction,
    target: Target,
    draft: &Draft,
) -> Result<bool, DbError> {
    let id_row = tx.query(NEXT_ID, BindMap::new())?;
    let poll_id = integer(id_row.first().ok_or(DbError::SchemaNotReady)?, "ID")?;
    if !(1..=9_007_199_254_740_991).contains(&poll_id) {
        return Err(DbError::SchemaNotReady);
    }
    let (regular, group) = match target {
        Target::Regular(id) => (DbValue::I64(id), DbValue::Null),
        Target::Group { post_id, .. } => (DbValue::Null, DbValue::I64(post_id)),
    };
    let sql = &contract().sql;
    // `insert_poll` 内含截止时间晚于 `SYSTIMESTAMP` 的条件，返回 0 行说明截止时间已过期。
    match tx.execute(
        &sql.insert_poll,
        BindMap::from([
            number("poll_id", poll_id),
            ("post_id".into(), regular),
            ("group_post_id".into(), group),
            number("allow_multiple", i64::from(draft.multiple)),
            ("closes_at".into(), DbValue::String(draft.closes_at.clone())),
        ]),
    )? {
        0 => return Ok(false),
        1 => {}
        _ => return Err(DbError::SchemaNotReady),
    }
    // 按前端传入顺序依次写入从 1 开始递增的选项编号及文案。
    for (index, text) in draft.options.iter().enumerate() {
        if tx.execute(
            &sql.insert_option,
            BindMap::from([
                number("poll_id", poll_id),
                number("option_id", index as i64 + 1),
                ("option_text".into(), DbValue::String(text.clone())),
            ]),
        )? != 1
        {
            return Err(DbError::SchemaNotReady);
        }
    }
    Ok(true)
}

/// 对外返回的单个投票选项统计视图。
#[derive(Debug, PartialEq, Serialize)]
pub struct PollOption {
    pub option_id: i64,
    pub text: String,
    pub votes_count: i64,
    pub percent: f64,
}

/// 对外返回的完整投票详情与当前查看者投票状态视图。
#[derive(Debug, PartialEq, Serialize)]
pub struct Poll {
    pub poll_id: i64,
    pub multiple: bool,
    pub closes_at: String,
    pub closed: bool,
    pub total_ballots: i64,
    pub my_option_ids: Vec<i64>,
    pub options: Vec<PollOption>,
}

/// 批量读取普通帖历史投票的结果枚举，区分就绪结果与架构未就绪。
pub enum History {
    Ready(Vec<Option<Poll>>),
    Unavailable,
}

/// 批量读取多篇普通帖的投票详情（允许旧库未建投票表时降级返回 `None`），供帖子列表水合使用。
pub(crate) fn read_regular_history(
    connection: &oracle::Connection,
    viewer: Option<u64>,
    ids: Vec<u64>,
) -> Result<History, DbError> {
    let tx = OracleTx::new(connection);
    let results = ids
        .into_iter()
        .map(|id| read(&tx, viewer, Target::Regular(id as i64), true))
        .collect();
    match results {
        Ok(polls) => Ok(History::Ready(polls)),
        Err(DbError::SchemaNotReady) => Ok(History::Unavailable),
        Err(error) => Err(error),
    }
}

/// 查询指定目标帖子的投票主信息、各选项票数占比及当前查看者已选选项列表。
/// 当 `allow_legacy` 为 `true` 且在属主模式遇到 ORA-00942 且无任何投票表时，降级返回 `Ok(None)`。
pub(crate) fn read(
    tx: &impl Transaction,
    viewer: Option<u64>,
    target: Target,
    allow_legacy: bool,
) -> Result<Option<Poll>, DbError> {
    let rows = match tx.query(
        &contract().sql.read,
        BindMap::from([
            (
                "viewer_id".into(),
                viewer
                    .map(|id| DbValue::I64(id as i64))
                    .unwrap_or(DbValue::Null),
            ),
            number("post_id", target.post_id()),
            number(
                "is_group",
                i64::from(matches!(target, Target::Group { .. })),
            ),
        ]),
    ) {
        Ok(rows) => rows,
        Err(error) if has_oracle_code(&error, 942) => {
            if allow_legacy && no_owned_poll_tables(tx)? {
                return Ok(None);
            }
            return Err(DbError::SchemaNotReady);
        }
        Err(error) => return Err(error),
    };
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    let total = integer(first, "TOTAL_BALLOTS")?;
    let mut poll = Poll {
        poll_id: integer(first, "POLL_ID")?,
        multiple: integer(first, "ALLOW_MULTIPLE")? == 1,
        closes_at: required_text(first, "CLOSES_AT")?,
        closed: integer(first, "IS_CLOSED")? == 1,
        total_ballots: total,
        my_option_ids: Vec::new(),
        options: Vec::with_capacity(rows.len()),
    };
    // 聚合每行选项统计：收集查看者已选 `option_id`，并按总票数计算保留一位小数的百分比。
    for row in &rows {
        let option_id = integer(row, "OPTION_ID")?;
        let votes = integer(row, "VOTES_COUNT")?;
        if integer(row, "SELECTED")? == 1 {
            poll.my_option_ids.push(option_id);
        }
        poll.options.push(PollOption {
            option_id,
            text: required_text(row, "OPTION_TEXT")?,
            votes_count: votes,
            percent: if total == 0 {
                0.0
            } else {
                (votes as f64 * 1000.0 / total as f64).round() / 10.0
            },
        });
    }
    Ok(Some(poll))
}

/// 从查询行提取必填文本字段，缺失视为架构不匹配（`DbError::SchemaNotReady`）。
fn required_text(row: &DbRow, key: &str) -> Result<String, DbError> {
    row.get(key)
        .and_then(DbValue::as_str)
        .map(str::to_owned)
        .ok_or(DbError::SchemaNotReady)
}

/// 投票端点支持的操作枚举：只读查询或提交选票。
pub enum Operation {
    Read,
    Vote(Vec<i64>),
}

/// 投票读写操作的领域结果枚举，交由 `poll_http` 映射为精确 HTTP 状态码。
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Found(Poll),
    MissingPost,
    MissingGroup,
    MissingPoll,
    Forbidden,
    Closed,
    Duplicate,
    InvalidChoice,
    Unavailable,
}

/// 校验普通帖未删除、已进入信息流视图且对当前查看者可见的基础查询。
const REGULAR_VISIBLE: &str =
    "SELECT p.post_id FROM n_posts p WHERE p.post_id=:post_id AND p.is_deleted=0
 AND EXISTS (SELECT 1 FROM v_post_feed_item v WHERE v.post_id=p.post_id)
 AND fn_can_view_post(:viewer_id,p.post_id)=1";

/// 投票查询与提交的数据库总入口：检查投票 schema 就绪并将 `SchemaNotReady` 归并为 `Outcome::Unavailable`。
pub(crate) fn execute(
    connection: &oracle::Connection,
    viewer: Option<u64>,
    target: Target,
    operation: Operation,
) -> Result<Outcome, DbError> {
    let tx = OracleTx::new(connection);
    if require_schema(&tx).is_err() {
        return Ok(Outcome::Unavailable);
    }
    match run(&tx, viewer, target, operation) {
        Err(DbError::SchemaNotReady) => Ok(Outcome::Unavailable),
        result => result,
    }
}

/// 事务生命周期包装器：只读查询直接返回，投票写入仅在返回 `Outcome::Found` 时提交，其余任何拒绝或异常均回滚。
fn run(
    tx: &impl Transaction,
    viewer: Option<u64>,
    target: Target,
    operation: Operation,
) -> Result<Outcome, DbError> {
    let voting = matches!(operation, Operation::Vote(_));
    let result = transact(tx, viewer, target, operation);
    if !voting {
        return result;
    }
    match result {
        Ok(outcome @ Outcome::Found(_)) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(outcome)
        }
        other => {
            tx.rollback()?;
            other
        }
    }
}

/// 投票事务核心流程：按普通帖或群组帖校验存在性/可见性/参与权限并按需加行锁，校验截止与选票合法性后落库并回读最新统计。
fn transact(
    tx: &impl Transaction,
    viewer: Option<u64>,
    target: Target,
    operation: Operation,
) -> Result<Outcome, DbError> {
    let voting = matches!(operation, Operation::Vote(_));
    match target {
        Target::Regular(post_id) => {
            // 投票写入时对普通帖主行加 `FOR UPDATE` 锁，防止与删帖或修改可见性产生竞态。
            let sql = if voting {
                format!("{REGULAR_VISIBLE} FOR UPDATE OF p.post_id")
            } else {
                REGULAR_VISIBLE.to_owned()
            };
            let visible = tx.query(
                &sql,
                BindMap::from([
                    number("post_id", post_id),
                    (
                        "viewer_id".into(),
                        viewer
                            .map(|id| DbValue::I64(id as i64))
                            .unwrap_or(DbValue::Null),
                    ),
                ]),
            )?;
            if visible.is_empty() {
                return Ok(Outcome::MissingPost);
            }
        }
        Target::Group { group_id, post_id } => {
            // 群组投票读写均要求登录态；写入前先锁群组行，再校验群组可访问、帖子归属及成员发言/投票权限。
            let Some(viewer) = viewer else {
                return Ok(Outcome::Forbidden);
            };
            let actor = viewer as i64;
            if voting
                && tx
                    .query(
                        crate::group_post_write::LOCK,
                        BindMap::from([number("group_id", group_id)]),
                    )?
                    .is_empty()
            {
                return Ok(Outcome::MissingGroup);
            }
            let rows = tx.query(
                crate::group_content::POSTS,
                BindMap::from([
                    number("viewer_id", actor),
                    number("group_id", group_id),
                    number("post_id", post_id),
                    number("start_row", 1),
                    number("end_row", 1),
                    ("post_type".into(), DbValue::String("all".into())),
                ]),
            )?;
            let first = rows.first().ok_or(DbError::SchemaNotReady)?;
            if integer(first, "GROUP_ALLOWED")? != 1 {
                return Ok(Outcome::MissingGroup);
            }
            if first.get("POST_ID").and_then(DbValue::as_i64) != Some(post_id) {
                return Ok(Outcome::MissingPost);
            }
            if voting {
                let rows = tx.query(
                    crate::group_post_write::POST,
                    BindMap::from([number("user_id", actor), number("group_id", group_id)]),
                )?;
                if integer(rows.first().ok_or(DbError::SchemaNotReady)?, "ALLOWED")? != 1 {
                    return Ok(Outcome::Forbidden);
                }
            }
        }
    }
    let Some(poll) = read(tx, viewer, target, false)? else {
        return Ok(Outcome::MissingPoll);
    };
    let Operation::Vote(choices) = operation else {
        return Ok(Outcome::Found(poll));
    };
    let actor = viewer.ok_or(DbError::SchemaNotReady)?;
    // 业务前置检查：禁止向已截止投票提交、禁止重复投票，且单选必须恰选 1 项、所有选项 ID 须存在于原帖投票中。
    if poll.closed {
        return Ok(Outcome::Closed);
    }
    if !poll.my_option_ids.is_empty() {
        return Ok(Outcome::Duplicate);
    }
    if (!poll.multiple && choices.len() != 1)
        || choices.is_empty()
        || choices
            .iter()
            .any(|id| !poll.options.iter().any(|option| option.option_id == *id))
    {
        return Ok(Outcome::InvalidChoice);
    }

    let sql = &contract().sql;
    let binds = BindMap::from([
        number("poll_id", poll.poll_id),
        number("user_id", actor as i64),
    ]);
    // 写入选票主记录：SQL 条件拦截临界点截止（返回 0 行），唯一索引冲突（ORA-00001）拦截并发重复提交。
    match tx.execute(&sql.insert_ballot, binds.clone()) {
        Ok(0) => return Ok(Outcome::Closed),
        Ok(1) => {}
        Err(error) if has_oracle_code(&error, 1) => return Ok(Outcome::Duplicate),
        Err(error) => return Err(error),
        Ok(_) => return Err(DbError::SchemaNotReady),
    }
    for id in choices {
        let mut binds = binds.clone();
        binds.insert("option_id".into(), DbValue::I64(id));
        if tx.execute(&sql.insert_vote, binds)? != 1 {
            return Err(DbError::SchemaNotReady);
        }
    }
    // 同一事务内回读最新票数与个人已选状态返回给调用方。
    Ok(Outcome::Found(
        read(tx, Some(actor), target, false)?.ok_or(DbError::SchemaNotReady)?,
    ))
}

/// 判断数据库错误是否携带指定的 Oracle 错误号（如 `942` 表不存在、`1` 唯一约束冲突）。
fn has_oracle_code(error: &DbError, code: i32) -> bool {
    matches!(error, DbError::Oracle(error) if error.db_error().is_some_and(|error| error.code() == code))
}

#[cfg(test)]
mod tests;
