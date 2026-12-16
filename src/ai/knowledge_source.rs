//! Revalidate search candidates against the current business source and conversation scope.
// 知识来源检索、权限校验与实时水合模块。
// 负责在公开、个人、群组三种会话作用域下发现帖子、评论、社区条款及群组文档，计算内容版本指纹，
// 并在推理前/后回源 Oracle 与权威条款目录重校验可见性、成员资格与内容版本一致性。
use super::{knowledge_document::{self, Identity}, public_terms_authority, public_terms_source};
use crate::db::{
    oracle::{BindMap, bind_refs, bind_values},
    row::oracle_row_to_db_row,
    value::DbValue,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};

/// 数据库业务主键上界（15 位正整数）。
const MAX_ID: i64 = 999_999_999_999_999;
/// 用户与群组 ID 安全整数上界（IEEE 754 `Number.MAX_SAFE_INTEGER`）。
const MAX_USER: i64 = 9_007_199_254_740_991;
/// 公开帖子实时水合 SQL：强制校验作者活跃、公开可见、未删除、长度区间及 `fn_can_view_post` 访问控制。
const POST_SQL: &str = "SELECT p.post_id AS source_id,p.post_id AS post_id,p.content AS content FROM n_posts p JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1 WHERE p.post_id=:source_id AND p.post_id BETWEEN 1 AND :max_id AND p.visibility='public' AND p.is_deleted=0 AND DBMS_LOB.GETLENGTH(p.content) BETWEEN 1 AND 65536 AND fn_can_view_post(:viewer_id,p.post_id)=1";
/// 公开评论实时水合 SQL：额外校验所属帖子公开可见、评论作者活跃以及查看者与评论作者间无双向拉黑。
const COMMENT_SQL: &str = "SELECT c.comment_id AS source_id,p.post_id AS post_id,c.content AS content FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1 JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1 WHERE c.comment_id=:source_id AND p.post_id BETWEEN 1 AND :max_id AND c.is_deleted=0 AND DBMS_LOB.GETLENGTH(c.content) BETWEEN 1 AND 65536 AND p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1 AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id) OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id))";
/// 公开帖子精确子串检索 SQL：按 `post_id DESC` 截断返回最新匹配记录。
const DISCOVER_POST_SQL: &str = "SELECT p.post_id AS source_id,p.post_id AS post_id,p.content AS content FROM n_posts p JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1 WHERE p.post_id BETWEEN 1 AND :max_id AND p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1 AND DBMS_LOB.GETLENGTH(p.content) BETWEEN 1 AND 65536 AND DBMS_LOB.INSTR(p.content,:term)>0 ORDER BY p.post_id DESC FETCH FIRST :row_limit ROWS ONLY";
/// 公开评论精确子串检索 SQL：按 `comment_id DESC` 截断返回最新匹配记录。
const DISCOVER_COMMENT_SQL: &str = "SELECT c.comment_id AS source_id,p.post_id AS post_id,c.content AS content FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1 JOIN n_users comment_author ON comment_author.user_id=c.user_id AND comment_author.is_active=1 WHERE c.comment_id BETWEEN 1 AND :max_id AND p.post_id BETWEEN 1 AND :max_id AND c.is_deleted=0 AND p.visibility='public' AND p.is_deleted=0 AND fn_can_view_post(:viewer_id,p.post_id)=1 AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id) OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id)) AND DBMS_LOB.GETLENGTH(c.content) BETWEEN 1 AND 65536 AND DBMS_LOB.INSTR(c.content,:term)>0 ORDER BY c.comment_id DESC FETCH FIRST :row_limit ROWS ONLY";

/// 知识来源读写与校验错误类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// 输入参数、搜索词、引用格式或作用域组合不合法。
    Invalid,
    /// 当前用户无权访问目标群组或作用域。
    Forbidden,
    /// 写事务获取群组/成员行锁时遇到并发冲突（Oracle ORA-00054）。
    Contended,
    /// 数据库查询失败、返回结构违背不变量或契约缺失。
    Store,
}

/// 接口层使用的会话作用域名称枚举（不含具体 `group_id`）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ScopeName {
    #[default]
    Public,
    Personal,
    Group,
}

impl ScopeName {
    /// 将小写作用域字符串解析为枚举值。
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "public" => Some(Self::Public),
            "personal" => Some(Self::Personal),
            "group" => Some(Self::Group),
            _ => None,
        }
    }

    /// 返回对应的规范化小写名称。
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Personal => "personal",
            Self::Group => "group",
        }
    }

    /// 将作用域名称与可选 `group_id` 组合成运行时 `Scope`：仅 `Group` 必须且只能携带有效 `group_id`。
    pub(crate) fn resolve(self, group_id: Option<i64>) -> Option<Scope> {
        match (self, group_id) {
            (Self::Public, None) => Some(Scope::Public),
            (Self::Personal, None) => Some(Scope::Personal),
            (Self::Group, Some(id)) if (1..=MAX_USER).contains(&id) => Some(Scope::Group(id)),
            _ => None,
        }
    }
}

/// 运行时知识检索与水合作用域，决定允许访问的知识源类型与群组隔离边界。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Public,
    Personal,
    Group(i64),
}

