// 帖子摘要源数据只读快照与交付前防漂移校验模块。
// 在单个 Oracle `READ ONLY` 事务中同步执行会话有效性校验、模型部署绑定核验、
// 帖子与前 20 条评论的实时可见性 SQL 过滤，以及有界 CLOB 流式读取与 SHA-256 指纹比对。

use std::io::Read;

use oracle::sql_type::{Clob, Lob};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{
    candidate_session::{self, Session},
    translation_binding::{Binding, BindingFile},
};
use crate::db::{oracle::DbError, pool::OraclePool};

/// 合法业务 ID 上界（15 位十进制正整数）。
const MAX_ID: i64 = 999_999_999_999_999;
/// 单条帖子或评论 CLOB 正文最大读取字节数（64KB）。
const MAX_SOURCE: usize = 65536;
/// 单次摘要快照累计允许读取的最大正文总字节数（512KB）。
const MAX_SNAPSHOT: usize = 524288;
/// 帖子正文输入给模型的最大 UTF-8 截断字节前缀（16KB）。
const POST_PREFIX: usize = 16384;
/// 单条评论输入给模型的最大 UTF-8 截断字节前缀（2KB）。
const COMMENT_PREFIX: usize = 2048;

// Project the ordinary detail ACL as SQL so a missing table, invalid view, or
// other Oracle error cannot become the legacy function's catch-all denial.
// 直接在 SQL 中展开帖子详情可见性规则（作者活跃、未删除、双向拉黑及 public/followers/mentioned 权限），
// 避免调用旧版存储函数时把缺表或无效视图等数据库错误误吞为普通无权拒绝。
const POST: &str = "
    SELECT p.visibility, p.content, TO_CHAR(p.updated_at,'YYYYMMDDHH24MISSFF9')
      FROM n_posts p
      JOIN n_users u ON u.user_id=p.author_id AND u.is_active=1 AND u.status='active'
      JOIN n_post_stats ps ON ps.post_id=p.post_id
     WHERE p.post_id=:post_id AND p.post_type='post' AND p.is_deleted=0
       AND (p.author_id=:viewer OR (
             NOT EXISTS (SELECT 1 FROM n_user_blocks b
                 WHERE (b.user_id=:viewer AND b.target_user_id=p.author_id)
                    OR (b.user_id=p.author_id AND b.target_user_id=:viewer))
             AND (p.visibility='public'
                  OR (p.visibility='followers' AND EXISTS (SELECT 1 FROM n_user_follows f
                       WHERE f.follower_id=:viewer AND f.following_id=p.author_id AND f.status='active'))
                  OR (p.visibility='mentioned' AND EXISTS (SELECT 1 FROM n_post_mentions m
                       WHERE m.post_id=p.post_id AND m.mentioned_user_id=:viewer)))))";

/// 评论列表实时查询 SQL：过滤作者活跃与双向拉黑；支持 `:wanted='*'` 拉取最新 20 条，或按 `,id,` 精确回查既有评论集合。
const COMMENTS: &str = "
    SELECT c.comment_id, c.content, TO_CHAR(c.updated_at,'YYYYMMDDHH24MISSFF9')
      FROM v_post_comment_list_item c
      JOIN n_users u ON u.user_id=c.user_id AND u.is_active=1 AND u.status='active'
     WHERE c.post_id=:post_id
       AND (:wanted='*' OR INSTR(:wanted, ',' || TO_CHAR(c.comment_id,'TM9') || ',')>0)
       AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
            WHERE (b.user_id=:viewer AND b.target_user_id=c.user_id)
               OR (b.user_id=c.user_id AND b.target_user_id=:viewer))
     ORDER BY c.created_at DESC,c.comment_id DESC
     FETCH FIRST 20 ROWS ONLY";

/// 源快照读取或交付核验失败原因分类。
#[derive(Clone, Copy, Debug)]
pub(super) enum Failure {
    /// 用户会话已注销或失效。
    Session,
    /// 目标帖子或先前参与摘要的评论已不可见/被删除/拉黑。
    Hidden,
    /// 推理窗口期内帖子正文、可见性级别或评论内容发生变更。
    Changed,
    /// 部署绑定已过期、受限内容未获外发许可、CLOB 超限或数据库故障。
    Unavailable,
}

