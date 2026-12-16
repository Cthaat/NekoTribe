// 群组知识文档的 Oracle 只读存储、群主权限核验与 CLOB 安全流式读取模块。
// 向上游 `group_docs`、`group_docs_write` 及 `knowledge_document` 共享 ID/文本校验常量与基础读能力。
// 关键不变量：管理类读写仅允许当前活跃群主操作，对无权看见私密群的调用者返回 `Hidden`（404）防枚举；
// CLOB 读取同时约束 UTF-8 字节上限与 Oracle 报告的 UTF-16 码元长度，防止超大载荷或截断损坏。

use std::io::Read;

use ::oracle::sql_type::{Clob, Lob};
use serde::Serialize;

use super::candidate_session::{self, Session};
use crate::{
    auth::{login::js_trim, readiness_b23::check_knowledge_docs},
    db::{
        oracle::{self, BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        value::DbValue,
    },
    direct_history::query,
};

/// 业务允许的最大正整数 ID（兼作乐观锁版本号上限）。
pub(super) const MAX_ID: i64 = 999_999_999_999_999;
/// 知识文档标题最大 UTF-8 字节长度。
pub(super) const MAX_TITLE: usize = 256;
/// 知识文档正文最大 UTF-8 字节长度（64 KiB）。
pub(super) const MAX_CONTENT: usize = 65536;

/// 查询有效群组的群主、隐私级别与当前用户的成员角色/状态，用于区分 403 与 404。
const OWNER: &str = "
 SELECT g.owner_id,g.privacy,m.role AS member_role,m.status AS member_status
 FROM n_groups g
 LEFT JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:user_id
 WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0";

/// 投影文档元数据列并将创建/更新时间统一格式化为微秒精度 UTC ISO-8601 字符串。
const METADATA: &str = r#"
 SELECT doc_id,group_id,title,revision,
    TO_CHAR(created_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS created_at,
    TO_CHAR(updated_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS updated_at
 FROM n_group_knowledge_docs WHERE group_id=:group_id"#;

/// 按 `doc_id DESC` 进行向后游标分页的附加 SQL 片段。
const LIST: &str = "
 AND (:before_id IS NULL OR doc_id < :before_id)
 ORDER BY doc_id DESC FETCH FIRST :row_limit ROWS ONLY";

/// 知识文档存储层统一失败类型。
#[derive(Debug)]
pub(super) enum Failure {
    /// 会话已失效或撤销。
    Session,
    /// 群组或文档不存在，或私密群对非成员隐藏。
    Hidden,
    /// 群组可见但调用者并非当前活跃群主。
    Forbidden,
    /// 乐观锁 `revision` 不匹配或已达版本上限。
    Conflict,
    /// 数据库错误、CLOB 读取异常或底层契约校验失败。
    Unavailable,
}

impl From<DbError> for Failure {
    fn from(_: DbError) -> Self {
        Self::Unavailable
    }
}

pub(super) type Result<T> = std::result::Result<T, Failure>;

/// 群组知识文档元数据视图（不含 CLOB 正文）。
#[derive(Serialize)]
pub(super) struct Metadata {
    doc_id: i64,
    group_id: i64,
    title: String,
    revision: i64,
    created_at: String,
    updated_at: String,
}

/// 单篇文档完整详情（元数据展平并附加正文内容）。
#[derive(Serialize)]
pub(super) struct Detail {
    #[serde(flatten)]
    metadata: Metadata,
    content: String,
}

/// 列表游标分页元信息。
#[derive(Serialize)]
pub(super) struct ListMeta {
    has_next: bool,
    next_before_id: Option<i64>,
}

/// 知识文档列表标准 V2 响应包装（附带 `meta` 分页节点）。
#[derive(Serialize)]
pub(super) struct ListBody {
    code: i32,
    message: &'static str,
    data: Vec<Metadata>,
    meta: ListMeta,
}

/// 列表查询的游标与页大小参数。
pub(super) struct Page {
    pub before: Option<i64>,
    pub limit: i64,
}

/// 将会话中的 `u64` 用户 ID 安全转换为 Oracle 绑定使用的 `i64`。
pub(super) fn actor(session: &Session) -> Result<i64> {
    i64::try_from(session.user_id).map_err(|_| Failure::Unavailable)
}

/// 构造仅含 `group_id` 的 SQL 绑定映射。
pub(super) fn group_binds(group: i64) -> BindMap {
    BindMap::from([("group_id".into(), DbValue::I64(group))])
}

/// 构造包含 `group_id` 与 `user_id` 的 SQL 绑定映射。
pub(super) fn member_binds(group: i64, user: i64) -> BindMap {
    let mut binds = group_binds(group);
    binds.insert("user_id".into(), DbValue::I64(user));
    binds
}

/// 构造包含 `group_id` 与 `doc_id` 的 SQL 绑定映射。
pub(super) fn doc_binds(group: i64, id: i64) -> BindMap {
    let mut binds = group_binds(group);
    binds.insert("doc_id".into(), DbValue::I64(id));
    binds
}

/// 在当前数据库连接上确认会话处于活跃未吊销状态。
pub(super) fn require_session(db: &::oracle::Connection, session: &Session) -> Result<()> {
    if candidate_session::active(db, session)? {
        Ok(())
    } else {
        Err(Failure::Session)
    }
}

/// 校验用户是否为目标群组的当前活跃群主；非群主按群隐私与成员状态返回 403 或 404 防泄露。
pub(super) fn require_owner(db: &::oracle::Connection, group: i64, user: i64) -> Result<()> {
    let rows = query(db, OWNER, member_binds(group, user))?;
    let [row] = rows.as_slice() else {
        return if rows.is_empty() {
            Err(Failure::Hidden)
        } else {
            Err(Failure::Unavailable)
        };
    };
    let owner = row
        .get("OWNER_ID")
        .and_then(DbValue::as_i64)
        .ok_or(Failure::Unavailable)?;
    let privacy = row
        .get("PRIVACY")
        .and_then(DbValue::as_str)
        .ok_or(Failure::Unavailable)?;
    let role = row.get("MEMBER_ROLE").and_then(DbValue::as_str);
    let status = row.get("MEMBER_STATUS").and_then(DbValue::as_str);
    // 必须同时满足群组 `owner_id` 匹配、成员表角色为 `owner` 且状态为 `active`。
    if owner == user && role == Some("owner") && status == Some("active") {
        return Ok(());
    }
    // 公开群或已有可见成员记录（含禁言）的群返回 403，私密群对外部用户返回 404 以隐藏群存在性。
    if privacy == "public" || matches!(status, Some("active" | "muted")) {
        Err(Failure::Forbidden)
    } else {
        Err(Failure::Hidden)
    }
}

/// 校验文本字节长度不超过上限且按 JS 规则去除空白后非空。
pub(super) fn valid_text(text: &str, max: usize) -> bool {
    text.len() <= max && !js_trim(text).is_empty()
}

/// 校验 ID 或版本号是否位于 `1..=MAX_ID` 合法区间。
pub(super) fn id_value(id: i64) -> bool {
    (1..=MAX_ID).contains(&id)
}

/// 将数据库行防御性地解码为 `Metadata`，并核验 `group_id` 与标题约束。
fn metadata(row: &DbRow, group: i64) -> Result<Metadata> {
    let id = |name| {
        row.get(name)
            .and_then(DbValue::as_i64)
            .filter(|id| id_value(*id))
            .ok_or(Failure::Unavailable)
    };
    let text = |name| {
        row.get(name)
            .and_then(DbValue::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
            .ok_or(Failure::Unavailable)
    };
    let group_id = id("GROUP_ID")?;
    let title = text("TITLE")?;
    if group_id != group || !valid_text(&title, MAX_TITLE) {
        return Err(Failure::Unavailable);
    }
    Ok(Metadata {
        doc_id: id("DOC_ID")?,
        group_id,
        title,
        revision: id("REVISION")?,
        created_at: text("CREATED_AT")?,
        updated_at: text("UPDATED_AT")?,
    })
}

/// 读取单篇文档的元数据与 CLOB 正文；未命中时返回 `Failure::Hidden`。
pub(super) fn read_detail(db: &::oracle::Connection, group: i64, id: i64) -> Result<Detail> {
    let binds = doc_binds(group, id);
    let rows = query(db, &format!("{METADATA} AND doc_id=:doc_id"), binds.clone())?;
    let [row] = rows.as_slice() else {
        return if rows.is_empty() {
            Err(Failure::Hidden)
        } else {
            Err(Failure::Unavailable)
        };
    };
    let metadata = metadata(row, group)?;
    let values = oracle::bind_values(binds);
    let refs = oracle::bind_refs(&values);
    // 使用 `lob_locator()` 以流式 CLOB 句柄拉取正文，避免超出默认 VARCHAR2 缓冲限制。
    let mut stmt = db.statement(
        "SELECT content FROM n_group_knowledge_docs WHERE group_id=:group_id AND doc_id=:doc_id",
    ).lob_locator().build().map_err(DbError::from)?;
    let clob = stmt
        .query_row_named(&refs)
        .map_err(DbError::from)?
        .get::<_, Clob>(0)
        .map_err(DbError::from)?;
    Ok(Detail {
        metadata,
        content: read_clob(clob)?,
    })
}

/// 有界流式读取 Oracle CLOB：先后校验 LOB 码元上限、UTF-8 字节上限、UTF-16 完整性与非空白约束。
pub(super) fn read_clob(mut clob: Clob) -> Result<String> {
    // Oracle CLOB `size()` 返回 UCS-2/UTF-16 码元数，先做快速上界拦截避免无谓读取。
    let expected = clob.size().map_err(DbError::from)?;
    if expected > MAX_CONTENT as u64 {
        return Err(Failure::Unavailable);
    }
    let mut bytes = Vec::new();
    let mut buf = [0_u8; 4096];
    loop {
        let len = clob.read(&mut buf).map_err(|_| Failure::Unavailable)?;
        if len == 0 {
            break;
        }
        // 流式累计字节超过 UTF-8 上限时立即中止。
        if bytes.len() + len > MAX_CONTENT {
            return Err(Failure::Unavailable);
        }
        bytes.extend_from_slice(&buf[..len]);
    }
    let text = String::from_utf8(bytes).map_err(|_| Failure::Unavailable)?;
    // 核对读取得到的 UTF-16 码元总数与 LOB 声明值完全一致，防止中途截断或驱动字符集异常。
    if text.encode_utf16().count() as u64 != expected || !valid_text(&text, MAX_CONTENT) {
        return Err(Failure::Unavailable);
    }
    Ok(text)
}

/// 在当前只读事务中执行游标分页查询，采用 `limit + 1` 多取一行探测是否还有下一页。
fn list_in(db: &::oracle::Connection, group: i64, page: Page) -> Result<ListBody> {
    let mut binds = group_binds(group);
    binds.extend([
        (
            "before_id".into(),
            page.before.map_or(DbValue::Null, DbValue::I64),
        ),
        ("row_limit".into(), DbValue::I64(page.limit + 1)),
    ]);
    let rows = query(db, &format!("{METADATA}{LIST}"), binds)?;
    let has_next = rows.len() as i64 > page.limit;
    let data = rows
        .iter()
        .take(page.limit as usize)
        .map(|row| metadata(row, group))
        .collect::<Result<Vec<_>>>()?;
    let next_before_id = has_next.then(|| data.last().expect("nonempty limited page").doc_id);
    Ok(ListBody {
        code: 200,
        message: "success",
        data,
        meta: ListMeta {
            has_next,
            next_before_id,
        },
    })
}

/// 统一只读事务包装：开启 `SET TRANSACTION READ ONLY`，依次执行会话核验、群主权限核验与表结构就绪检查后再运行回调。
pub(super) async fn read<T: Send + 'static>(
    pool: &OraclePool,
    session: Session,
    group: i64,
    operation: impl FnOnce(&::oracle::Connection) -> Result<T> + Send + 'static,
) -> Result<T> {
    pool.run_blocking(move |db| {
        db.execute("SET TRANSACTION READ ONLY", &[])?;
        Ok((|| {
            require_session(db, &session)?;
            require_owner(db, group, actor(&session)?)?;
            check_knowledge_docs(db)?;
            operation(db)
        })())
    })
    .await?
}

/// 异步读取指定群组的知识文档分页列表。
pub(super) async fn list(
    pool: &OraclePool,
    session: Session,
    group: i64,
    page: Page,
) -> Result<ListBody> {
    read(pool, session, group, move |db| list_in(db, group, page)).await
}