impl Scope {
    /// 返回该作用域在普通检索中默认覆盖的知识源类型集合。
    fn kinds(self) -> &'static [&'static str] {
        match self {
            Self::Public => &["post", "comment", "terms", "group_post", "group_comment"],
            Self::Personal => &["post"],
            Self::Group(_) => &["group_post", "group_comment"],
        }
    }

    /// 判断给定来源类型是否允许出现在当前作用域内（群组作用域额外允许群组文档类型）。
    pub(crate) fn allows_kind(self, kind: &str) -> bool {
        self.kinds().contains(&kind)
            || matches!(self, Self::Group(_)) && kind == knowledge_document::KIND
    }

    /// 校验完整 `Source` 的类型与 `group_id` 归属是否满足当前作用域隔离约束。
    pub(crate) fn allows_source(self, source: &Source) -> bool {
        self.allows_kind(&source.kind)
            && match self {
                Self::Public => true,
                Self::Personal => source.group_id == 0,
                Self::Group(group_id) => source.group_id == group_id,
            }
    }
}
/// 知识源候选引用，用于持久化引用列表、检索命中与推理前后版本一致性比对。
/// 反序列化时通过 `CandidateWire` 区分普通引用与群组文档引用，并强制执行 `validate` 格式校验。
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(try_from = "CandidateWire")]
pub struct Candidate {
    pub kind: String,
    pub id: i64,
    pub version: String,
    pub document: Option<Identity>,
}

/// 候选引用的无标签线格式变体，按字段集合自动匹配群组文档引用或传统三元组引用。
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum CandidateWire {
    Document(DocumentReference),
    Legacy(LegacyReference),
}

/// 群组文档引用的线格式结构（含 `group_id`、`doc_id` 与 `revision`）。
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DocumentReference {
    kind: String,
    group_id: i64,
    doc_id: i64,
    revision: i64,
    version: String,
}

/// 帖子、评论、条款等传统知识源引用的线格式结构。
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyReference {
    kind: String,
    id: i64,
    version: String,
}

impl TryFrom<CandidateWire> for Candidate {
    type Error = &'static str;

    fn try_from(wire: CandidateWire) -> Result<Self, Self::Error> {
        let reference = match wire {
            CandidateWire::Document(value) => Self {
                kind: value.kind,
                id: value.doc_id,
                version: value.version,
                document: Some(Identity { group_id: value.group_id, revision: value.revision }),
            },
            CandidateWire::Legacy(value) => Self {
                kind: value.kind, id: value.id, version: value.version, document: None,
            },
        };
        validate(1, std::slice::from_ref(&reference)).map_err(|_| "invalid knowledge reference")?;
        Ok(reference)
    }
}

impl serde::Serialize for Candidate {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let Some(document) = self.document else {
            let mut wire = serializer.serialize_struct("KnowledgeReference", 3)?;
            wire.serialize_field("kind", &self.kind)?;
            wire.serialize_field("id", &self.id)?;
            wire.serialize_field("version", &self.version)?;
            return wire.end();
        };
        let mut wire = serializer.serialize_struct("DocumentReference", 5)?;
        wire.serialize_field("kind", &self.kind)?;
        wire.serialize_field("group_id", &document.group_id)?;
        wire.serialize_field("doc_id", &self.id)?;
        wire.serialize_field("revision", &document.revision)?;
        wire.serialize_field("version", &self.version)?;
        wire.end()
    }
}
/// 水合或检索得到的完整知识资料实体，序列化时自动省略零值的 `post_id`/`group_id` 与空 `revision`。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Source {
    pub kind: String,
    pub id: i64,
    #[serde(skip_serializing_if = "is_zero")]
    pub post_id: i64,
    #[serde(skip_serializing_if = "is_zero")]
    pub group_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    pub content: String,
    pub version: String,
}
impl Source {
    /// 提取当前资料对应的轻量候选引用，供一致性校验与持久化使用。
    pub(super) fn reference(&self) -> Candidate {
        Candidate {
            kind: self.kind.clone(),
            id: self.id,
            version: self.version.clone(),
            document: self.revision.map(|revision| Identity {group_id: self.group_id, revision}),
        }
    }
}
fn is_zero(value: &i64) -> bool {
    *value == 0
}
/// 按单条候选引用回源读取最新业务数据的同步读取接口。
pub trait Reader {
    fn get(&self, viewer: i64, candidate: &Candidate) -> Result<Option<Source>, Error>;
}
/// 按知识源类型和检索词执行精确词法发现的同步读取接口。
pub trait DiscoveryReader {
    fn search(
        &self,
        viewer: i64,
        kind: &str,
        term: &str,
        limit: usize,
    ) -> Result<Vec<Source>, Error>;
}

/// Internal exact text search. Callers must revalidate sources before and after generation.
/// 在公开作用域下执行精确文本发现；调用方仍须在推理前后重校验资料版本与可见性。
pub fn discover(
    reader: &impl DiscoveryReader,
    viewer: i64,
    query: &str,
    limit: usize,
) -> Result<Vec<Source>, Error> {
    discover_in_scope(reader, viewer, Scope::Public, query, limit, Scope::Public.kinds())
}

