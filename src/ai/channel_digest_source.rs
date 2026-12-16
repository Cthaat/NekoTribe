// 频道摘要的 Oracle 只读数据源与交付前一致性校验模块。
// 复用 `chat_thread` 的 `CHANNEL_ACCESS` 与 `CHANNEL_SCOPE` CTE 校验频道访问权限及成员入群可见窗口（`membership_delta`），
// 并支持初始分页拉取（`ReadMode::Initial`）与推理后全量哈希/版本回查（`ReadMode::Delivery`）。
// 关键不变量：所有查询在只读事务中执行；单条消息不超过 64KB、整批快照不超过 512KB，
// 且送模文本按 UTF-8 字符边界截断至 1KB，同时保留全文 SHA-256 摘要用于检测推理期间的篡改或撤回。

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::{
    candidate_session::{self, Session},
    translation_binding::{Binding, BindingFile},
};
use crate::{
    chat_thread::{Settings, CHANNEL_ACCESS, CHANNEL_SCOPE},
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        value::DbValue,
    },
    direct_history::query,
};

/// 业务允许的最大正整数 ID（15 位十进制上限）。
pub(super) const MAX_ID: i64 = 999_999_999_999_999;
/// 单条源消息允许的最大字节长度（64 KiB）。
const SOURCE_LIMIT: usize = 65536;
/// 单次摘要快照允许累计读取的源消息总字节上限（512 KiB）。
const SNAPSHOT_LIMIT: usize = 524288;
/// 单条消息送入模型提示词时的截断前缀字节上限（1 KiB）。
const PREFIX_LIMIT: usize = 1024;

