//! Protected document evidence for the existing group knowledge conversation.
// 群组知识文档在知识问答中的受保护证据接入与运行时守卫模块。
// 提供多级特性开关与能力协商头判定、绑定配置生命周期守卫（`DocumentRun`），
// 以及强制关联群组/成员/用户活跃条件的 Oracle 文档读取、单篇回填、一致性复核与词法检索能力。
// 关键不变量：任何文档版本变更都通过带域隔离前缀的 SHA-256（含群 ID、文档 ID、修订号、标题与正文）精准捕捉。
use oracle::sql_type::Clob;
use sha2::{Digest, Sha256};

use super::{
    candidate_session::{self, Session},
    group_docs_store::{id_value, read_clob, valid_text, MAX_CONTENT, MAX_TITLE},
    knowledge_source::{Candidate, Error, Scope, Source},
    knowledge_turn::TurnError,
    model_config::SelectionSnapshot,
    translation_binding::{Binding, BindingFile},
};
use crate::{
    auth::readiness_b23::check_knowledge_docs,
    db::{
        oracle::{bind_refs, bind_values, BindMap},
        value::DbValue,
    },
};

/// 群组知识文档在统一知识源体系中的类型标识。
pub(super) const KIND: &str = "group_knowledge_doc";
/// 客户端与内部索引服务共同协商的群组知识文档能力版本号。
pub(super) const CAPABILITY: &str = "group-knowledge-doc-v1";
/// HTTP 能力协商请求头名称。
pub(super) const CAPABILITY_HEADER: &str = "x-neko-knowledge-capability";
/// 投影后单篇文档内容上限（标题 + 换行分隔符 + 正文）。
pub(super) const MAX_PROJECTED_CONTENT: usize = MAX_TITLE + 1 + MAX_CONTENT;

/// 判断请求头是否显式声明支持当前版本的群组知识文档能力。
pub(super) fn client_supports_documents(headers: &axum::http::HeaderMap) -> bool {
    headers
        .get(CAPABILITY_HEADER)
        .is_some_and(|value| value == CAPABILITY)
}

/// 文档只读/历史还原总开关（除显式设为 `"0"` 外默认开启）。
pub(super) fn read_enabled() -> bool {
    std::env::var("NEKOTRIBE_B23_GROUP_DOC_READ").as_deref() != Ok("0")
}

/// 群组文档问答功能意图开关（除显式设为 `"0"` 外默认开启）。
pub(super) fn selection_requested() -> bool {
    std::env::var("NEKOTRIBE_B23_GROUP_DOC_QA").as_deref() != Ok("0")
}

/// 判断群组文档问答链路是否完全就绪：需同时开启读取、问答，且检索模式为词法或向量索引能力之一。
pub(super) fn selection_enabled() -> bool {
    read_enabled()
        && selection_requested()
        && matches!(
            std::env::var("NEKOTRIBE_B23_GROUP_DOC_SEARCH").as_deref(),
            Ok("oracle-lexical" | CAPABILITY)
        )
}

/// 判断是否启用外部知识索引服务进行群组文档检索（否则仅使用 Oracle 词法搜索）。
pub(super) fn index_enabled() -> bool {
    std::env::var("NEKOTRIBE_B23_GROUP_DOC_SEARCH").as_deref() == Ok(CAPABILITY)
}

/// 知识文档的附加归属标识，随 `Candidate` 一起序列化以绑定群组与乐观锁版本号。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Identity {
    pub group_id: i64,
    pub revision: i64,
}

/// 校验文档读取已开启且文档归属群组与当前知识会话的群组作用域一致。
pub(super) fn enabled_for(scope: Scope, identity: Identity) -> bool {
    read_enabled() && scope == Scope::Group(identity.group_id)
}

/// 单次受保护群组知识文档问答的运行期守卫，绑定用户会话、目标群组与当前已批准的模型绑定配置。
#[derive(Clone)]
pub struct DocumentRun {
    session: Session,
    group_id: i64,
    file: BindingFile,
    binding: Binding,
}

impl DocumentRun {
    /// 打开受保护文档运行守卫：加载最新群组知识绑定配置并确认目标群组位于允许白名单内。
    pub(super) async fn open(session: Session, group_id: i64) -> Result<Self, TurnError> {
        let file = BindingFile::for_group_knowledge().ok_or(TurnError::Dependency)?;
        let binding = file
            .current()
            .await
            .filter(|binding| id_value(group_id) && binding.allows_group(group_id))
            .ok_or(TurnError::Dependency)?;
        Ok(Self {
            session,
            group_id,
            file,
            binding,
        })
    }