/// 清洗并校验检索短语：执行 JS 风格空白裁剪，拒绝空串、超 256 字节或含控制字符的输入。
pub(super) fn search_term(query: &str) -> Result<&str, Error> {
    let term = crate::auth::login::js_trim(query);
    if term.is_empty() || term.len() > 256 || term.chars().any(|ch| ch <= '\u{1f}' || ch == '\u{7f}') {
        return Err(Error::Invalid);
    }
    Ok(term)
}

/// 在指定作用域与允许的类型集合内执行跨类型发现：
/// 逐类检索并校验元数据/长度后生成版本指纹，最后按轮询交错合并各类型结果至 `limit` 上限，避免单一来源类型垄断配额。
fn discover_in_scope(
    reader: &impl DiscoveryReader,
    viewer: i64,
    scope: Scope,
    query: &str,
    limit: usize,
    kinds: &[&str],
) -> Result<Vec<Source>, Error> {
    let term = search_term(query)?;
    if !(1..=MAX_USER).contains(&viewer) || !(1..=20).contains(&limit) {
        return Err(Error::Invalid);
    }
    let mut lists = Vec::with_capacity(kinds.len());
    for &kind in kinds {
        let rows = reader
            .search(viewer, kind, term, limit)
            .map_err(|_| Error::Store)?;
        if rows.len() > limit {
            return Err(Error::Store);
        }
        let mut seen = HashSet::new();
        let mut valid = Vec::new();
        for mut row in rows {
            // 严格验证底层返回的每一行：类型一致、属于作用域、ID 合法、位置关系自洽且无重复 ID。
            if row.kind != kind
                || !scope.allows_source(&row)
                || !valid_id(row.id)
                || (kind == "terms"
                    && (row.id > 8
                        || validate(
                            viewer,
                            &[Candidate {
                                document: None,
                                kind: row.kind.clone(),
                                id: row.id,
                                version: row.version.clone(),
                            }],
                        )
                        .is_err()))
                || !valid_location(kind, row.id, row.post_id, row.group_id)
                || !seen.insert(row.id)
            {
                return Err(Error::Store);
            }
            if row.content.is_empty() || row.content.len() > 65536 {
                continue;
            }
            // 条款自带目录计算的版本指纹，其他数据库内容在此按正文重新计算 SHA-256 指纹。
            if kind != "terms" {
                row.version = source_version(kind, row.id, row.post_id, &row.content);
            }
            valid.push(row);
        }
        lists.push(valid);
    }
    // 轮询交错抽取各类型结果，保证多种知识源在有限配额内均衡曝光。
    let mut output = Vec::with_capacity(limit);
    for index in 0..limit {
        for list in &lists {
            if let Some(row) = list.get(index) {
                if output.len() < limit {
                    output.push(row.clone());
                }
            }
        }
    }
    Ok(output)
}

/// Search bundled rule texts, checking authority only when there are matches.
/// 检索内置社区规则条款文本；仅在命中条款时查询数据库权威发布态以减少无效数据库访问。
pub fn discover_terms_sources(
    reader: &impl public_terms_authority::Reader,
    viewer: i64,
    query: &str,
    limit: usize,
    raw: &serde_json::Value,
) -> Result<Vec<Source>, Error> {
    if !(1..=MAX_USER).contains(&viewer) {
        return Err(Error::Invalid);
    }
    let catalog = public_terms_source::parse(raw).map_err(|_| Error::Store)?;
    let matches =
        public_terms_source::discover(&catalog, query, limit).map_err(|_| Error::Invalid)?;
    // 有命中时再校验条款权威状态，防止内置目录与数据库当前启用版本不一致。
    if !matches.is_empty() {
        public_terms_authority::read(reader, viewer, raw).map_err(|_| Error::Store)?;
    }
    Ok(matches
        .into_iter()
        .map(|row| Source {
            revision: None,
            kind: "terms".into(),
            id: row.id,
            post_id: 0,
            group_id: 0,
            content: std::iter::once(row.title.as_str())
                .chain(row.blocks.iter().map(String::as_str))
                .collect::<Vec<_>>()
                .join("\n"),
            version: row.version,
        })
        .collect())
}

/// 计算单条知识资料的 SHA-256 版本指纹（带固定协议前缀与 `\0` 分隔符防碰撞）。
pub fn source_version(kind: &str, id: i64, post_id: i64, content: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(format!("neko-ai-source-v1\0{kind}\0{id}\0{post_id}\0").as_bytes());
    hash.update(content.as_bytes());
    hex::encode(hash.finalize())
}
fn valid_id(id: i64) -> bool {
    (1..=MAX_ID).contains(&id)
}
/// 从公开群组知识源契约 JSON 懒加载对应类型的查询 SQL。
fn group_source_query(kind: &str) -> Option<&'static str> {
    static QUERIES: OnceLock<HashMap<String, String>> = OnceLock::new();
    QUERIES
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../contracts/requirements/ai-group-knowledge-source.json"
            ))
            .unwrap_or_default()
        })
        .get(kind)
        .map(String::as_str)
        .filter(|query| !query.is_empty())
}