/// 摘要响应中暴露的最小来源引用标识（`"post"` 或 `"comment"` 及对应主键）。
#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub(super) struct SourceRef {
    pub kind: &'static str,
    pub id: i64,
}

/// 单条帖子或评论的完整防漂移指纹：含更新时间、全文 SHA-256 哈希及安全截断的文本前缀。
#[derive(PartialEq, Eq)]
struct Source {
    reference: SourceRef,
    updated: String,
    sha256: [u8; 32],
    prefix: String,
}

/// 某次读取生成的帖子摘要一致性快照（记录是否公开可见、主帖及有效评论列表）。
pub(super) struct Snapshot {
    public: bool,
    root: Source,
    comments: Vec<Source>,
}

impl Snapshot {
    /// 依次遍历主帖与所有评论中的非空截断文本，返回 `(SourceRef, &str)` 供构造模型提示词。
    pub fn inputs(&self) -> impl Iterator<Item = (SourceRef, &str)> {
        std::iter::once(&self.root)
            .chain(&self.comments)
            .filter(|item| !item.prefix.trim().is_empty())
            .map(|item| (item.reference, item.prefix.as_str()))
    }
}

/// 快照读取模式：初始采集（是否包含评论）或交付前严格回查（与初始快照比对）。
pub(super) enum ReadMode {
    Initial { comments: bool },
    Delivery(Snapshot),
}