    /// 返回本次文档问答绑定配置指定的模型选择快照。
    pub(super) fn selection(&self) -> &SelectionSnapshot {
        &self.binding.selection
    }

    /// 构造与本次绑定配置对应的模型传输客户端。
    pub(super) fn transport(&self) -> Result<super::transport::Transport, TurnError> {
        self.binding.transport().map_err(|_| TurnError::Dependency)
    }

    /// 返回当前运行守卫锁定的目标群组 ID。
    pub(super) fn group_id(&self) -> i64 {
        self.group_id
    }

    /// 返回当前绑定配置允许参与问答的知识源类型白名单。
    pub(super) fn source_kinds(&self) -> &[&'static str] {
        self.binding.knowledge_kinds()
    }

    /// 核验全部候选源的类型均落入当前绑定配置的允许源类型集合。
    pub(super) fn check_sources(&self, refs: &[Candidate]) -> Result<(), TurnError> {
        if refs.iter().any(|reference| {
            !self
                .source_kinds()
                .iter()
                .any(|&kind| kind == reference.kind.as_str())
        }) {
            return Err(TurnError::Dependency);
        }
        Ok(())
    }

    /// 异步检查文档问答开关仍开启且绑定配置文件未在运行期间热更新失效。
    pub(super) async fn check_approval(&self) -> Result<(), TurnError> {
        if !selection_enabled() || !self.file.remains_current(&self.binding).await {
            return Err(TurnError::Dependency);
        }
        Ok(())
    }

    /// 在 Oracle 事务连接上同步执行全套权限与状态复核：作用域/用户一致、会话活跃、群组成员活跃、配置有效与表就绪。
    pub(super) fn check(
        &self,
        db: &oracle::Connection,
        viewer: i64,
        scope: Scope,
    ) -> Result<(), TurnError> {
        if scope != Scope::Group(self.group_id)
            || i64::try_from(self.session.user_id).ok() != Some(viewer)
        {
            return Err(TurnError::Forbidden);
        }
        if !candidate_session::active(db, &self.session).map_err(|_| TurnError::Dependency)? {
            return Err(TurnError::Session);
        }
        let group = self.group_id;
        // 确认群组未停用未删除且当前浏览者仍是 `active` 成员。
        let mut rows = db
            .query_named(
                "SELECT 1 FROM n_groups g JOIN n_group_members m ON m.group_id=g.group_id
             WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0
               AND m.user_id=:viewer_id AND m.status='active'",
                &[("group_id", &group), ("viewer_id", &viewer)],
            )
            .map_err(|_| TurnError::Dependency)?;
        if rows
            .next()
            .transpose()
            .map_err(|_| TurnError::Dependency)?
            .is_none()
        {
            return Err(TurnError::Forbidden);
        }
        if !selection_enabled() || !self.file.remains_current_blocking(&self.binding) {
            return Err(TurnError::Dependency);
        }
        ready(db).map_err(|_| TurnError::Dependency)
    }
}

/// 强制校验群组有效、浏览者为活跃群成员且用户账号激活的文档查询基础 SQL。
const SELECT: &str = "SELECT d.doc_id,d.group_id,d.revision,d.title,d.content
  FROM n_group_knowledge_docs d
  JOIN n_groups g ON g.group_id=d.group_id AND g.is_active=1 AND g.is_deleted=0
  JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:viewer_id AND m.status='active'
  JOIN n_users u ON u.user_id=m.user_id AND u.is_active=1 AND u.status='active'
  WHERE d.group_id=:group_id";

/// 检查知识文档相关数据库对象就绪状态，异常统一折算为 `Error::Store`。
pub(super) fn ready(db: &oracle::Connection) -> Result<(), Error> {
    check_knowledge_docs(db).map_err(|_| Error::Store)
}