/// 从受限作用域契约 JSON 懒加载成员校验、加锁及受限源查询 SQL。
fn scoped_query(kind: &str) -> Result<&'static str, Error> {
    static QUERIES: OnceLock<HashMap<String, String>> = OnceLock::new();
    QUERIES
        .get_or_init(|| {
            serde_json::from_str::<serde_json::Value>(include_str!(
                "../../contracts/requirements/ai-knowledge-scope.json"
            ))
            .ok()
            .and_then(|spec| serde_json::from_value(spec["sql"].clone()).ok())
            .unwrap_or_default()
        })
        .get(kind)
        .map(String::as_str)
        .filter(|query| !query.is_empty())
        .ok_or(Error::Store)
}

/// 校验查看者是否为指定群组的有效活跃成员（且群组处于正常未删除状态）。
pub(crate) fn check_membership(
    connection: &oracle::Connection,
    viewer: i64,
    group_id: i64,
) -> Result<(), Error> {
    if !(1..=MAX_USER).contains(&viewer) || !(1..=MAX_USER).contains(&group_id) {
        return Err(Error::Invalid);
    }
    require_row(
        connection,
        scoped_query("membership")?,
        &[("viewer_id", &viewer), ("group_id", &group_id)],
    )
}

/// 在写事务内依次对群组行和成员状态行加 `FOR UPDATE NOWAIT` 锁，防止保存会话期间成员被移出或群组被停用。
pub(crate) fn lock_group_membership(
    connection: &oracle::Connection,
    viewer: i64,
    group_id: i64,
) -> Result<(), Error> {
    require_row(
        connection,
        scoped_query("lock_group")?,
        &[("group_id", &group_id)],
    )?;
    require_row(
        connection,
        scoped_query("lock_membership")?,
        &[("viewer_id", &viewer), ("group_id", &group_id)],
    )
}

/// 执行断言恰好返回 1 行的 SQL：0 行表示无权限（`Forbidden`），超过 1 行视为存储异常（`Store`）。
fn require_row(
    connection: &oracle::Connection,
    sql: &str,
    binds: &[(&str, &dyn oracle::sql_type::ToSql)],
) -> Result<(), Error> {
    let mut rows = connection.query_named(sql, binds).map_err(row_error)?;
    match rows.next().transpose().map_err(row_error)? {
        Some(_) if rows.next().is_none() => Ok(()),
        Some(_) => Err(Error::Store),
        None => Err(Error::Forbidden),
    }
}

/// 将 Oracle 错误码 54（`NOWAIT` 锁已被占用）映射为并发冲突 `Contended`，其余映射为 `Store`。
fn row_error(error: oracle::Error) -> Error {
    if error.db_error().is_some_and(|detail| detail.code() == 54) {
        Error::Contended
    } else {
        Error::Store
    }
}
/// 批量校验候选引用列表：限制最多 20 条、类型/ID 范围合法、版本为 64 位小写十六进制 SHA-256，且 `(kind, id)` 不重复。
pub(crate) fn validate(viewer: i64, candidates: &[Candidate]) -> Result<(), Error> {
    if !(1..=MAX_USER).contains(&viewer) || candidates.len() > 20 {
        return Err(Error::Invalid);
    }
    let mut seen = HashSet::new();
    for c in candidates {
        // 群组文档必须携带有效的 `(group_id, revision)`；其他来源不得携带文档身份字段。
        let supported = match c.document {
            Some(d) => c.kind == knowledge_document::KIND && valid_id(d.group_id) && valid_id(d.revision),
            None => matches!(c.kind.as_str(), "post" | "comment" | "terms" | "group_post" | "group_comment"),
        };
        if !supported || !valid_id(c.id)
            || (c.kind == "terms" && c.id > 8)
            || c.version.len() != 64
            || !c
                .version
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !seen.insert((c.kind.as_str(), c.id))
        {
            return Err(Error::Invalid);
        }
    }
    Ok(())
}
/// 在公开作用域下水合并校验候选知识源列表。
pub fn hydrate(
    reader: &impl Reader,
    viewer: i64,
    candidates: &[Candidate],
) -> Result<Vec<Source>, Error> {
    hydrate_in_scope(reader, viewer, Scope::Public, candidates)
}

/// 逐条水合候选引用并核验作用域归属、内容体积上限与版本指纹一致性；
/// 权限不符、已删除或版本已漂移的条目被静默过滤，底层返回结构损坏时报错 `Error::Store`。
fn hydrate_in_scope(
    reader: &impl Reader,
    viewer: i64,
    scope: Scope,
    candidates: &[Candidate],
) -> Result<Vec<Source>, Error> {
    validate(viewer, candidates)?;
    let mut output = Vec::new();
    for candidate in candidates {
        if !scope.allows_kind(&candidate.kind) {
            continue;
        }
        let Some(mut row) = reader.get(viewer, candidate).map_err(|_| Error::Store)? else {
            continue;
        };
        if row.kind != candidate.kind
            || row.id != candidate.id
            || !valid_location(&row.kind, row.id, row.post_id, row.group_id)
        {
            return Err(Error::Store);
        }
        if !scope.allows_source(&row) {
            continue;
        }
        let max_content = if row.kind == knowledge_document::KIND {
            knowledge_document::MAX_PROJECTED_CONTENT
        } else {
            65536
        };
        if row.content.is_empty() || row.content.len() > max_content {
            continue;
        }
        // 文档需额外核验 `(group_id, revision)` 与候选一致；普通帖子/评论在此现场重算内容版本指纹。
        let version = if row.kind == knowledge_document::KIND {
            if row.reference().document != candidate.document {
                continue;
            }
            row.version.clone()
        } else if row.kind == "terms" {
            row.version.clone()
        } else {
            source_version(&row.kind, row.id, row.post_id, &row.content)
        };
        if version == candidate.version {
            row.version = version;
            output.push(row)
        }
    }
    Ok(output)
}