/// 在只读事务内依次验证会话活跃与部署绑定未变更，再执行帖子与评论快照读取/交付核验。
pub(super) async fn snapshot(
    pool: &OraclePool,
    session: Session,
    post_id: i64,
    file: &BindingFile,
    binding: &Binding,
    mode: ReadMode,
) -> Result<Snapshot, Failure> {
    let file = file.clone();
    let binding = binding.clone();
    pool.run_blocking(move |connection| {
        // 使用 `SET TRANSACTION READ ONLY` 保证主帖与评论在同一事务读一致性视图下被采集。
        connection.execute("SET TRANSACTION READ ONLY", &[])?;
        if !candidate_session::active(connection, &session)? {
            return Ok(Err(Failure::Session));
        }
        let viewer = i64::try_from(session.user_id).map_err(|_| DbError::SchemaNotReady)?;
        if !file.remains_current_blocking(&binding) {
            return Ok(Err(Failure::Unavailable));
        }
        read_sources(connection, viewer, post_id, binding.allow_restricted, mode)
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

/// 读取主帖及按 `ReadMode` 筛选的评论快照，并在 `Delivery` 模式下逐项核验无隐藏丢失且内容与可见性未漂移。
fn read_sources(
    connection: &oracle::Connection,
    viewer: i64,
    post_id: i64,
    allow_restricted: bool,
    mode: ReadMode,
) -> Result<Result<Snapshot, Failure>, DbError> {
    let mut stmt = connection.statement(POST).lob_locator().build()?;
    let mut rows = stmt.query_named(&[("post_id", &post_id), ("viewer", &viewer)])?;
    let Some(root) = rows.next().transpose()? else {
        return Ok(Err(Failure::Hidden));
    };
    let visibility = root.get::<_, String>(0)?;
    // 受限可见帖子（私密/仅粉丝/仅提及）只有在当前绑定显式启用 `allow_restricted` 时才允许参与摘要。
    let public = match visibility.as_str() {
        "public" => true,
        "private" | "followers" | "mentioned" if allow_restricted => false,
        _ => return Ok(Err(Failure::Unavailable)),
    };
    let mut used = 0;
    let root = source(&root, "post", post_id, POST_PREFIX, &mut used)?;
    let mut current = Snapshot {
        public,
        root,
        comments: Vec::new(),
    };
    // 交付模式仅回查初始快照中实际纳入的评论 ID 集合（逗号包裹防子串误匹配），避免新增评论误触发冲突。
    let wanted = match &mode {
        ReadMode::Initial { comments: true } => Some("*".to_owned()),
        ReadMode::Initial { comments: false } => None,
        ReadMode::Delivery(expected) if expected.comments.is_empty() => None,
        ReadMode::Delivery(expected) => {
            let mut ids = String::from(",");
            for item in &expected.comments {
                ids.push_str(&item.reference.id.to_string());
                ids.push(',');
            }
            Some(ids)
        }
    };
    if let Some(wanted) = wanted {
        let mut comments = connection.statement(COMMENTS).lob_locator().build()?;
        let rows = comments.query_named(&[
            ("post_id", &post_id),
            ("viewer", &viewer),
            ("wanted", &wanted),
        ])?;
        for row in rows {
            let row = row?;
            let id = row.get::<_, i64>(0)?;
            if !(1..=MAX_ID).contains(&id) {
                return Err(DbError::SchemaNotReady);
            }
            current
                .comments
                .push(source(&row, "comment", id, COMMENT_PREFIX, &mut used)?);
        }
    }

    if let ReadMode::Delivery(expected) = mode {
        // 先检查初始快照中的每条评论是否仍可见（缺失优先报告 Hidden），再全量比对主帖、公开态与评论指纹。
        for old in &expected.comments {
            if !current
                .comments
                .iter()
                .any(|new| new.reference == old.reference)
            {
                return Ok(Err(Failure::Hidden));
            }
        }
        if current.root != expected.root
            || current.public != expected.public
            || current.comments != expected.comments
        {
            return Ok(Err(Failure::Changed));
        }
    } else {
        // 初始模式剔除纯空白评论，保证交付回查集合与真正送入推理的评论集合完全一致。
        current
            .comments
            .retain(|item| !item.prefix.trim().is_empty());
    }
    Ok(Ok(current))
}

/// 有界流式读取单行 Oracle `Clob` 字段：受单条与整快照字节上限约束，校验 UTF-16 码元长度一致性，
/// 同时计算全文 SHA-256 摘要并沿 UTF-8 字符边界截取前 `prefix_limit` 字节。
fn source(
    row: &oracle::Row,
    kind: &'static str,
    id: i64,
    prefix_limit: usize,
    used: &mut usize,
) -> Result<Source, DbError> {
    let mut sha = Sha256::new();
    let mut raw = Vec::new();
    if let Some(mut clob) = row.get::<_, Option<Clob>>(1)? {
        let limit = MAX_SOURCE.min(MAX_SNAPSHOT - *used);
        let size = clob.size()?;
        if size > limit as u64 {
            return Err(DbError::SchemaNotReady);
        }

        let mut units = 0_u64;
        let mut buffer = [0_u8; 4096];
        loop {
            let read = clob
                .read(&mut buffer)
                .map_err(|_| DbError::SchemaNotReady)?;
            if read == 0 {
                break;
            }
            if raw.len() + read > limit {
                return Err(DbError::SchemaNotReady);
            }
            let chunk =
                std::str::from_utf8(&buffer[..read]).map_err(|_| DbError::SchemaNotReady)?;
            units += chunk.encode_utf16().count() as u64;
            sha.update(&buffer[..read]);
            raw.extend_from_slice(&buffer[..read]);
        }
        // 核对实际读出的 UTF-16 码元总数与 Oracle `CLOB.size()` 一致，防范截断读取。
        if units != size {
            return Err(DbError::SchemaNotReady);
        }
    }
    *used += raw.len();
    let text = String::from_utf8(raw).map_err(|_| DbError::SchemaNotReady)?;
    // 向前回退至合法 UTF-8 字符边界，避免多字节字符被截断引发切片 panic。
    let mut end = text.len().min(prefix_limit);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    Ok(Source {
        reference: SourceRef { kind, id },
        updated: row.get(2)?,
        sha256: sha.finalize().into(),
        prefix: text[..end].to_owned(),
    })
}