/// 按附加谓词与绑定参数读取受权限保护的知识文档，并流式解包 CLOB 正文与计算版本摘要。
fn read(
    db: &oracle::Connection,
    viewer: i64,
    group: i64,
    predicate: &str,
    extra: impl IntoIterator<Item = (String, DbValue)>,
    limit: usize,
) -> Result<Vec<Source>, Error> {
    if !read_enabled() || !id_value(group) {
        return Ok(vec![]);
    }
    let mut binds = BindMap::from([
        ("viewer_id".into(), DbValue::I64(viewer)),
        ("group_id".into(), DbValue::I64(group)),
    ]);
    binds.extend(extra);
    let values = bind_values(binds);
    let sql = format!("{SELECT} {predicate}");
    // 必须启用 `lob_locator()` 以流式安全读取 `content` CLOB 列。
    let mut stmt = db
        .statement(&sql)
        .lob_locator()
        .build()
        .map_err(|_| Error::Store)?;
    let rows = stmt
        .query_named(&bind_refs(&values))
        .map_err(|_| Error::Store)?;
    let mut result = Vec::new();
    for row in rows {
        // 防御性截断检查：返回行数超过预期上限说明 SQL 契约或唯一约束异常。
        if result.len() == limit {
            return Err(Error::Store);
        }
        let row = row.map_err(|_| Error::Store)?;
        let id: i64 = row.get(0).map_err(|_| Error::Store)?;
        let group_id: i64 = row.get(1).map_err(|_| Error::Store)?;
        let revision: i64 = row.get(2).map_err(|_| Error::Store)?;
        let title: String = row.get(3).map_err(|_| Error::Store)?;
        let content = read_clob(row.get::<_, Clob>(4).map_err(|_| Error::Store)?)
            .map_err(|_| Error::Store)?;
        if !id_value(id)
            || !id_value(revision)
            || group_id != group
            || !valid_text(&title, MAX_TITLE)
            || !valid_text(&content, MAX_CONTENT)
        {
            return Err(Error::Store);
        }
        let version = version(group, id, revision, &title, &content);
        result.push(Source {
            kind: KIND.into(),
            id,
            post_id: 0,
            group_id: group,
            revision: Some(revision),
            content: format!("{title}\n{content}"),
            version,
        });
    }
    Ok(result)
}

/// 根据候选文档引用回填单篇文档完整内容，仅当群组、修订号与 SHA-256 内容版本全部精确匹配时返回 `Some`。
pub(super) fn hydrate(
    db: &oracle::Connection,
    viewer: i64,
    scope: Scope,
    candidate: &Candidate,
) -> Result<Option<Source>, Error> {
    let identity = candidate.document.ok_or(Error::Invalid)?;
    if !enabled_for(scope, identity) {
        return Ok(None);
    }
    let mut rows = read(
        db,
        viewer,
        identity.group_id,
        "AND d.doc_id=:doc_id AND d.revision=:revision",
        [
            ("doc_id".into(), DbValue::I64(candidate.id)),
            ("revision".into(), DbValue::I64(identity.revision)),
        ],
        1,
    )?;
    Ok(rows.pop().filter(|row| row.version == candidate.version))
}

/// 交付/落盘前批量复核文档候选源：文档不可见或跨群返回 `Hidden`，存在版本/内容漂移返回 `SourceChanged`。
pub(super) fn check_references(
    db: &oracle::Connection,
    viewer: i64,
    group: i64,
    candidates: &[Candidate],
) -> Result<(), TurnError> {
    let mut changed = false;
    for candidate in candidates {
        let Some(identity) = candidate.document else {
            continue;
        };
        if identity.group_id != group {
            return Err(TurnError::Hidden);
        }
        // 不带 `revision` 过滤重查最新版本，以便精准区分“已删除/无权限（Hidden）”与“已编辑变更（SourceChanged）”。
        let mut rows = read(
            db,
            viewer,
            group,
            "AND d.doc_id=:doc_id",
            [("doc_id".into(), DbValue::I64(candidate.id))],
            1,
        )
        .map_err(|_| TurnError::Dependency)?;
        let row = rows.pop().ok_or(TurnError::Hidden)?;
        changed |= row.reference() != *candidate;
    }
    if changed {
        return Err(TurnError::SourceChanged);
    }
    Ok(())
}

/// Oracle 词法搜索：在标题与 CLOB 正文中执行子串匹配，按 `doc_id DESC` 返回最新命中的受保护文档。
pub(super) fn discover(
    db: &oracle::Connection,
    viewer: i64,
    group: i64,
    phrase: &str,
    limit: usize,
) -> Result<Vec<Source>, Error> {
    read(
        db,
        viewer,
        group,
        "AND (INSTR(d.title,:term)>0 OR DBMS_LOB.INSTR(d.content,:term)>0)
         ORDER BY d.doc_id DESC FETCH FIRST :row_limit ROWS ONLY",
        [
            ("term".into(), DbValue::String(phrase.to_owned())),
            ("row_limit".into(), DbValue::I64(limit as i64)),
        ],
        limit,
    )
}

/// 计算带域前缀与 4 字节大端长度定界的 SHA-256 文档版本指纹，确保标题/正文边界无拼接歧义。
fn version(group: i64, id: i64, revision: i64, title: &str, content: &str) -> String {
    let mut hash = Sha256::new();
    for field in [
        "neko-group-knowledge-doc-v1",
        &group.to_string(),
        &id.to_string(),
        &revision.to_string(),
        title,
        content,
    ] {
        hash.update((field.len() as u32).to_be_bytes());
        hash.update(field.as_bytes());
    }
    format!("{:x}", hash.finalize())
}