/// 校验知识源主键与关联位置字段（`post_id`、`group_id`）之间的领域不变量。
pub(super) fn valid_location(kind: &str, id: i64, post_id: i64, group_id: i64) -> bool {
    if kind == knowledge_document::KIND {
        return valid_id(id) && post_id == 0 && valid_id(group_id);
    }
    if kind == "terms" {
        return post_id == 0 && group_id == 0;
    }
    if !valid_id(post_id) || (matches!(kind, "post" | "group_post") && id != post_id) {
        return false;
    }
    if matches!(kind, "group_post" | "group_comment") {
        return (1..=MAX_USER).contains(&group_id);
    }
    group_id == 0
}

/// The caller supplies an authenticated viewer; the authority is read for every use.
/// 按单条 `terms` 候选引用校验条款权威发布态并水合条款全文；每次读取均实时校验权威表。
pub fn read_terms_source(
    reader: &impl public_terms_authority::Reader,
    viewer: i64,
    candidate: &Candidate,
    raw: &serde_json::Value,
) -> Result<Option<Source>, Error> {
    validate(viewer, std::slice::from_ref(candidate))?;
    if candidate.kind != "terms" {
        return Err(Error::Invalid);
    }
    public_terms_authority::read(reader, viewer, raw).map_err(|_| Error::Store)?;
    let catalog = public_terms_source::parse(raw).map_err(|_| Error::Store)?;
    let refs = [public_terms_source::Reference {
        kind: "terms".into(),
        id: candidate.id,
        version: candidate.version.clone(),
    }];
    let mut rows = public_terms_source::hydrate(&catalog, &refs).map_err(|_| Error::Store)?;
    let Some(row) = rows.pop() else {
        return Ok(None);
    };
    let content = std::iter::once(row.title.as_str())
        .chain(row.blocks.iter().map(String::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(Some(Source {
        revision: None,
        kind: "terms".into(),
        id: row.id,
        post_id: 0,
        group_id: 0,
        content,
        version: row.version,
    }))
}
/// 绑定单个 Oracle 连接与目标作用域的读写适配器。
struct OracleReader<'a>(&'a oracle::Connection, Scope);
/// 构造公开作用域下的发现 SQL 与绑定参数（帖子、评论及公开群组帖子/评论）。
fn discovery_query_parts(
    viewer: i64,
    kind: &str,
    term: &str,
    limit: usize,
) -> Result<(&'static str, BindMap), Error> {
    let query = match kind {
        "post" => DISCOVER_POST_SQL,
        "comment" => DISCOVER_COMMENT_SQL,
        "group_post" => group_source_query("search_group_post").ok_or(Error::Store)?,
        "group_comment" => group_source_query("search_group_comment").ok_or(Error::Store)?,
        _ => return Err(Error::Invalid),
    };
    Ok((
        query,
        BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("term".into(), DbValue::String(term.into())),
            ("row_limit".into(), DbValue::I64(limit as i64)),
            ("max_id".into(), DbValue::I64(MAX_ID)),
        ]),
    ))
}