/// 配合 `CHANNEL_ACCESS` CTE 提取频道所属群组及当前成员的入群时间戳（`cohort`）。
const ACCESS: &str = r#"
 SELECT group_id,TO_CHAR(joined_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS cohort
 FROM channel_access"#;
/// 配合 `CHANNEL_SCOPE` CTE 校验分页游标消息对当前用户可读，并取其精确创建时间。
const CURSOR: &str = r#"
 SELECT TO_CHAR(created_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS created
 FROM readable WHERE message_id=:cursor_id"#;
/// 配合 `CHANNEL_SCOPE` CTE 投影可读频道消息的主键、正文、创建时间、版本时间戳与主题根 ID。
const PROJECTION: &str = r#"
 SELECT message_id,content,
        TO_CHAR(created_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS created,
        TO_CHAR(updated_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS source_version,
        thread_root_id
 FROM readable"#;
/// 初始取证分页条件：按 `(created_at DESC, message_id DESC)` 严格位于游标之前。
const PAGE: &str = r#"
 WHERE (:cursor_id IS NULL
        OR created_at < TO_TIMESTAMP(:created,'YYYY-MM-DD"T"HH24:MI:SS.FF6')
        OR (created_at = TO_TIMESTAMP(:created,'YYYY-MM-DD"T"HH24:MI:SS.FF6')
            AND message_id < :cursor_id))
 ORDER BY created_at DESC,message_id DESC FETCH FIRST :page_limit ROWS ONLY"#;
/// 交付复核筛选条件：按逗号包裹的 ID 白名单精确回查先前参与摘要的全部消息。
const DELIVERY: &str = r#"
 WHERE INSTR(:wanted, ',' || TO_CHAR(message_id,'TM9') || ',')>0
 ORDER BY created_at DESC,message_id DESC"#;

/// 数据源读取阶段的细粒度失败类型，供上层 HTTP 处理器映射状态码。
#[derive(Clone, Copy, Debug)]
pub(super) enum Failure {
    /// 会话已失效或被撤销（401）。
    Session,
    /// 频道、游标或已选消息不可见/被删除（404）。
    Hidden,
    /// 推理期间源消息内容、游标时间或成员队列窗口发生变动（409）。
    Changed,
    /// 数据库故障、数据契约异常或群组未获绑定配置放行（503）。
    Unavailable,
}

/// 频道摘要分页输入，禁止未知字段并默认拉取最新 20 条消息。
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Input {
    /// 可选向后翻页游标；若显式出现则必须为整数而非 `null`。
    #[serde(default, deserialize_with = "present_id")]
    before_message_id: Option<i64>,
    /// 单次拉取条数上限，合法范围为 `1..=50`。
    limit: i64,
}

/// 强制字段出现时反序列化为非空 `i64`，拒绝显式传入 `null`。
fn present_id<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
    i64::deserialize(input).map(Some)
}

impl Default for Input {
    fn default() -> Self {
        Self {
            before_message_id: None,
            limit: 20,
        }
    }
}

impl Input {
    /// 校验条数与可选游标 ID 是否落在安全范围内。
    pub fn valid(&self) -> bool {
        (1..=50).contains(&self.limit)
            && self
                .before_message_id
                .is_none_or(|id| (1..=MAX_ID).contains(&id))
    }
}

/// 已解析的分页游标定位点，用于交付复核阶段比对游标是否漂移。
#[derive(PartialEq, Eq)]
struct Cursor {
    id: i64,
    created: String,
}

/// 单条频道消息证据快照：包含供模型消费的截断前缀及用于一致性校验的全文 SHA-256 与版本元数据。
#[derive(PartialEq, Eq)]
pub(super) struct Source {
    pub id: i64,
    pub prefix: String,
    sha: [u8; 32],
    created: String,
    version: String,
    root_id: Option<i64>,
}

/// 一次完整频道取证快照，记录群组归属、成员入群基线（`cohort`）、游标和按时间正序排列的消息列表。
pub(super) struct Snapshot {
    group_id: i64,
    cohort: String,
    cursor: Option<Cursor>,
    pub messages: Vec<Source>,
}

/// 读取模式：初始取证或推理后交付一致性复核。
pub(super) enum ReadMode {
    Initial(Input),
    Delivery(Snapshot),
}

/// 在只读事务内校验会话、频道访问权与模型绑定白名单，并执行初始取证或交付复核。
pub(super) async fn read(
    pool: &OraclePool,
    settings: std::sync::Arc<Settings>,
    session: Session,
    channel: i64,
    file: &BindingFile,
    binding: &Binding,
    mode: ReadMode,
) -> Result<Snapshot, Failure> {
    let file = file.clone();
    let binding = binding.clone();
    pool.run_blocking(move |db| {
        // 使用 Oracle 只读事务确保会话校验、权限判断与消息读取看到同一事务快照。
        db.execute("SET TRANSACTION READ ONLY", &[])?;
        if !candidate_session::active(db, &session)? {
            return Ok(Err(Failure::Session));
        }
        // 读取并校验群成员历史可见性增量参数。
        let delta = settings.verified_delta(db)?;
        let viewer = i64::try_from(session.user_id).map_err(|_| DbError::SchemaNotReady)?;
        let mut binds = BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("channel_id".into(), DbValue::I64(channel)),
        ]);
        let rows = query(db, &format!("{CHANNEL_ACCESS}{ACCESS}"), binds.clone())?;
        let [scope] = rows.as_slice() else {
            // 无访问行表示频道不存在或当前用户无权访问，统一返回 Hidden 防探测；多行视为 schema 异常。
            return if rows.is_empty() {
                Ok(Err(Failure::Hidden))
            } else {
                Err(DbError::SchemaNotReady)
            };
        };
        let group_id = id(scope, "GROUP_ID")?;
        let cohort = required_text(scope, "COHORT")?;
        if let ReadMode::Delivery(previous) = &mode {
            // 交付复核阶段若频道归属群组发生变更，视为源不可见并中止交付。
            if group_id != previous.group_id {
                return Ok(Err(Failure::Hidden));
            }
        }
        // 核验该群组在当前绑定配置白名单内，且配置文件尚未发生修订变更。
        if !binding.allows_group(group_id) || !file.remains_current_blocking(&binding) {
            return Ok(Err(Failure::Unavailable));
        }
        binds.insert("membership_delta".into(), DbValue::I64(delta));
        read_messages(db, binds, group_id, cohort, mode)
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

/// 在同一只读事务中解析游标并按 `ReadMode` 拉取或复核可读消息列表。
fn read_messages(
    db: &oracle::Connection,
    mut binds: BindMap,
    group_id: i64,
    cohort: String,
    mode: ReadMode,
) -> Result<Result<Snapshot, Failure>, DbError> {
    let before = match &mode {
        ReadMode::Initial(input) => input.before_message_id,
        ReadMode::Delivery(previous) => previous.cursor.as_ref().map(|cursor| cursor.id),
    };
    // 指定了游标 ID 时，必须证明该游标消息对当前用户可读并提取其精确时间戳。
    let cursor = if let Some(id) = before {
        let mut cursor_binds = binds.clone();
        cursor_binds.insert("cursor_id".into(), DbValue::I64(id));
        let rows = query(db, &format!("{CHANNEL_SCOPE}{CURSOR}"), cursor_binds)?;
        let [row] = rows.as_slice() else {
            return if rows.is_empty() {
                Ok(Err(Failure::Hidden))
            } else {
                Err(DbError::SchemaNotReady)
            };
        };
        Some(Cursor {
            id,
            created: required_text(row, "CREATED")?,
        })
    } else {
        None
    };

    let suffix = match &mode {
        ReadMode::Initial(input) => {
            let (id, created) = cursor
                .as_ref()
                .map_or((DbValue::Null, DbValue::Null), |cursor| {
                    (
                        DbValue::I64(cursor.id),
                        DbValue::String(cursor.created.clone()),
                    )
                });
            binds.insert("cursor_id".into(), id);
            binds.insert("created".into(), created);
            binds.insert("page_limit".into(), DbValue::I64(input.limit));
            PAGE
        }
        ReadMode::Delivery(previous) => {
            // 空快照无需回查消息表，仅验证游标定位与成员入群基线未变动即可放行。
            if previous.messages.is_empty() {
                if previous.cursor != cursor || previous.cohort != cohort {
                    return Ok(Err(Failure::Changed));
                }
                return Ok(Ok(Snapshot {
                    group_id,
                    cohort,
                    cursor,
                    messages: Vec::new(),
                }));
            }
            // 构造首尾带逗号的 ID 串，配合 `INSTR` 避免子串误匹配（如 `12` 误匹配 `123`）。
            let mut wanted = String::from(",");
            for message in &previous.messages {
                wanted.push_str(&message.id.to_string());
                wanted.push(',');
            }
            binds.insert("wanted".into(), DbValue::String(wanted));
            DELIVERY
        }
    };
    let rows = query(db, &format!("{CHANNEL_SCOPE}{PROJECTION}{suffix}"), binds)?;
    let mut remaining = SNAPSHOT_LIMIT;
    // SQL 按时间倒序分页取最近 N 条，此处反转为时间正序供模型按对话发生顺序阅读。
    let mut messages = rows
        .iter()
        .rev()
        .map(|row| source(row, &mut remaining))
        .collect::<Result<Vec<_>, _>>()?;
    if let ReadMode::Delivery(previous) = mode {
        // 回查条数少于原始快照意味着有消息在推理期间被删除或变为不可见。
        if messages.len() != previous.messages.len() {
            return Ok(Err(Failure::Hidden));
        }
        // 严格比对消息顺序、前缀、全文 SHA-256、版本、主题根、游标与入群基线。
        if messages != previous.messages || previous.cursor != cursor || previous.cohort != cohort {
            return Ok(Err(Failure::Changed));
        }
    } else {
        // 初始取证剔除纯空白消息，后续交付复核仅围绕实际参与推理的消息集合进行。
        messages.retain(|message| !crate::auth::login::js_trim(&message.prefix).is_empty());
    }
    Ok(Ok(Snapshot {
        group_id,
        cohort,
        cursor,
        messages,
    }))
}

/// 从查询行提取正整数 ID 并校验其在 `1..=MAX_ID` 安全范围内。
fn id(row: &DbRow, column: &str) -> Result<i64, DbError> {
    row.get(column)
        .and_then(DbValue::as_i64)
        .filter(|id| (1..=MAX_ID).contains(id))
        .ok_or(DbError::SchemaNotReady)
}

/// 从查询行提取必填非空字符串列。
fn required_text(row: &DbRow, column: &str) -> Result<String, DbError> {
    row.get(column)
        .and_then(DbValue::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or(DbError::SchemaNotReady)
}

/// 将单行消息转换为 `Source`：强制单条与累计字节预算，按 UTF-8 边界截断前缀并计算全文 SHA-256。
fn source(row: &DbRow, remaining: &mut usize) -> Result<Source, DbError> {
    let content = match row.get("CONTENT") {
        Some(DbValue::String(content)) => content.as_str(),
        Some(DbValue::Null) => "",
        _ => return Err(DbError::SchemaNotReady),
    };
    // 超过单条上限或剩余总快照预算时按数据契约异常处理，避免大消息拖垮内存或上下文。
    if content.len() > SOURCE_LIMIT || content.len() > *remaining {
        return Err(DbError::SchemaNotReady);
    }
    *remaining -= content.len();
    // 截断至 `PREFIX_LIMIT` 字节以内并向前回退到合法 UTF-8 字符边界。
    let mut end = content.len().min(PREFIX_LIMIT);
    while !content.is_char_boundary(end) {
        end -= 1;
    }
    Ok(Source {
        id: id(row, "MESSAGE_ID")?,
        prefix: content[..end].to_owned(),
        sha: Sha256::digest(content.as_bytes()).into(),
        created: required_text(row, "CREATED")?,
        version: required_text(row, "SOURCE_VERSION")?,
        root_id: match row.get("THREAD_ROOT_ID") {
            Some(DbValue::Null) => None,
            _ => Some(id(row, "THREAD_ROOT_ID")?),
        },
    })
}