/// 按当前作用域（公开/个人/群组）分发发现 SQL 与命名绑定参数。
fn scoped_discovery_query_parts(
    scope: Scope,
    viewer: i64,
    kind: &str,
    term: &str,
    limit: usize,
) -> Result<(&'static str, BindMap), Error> {
    if scope == Scope::Public {
        return discovery_query_parts(viewer, kind, term, limit);
    }
    let query = match (scope, kind) {
        (Scope::Personal, "post") => scoped_query("search_personal_post")?,
        (Scope::Group(_), "group_post") => scoped_query("search_group_post")?,
        (Scope::Group(_), "group_comment") => scoped_query("search_group_comment")?,
        _ => return Err(Error::Invalid),
    };
    let mut binds = BindMap::from([
        ("viewer_id".into(), DbValue::I64(viewer)),
        ("max_id".into(), DbValue::I64(MAX_ID)),
        ("term".into(), DbValue::String(term.into())),
        ("row_limit".into(), DbValue::I64(limit as i64)),
    ]);
    if let Scope::Group(group_id) = scope {
        binds.insert("group_id".into(), DbValue::I64(group_id));
    }
    Ok((query, binds))
}
impl DiscoveryReader for OracleReader<'_> {
    fn search(
        &self,
        viewer: i64,
        kind: &str,
        term: &str,
        limit: usize,
    ) -> Result<Vec<Source>, Error> {
        if kind == "terms" {
            let raw: serde_json::Value = serde_json::from_str(include_str!(
                "../../contracts/requirements/ai-public-terms-catalog.json"
            ))
            .map_err(|_| Error::Store)?;
            return discover_terms_sources(
                &public_terms_authority::OracleReader(self.0, false),
                viewer,
                term,
                limit,
                &raw,
            );
        }
        let (query, binds) = scoped_discovery_query_parts(self.1, viewer, kind, term, limit)?;
        let binds = bind_values(binds);
        let rows = self
            .0
            .query_named(query, &bind_refs(&binds))
            .map_err(|_| Error::Store)?;
        let mut result = Vec::new();
        for row in rows {
            if result.len() >= limit {
                return Err(Error::Store);
            }
            let row =
                oracle_row_to_db_row(&row.map_err(|_| Error::Store)?).map_err(|_| Error::Store)?;
            let id = row
                .get("SOURCE_ID")
                .and_then(DbValue::as_i64)
                .ok_or(Error::Store)?;
            let post_id = row
                .get("POST_ID")
                .and_then(DbValue::as_i64)
                .ok_or(Error::Store)?;
            let content = row
                .get("CONTENT")
                .and_then(DbValue::as_str)
                .ok_or(Error::Store)?
                .to_owned();
            let group_id = if matches!(kind, "group_post" | "group_comment") {
                row.get("GROUP_ID")
                    .and_then(DbValue::as_i64)
                    .ok_or(Error::Store)?
            } else {
                0
            };
            result.push(Source {
                revision: None,
                kind: kind.into(),
                id,
                post_id,
                group_id,
                content,
                version: String::new(),
            });
        }
        Ok(result)
    }
}
/// Callers must authenticate the viewer before passing their identity.
/// 在 Oracle 连接上执行公开作用域知识发现；调用方需预先认证 `viewer` 身份。
pub fn discover_sources(
    connection: &oracle::Connection,
    viewer: i64,
    query: &str,
    limit: usize,
) -> Result<Vec<Source>, Error> {
    discover_scoped_sources(connection, viewer, Scope::Public, query, limit)
}

/// 在指定作用域内通过 Oracle 执行知识发现；群组作用域会先核验活跃成员资格。
pub(crate) fn discover_scoped_sources(
    connection: &oracle::Connection,
    viewer: i64,
    scope: Scope,
    query: &str,
    limit: usize,
) -> Result<Vec<Source>, Error> {
    if let Scope::Group(group_id) = scope {
        check_membership(connection, viewer, group_id)?;
    }
    discover_in_scope(
        &OracleReader(connection, scope),
        viewer,
        scope,
        query,
        limit,
        scope.kinds(),
    )
}

/// 仅在群组文档运行配置批准的群组源类型子集内执行词法发现（用于补足群组文档检索配额）。
pub(super) fn discover_approved_group_sources(
    connection: &oracle::Connection,
    viewer: i64,
    group: i64,
    query: &str,
    limit: usize,
    approved_kinds: &[&str],
) -> Result<Vec<Source>, Error> {
    let scope = Scope::Group(group);
    let kinds: Vec<_> = scope.kinds().iter().copied()
        .filter(|kind| approved_kinds.contains(kind))
        .collect();
    discover_in_scope(&OracleReader(connection, scope), viewer, scope, query, limit, &kinds)
}

/// 构造公开作用域单条候选引用的水合 SQL 与绑定参数。
fn query_parts(viewer: i64, candidate: &Candidate) -> Result<(&'static str, BindMap), Error> {
    let query = match candidate.kind.as_str() {
        "post" => POST_SQL,
        "comment" => COMMENT_SQL,
        "group_post" | "group_comment" => {
            group_source_query(&candidate.kind).ok_or(Error::Store)?
        }
        _ => return Err(Error::Invalid),
    };
    let binds = BindMap::from([
        ("source_id".into(), DbValue::I64(candidate.id)),
        ("max_id".into(), DbValue::I64(MAX_ID)),
        ("viewer_id".into(), DbValue::I64(viewer)),
    ]);
    Ok((query, binds))
}

/// 按作用域构造单条候选引用的实时水合 SQL 与绑定参数。
fn scoped_query_parts(
    scope: Scope,
    viewer: i64,
    candidate: &Candidate,
) -> Result<(&'static str, BindMap), Error> {
    if scope == Scope::Public {
        return query_parts(viewer, candidate);
    }
    let query = match (scope, candidate.kind.as_str()) {
        (Scope::Personal, "post") => scoped_query("personal_post")?,
        (Scope::Group(_), "group_post") => scoped_query("group_post")?,
        (Scope::Group(_), "group_comment") => scoped_query("group_comment")?,
        _ => return Err(Error::Invalid),
    };
    let mut binds = BindMap::from([
        ("viewer_id".into(), DbValue::I64(viewer)),
        ("source_id".into(), DbValue::I64(candidate.id)),
        ("max_id".into(), DbValue::I64(MAX_ID)),
    ]);
    if let Scope::Group(group_id) = scope {
        binds.insert("group_id".into(), DbValue::I64(group_id));
    }
    Ok((query, binds))
}
impl Reader for OracleReader<'_> {
    fn get(&self, viewer: i64, candidate: &Candidate) -> Result<Option<Source>, Error> {
        if candidate.kind == knowledge_document::KIND {
            return knowledge_document::hydrate(self.0, viewer, self.1, candidate);
        }
        if candidate.kind == "terms" {
            let raw: serde_json::Value = serde_json::from_str(include_str!(
                "../../contracts/requirements/ai-public-terms-catalog.json"
            ))
            .map_err(|_| Error::Store)?;
            return read_terms_source(
                &public_terms_authority::OracleReader(self.0, false),
                viewer,
                candidate,
                &raw,
            );
        }
        let (query, binds) = scoped_query_parts(self.1, viewer, candidate)?;
        let binds = bind_values(binds);
        let mut rows = self
            .0
            .query_named(query, &bind_refs(&binds))
            .map_err(|_| Error::Store)?;
        let Some(row) = rows.next().transpose().map_err(|_| Error::Store)? else {
            return Ok(None);
        };
        let row = oracle_row_to_db_row(&row).map_err(|_| Error::Store)?;
        if rows.next().is_some() {
            return Err(Error::Store);
        }
        let id = row
            .get("SOURCE_ID")
            .and_then(DbValue::as_i64)
            .ok_or(Error::Store)?;
        let post_id = row
            .get("POST_ID")
            .and_then(DbValue::as_i64)
            .ok_or(Error::Store)?;
        let content = row
            .get("CONTENT")
            .and_then(DbValue::as_str)
            .ok_or(Error::Store)?
            .to_owned();
        let group_id = if matches!(candidate.kind.as_str(), "group_post" | "group_comment") {
            row.get("GROUP_ID")
                .and_then(DbValue::as_i64)
                .ok_or(Error::Store)?
        } else {
            0
        };
        Ok(Some(Source {
            revision: None,
            kind: candidate.kind.clone(),
            id,
            post_id,
            group_id,
            content,
            version: String::new(),
        }))
    }
}
/// Callers must authenticate the viewer before passing their identity.
/// 在 Oracle 连接上按公开作用域水合并重校验候选引用列表。
pub fn hydrate_sources(
    connection: &oracle::Connection,
    viewer: i64,
    candidates: &[Candidate],
) -> Result<Vec<Source>, Error> {
    hydrate_scoped_sources(connection, viewer, Scope::Public, candidates)
}

/// 在指定作用域下通过 Oracle 水合候选引用：群组作用域前置校验成员资格，含群组文档时确认文档表结构已就绪。
pub(crate) fn hydrate_scoped_sources(
    connection: &oracle::Connection,
    viewer: i64,
    scope: Scope,
    candidates: &[Candidate],
) -> Result<Vec<Source>, Error> {
    if let Scope::Group(group_id) = scope {
        check_membership(connection, viewer, group_id)?;
    }
    if candidates.iter().any(|candidate| candidate.document.is_some_and(|identity|
        knowledge_document::enabled_for(scope, identity))) {
        knowledge_document::ready(connection)?;
    }
    hydrate_in_scope(&OracleReader(connection, scope), viewer, scope, candidates)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricted_search_and_hydration_include_the_same_live_scope_predicates() {
        let membership = scoped_query("membership").unwrap();
        let locked_membership = scoped_query("lock_membership").unwrap();
        assert!(
            scoped_query("lock_group")
                .unwrap()
                .ends_with("FOR UPDATE NOWAIT")
        );
        assert_eq!(
            locked_membership.strip_suffix(" FOR UPDATE OF gm.status NOWAIT"),
            Some(membership)
        );
        for (scope, kind) in [
            (Scope::Personal, "post"),
            (Scope::Group(MAX_USER), "group_post"),
            (Scope::Group(MAX_USER), "group_comment"),
        ] {
            let candidate = Candidate {
                document: None,
                kind: kind.into(),
                id: 11,
                version: "a".repeat(64),
            };
            for (sql, binds) in [
                scoped_query_parts(scope, 42, &candidate).unwrap(),
                scoped_discovery_query_parts(scope, 42, kind, "猫", 2).unwrap(),
            ] {
                assert_eq!(binds.get("viewer_id"), Some(&DbValue::I64(42)));
                assert_eq!(binds.contains_key("max_id"), sql.contains(":max_id"));
                assert!(sql.contains("p.is_deleted=0"));
                match scope {
                    Scope::Personal => {
                        assert!(sql.contains("p.author_id=:viewer_id OR EXISTS"));
                        assert!(sql.contains("b.user_id=:viewer_id"));
                        assert!(sql.contains("fn_can_view_post(:viewer_id,p.post_id)=1"));
                        assert!(!binds.contains_key("group_id"));
                    }
                    Scope::Group(group_id) => {
                        assert_eq!(binds.get("group_id"), Some(&DbValue::I64(group_id)));
                        assert!(sql.contains("p.group_id=:group_id"));
                        assert!(sql.contains("gm.user_id=:viewer_id AND gm.status='active'"));
                        assert!(sql.contains("g.is_active=1 AND g.is_deleted=0"));
                        assert!(sql.contains("n_user_blocks"));
                        assert!(!sql.contains("g.privacy='public'"));
                    }
                    Scope::Public => unreachable!(),
                }
            }
        }
    }
    #[test]
    fn discovery_statements_bind_query_and_filter_current_visibility() {
        for kind in ["post", "comment"] {
            let (sql, binds) = discovery_query_parts(42, kind, "猫", 2).unwrap();
            for required in [
                "p.visibility='public'",
                "p.is_deleted=0",
                "post_author.is_active=1",
                "fn_can_view_post(:viewer_id,p.post_id)=1",
                "DBMS_LOB.GETLENGTH(",
                "DBMS_LOB.INSTR(",
                ":term",
                "FETCH FIRST :row_limit ROWS ONLY",
                "p.post_id BETWEEN 1 AND :max_id",
            ] {
                assert!(sql.contains(required));
            }
            if kind == "comment" {
                assert!(sql.contains("c.comment_id BETWEEN 1 AND :max_id"));
                assert!(sql.contains("c.is_deleted=0"));
                assert!(sql.contains("comment_author.is_active=1"));
                assert!(sql.contains("b.user_id=:viewer_id AND b.target_user_id=c.user_id"));
                assert!(sql.contains("b.target_user_id=:viewer_id AND b.user_id=c.user_id"));
            }
            assert_eq!(binds.get("viewer_id"), Some(&DbValue::I64(42)));
            assert_eq!(binds.get("term"), Some(&DbValue::String("猫".into())));
            assert_eq!(binds.get("row_limit"), Some(&DbValue::I64(2)));
            assert_eq!(binds.get("max_id"), Some(&DbValue::I64(MAX_ID)));
        }
    }
    #[test]
    fn group_sources_query_live_public_group_and_bind_viewer() {
        for (kind, table) in [
            ("group_post", "n_group_posts"),
            ("group_comment", "n_group_comments"),
        ] {
            let candidate = Candidate {
                document: None,
                kind: kind.into(),
                id: 11,
                version: "0".repeat(64),
            };
            let (sql, binds) = query_parts(42, &candidate).unwrap();
            assert!(sql.contains(&format!("FROM {table}")));
            assert!(sql.contains("g.privacy='public' AND g.is_active=1 AND g.is_deleted=0"));
            assert!(sql.contains("b.user_id=:viewer_id"));
            assert!(sql.contains("b.target_user_id=:viewer_id"));
            assert!(sql.contains("p.group_id BETWEEN 1 AND :max_id"));
            assert_eq!(binds.get("max_id"), Some(&DbValue::I64(MAX_ID)));
            assert_eq!(binds.get("viewer_id"), Some(&DbValue::I64(42)));
            assert_eq!(binds.get("source_id"), Some(&DbValue::I64(11)));
            let (search, search_binds) = discovery_query_parts(42, kind, "猫", 2).unwrap();
            assert!(search.contains(&format!("FROM {table}")));
            assert!(search.contains("g.privacy='public' AND g.is_active=1 AND g.is_deleted=0"));
            assert!(search.contains("INSTR("));
            assert!(search.contains("FETCH FIRST :row_limit ROWS ONLY"));
            assert!(search.contains("p.group_id BETWEEN 1 AND :max_id"));
            assert!(search.contains("p.post_id BETWEEN 1 AND :max_id"));
            if kind == "group_comment" {
                assert!(sql.contains("p.post_id BETWEEN 1 AND :max_id"));
                assert!(search.contains("c.comment_id BETWEEN 1 AND :max_id"));
            }
            assert_eq!(search_binds.get("max_id"), Some(&DbValue::I64(MAX_ID)));
            assert_eq!(
                search_binds.get("term"),
                Some(&DbValue::String("猫".into()))
            );
            assert_eq!(search_binds.get("viewer_id"), Some(&DbValue::I64(42)));
            assert_eq!(search_binds.get("row_limit"), Some(&DbValue::I64(2)));
            assert!(validate(42, &[candidate]).is_ok());
        }
    }
    #[test]
    fn statements_filter_public_owner_visible_sources_and_bound_ids() {
        for kind in ["post", "comment"] {
            let c = Candidate {
                document: None,
                kind: kind.into(),
                id: 11,
                version: "0".repeat(64),
            };
            let (sql, binds) = query_parts(42, &c).unwrap();
            for required in [
                "p.visibility='public'",
                "p.is_deleted=0",
                "post_author.is_active=1",
                "fn_can_view_post(:viewer_id,p.post_id)=1",
                "DBMS_LOB.GETLENGTH(",
            ] {
                assert!(sql.contains(required));
            }
            if kind == "comment" {
                assert!(sql.contains("c.is_deleted=0"));
                assert!(sql.contains("p.post_id=c.post_id"));
                assert!(sql.contains("comment_author.is_active=1"));
                assert!(sql.contains("b.user_id=:viewer_id AND b.target_user_id=c.user_id"));
                assert!(sql.contains("b.target_user_id=:viewer_id AND b.user_id=c.user_id"));
            }
            assert_eq!(binds.get("viewer_id"), Some(&DbValue::I64(42)));
            assert_eq!(binds.get("source_id"), Some(&DbValue::I64(11)));
        }
    }
}
