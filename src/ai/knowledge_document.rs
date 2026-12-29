//! Protected document evidence for the existing group knowledge conversation.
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

pub(super) const KIND: &str = "group_knowledge_doc";
pub(super) const CAPABILITY: &str = "group-knowledge-doc-v1";
pub(super) const CAPABILITY_HEADER: &str = "x-neko-knowledge-capability";
pub(super) const MAX_PROJECTED_CONTENT: usize = MAX_TITLE + 1 + MAX_CONTENT;

pub(super) fn client_supports_documents(headers: &axum::http::HeaderMap) -> bool {
    headers
        .get(CAPABILITY_HEADER)
        .is_some_and(|value| value == CAPABILITY)
}

pub(super) fn read_enabled() -> bool {
    std::env::var("NEKOTRIBE_B23_GROUP_DOC_READ").as_deref() != Ok("0")
}

pub(super) fn selection_requested() -> bool {
    std::env::var("NEKOTRIBE_B23_GROUP_DOC_QA").as_deref() != Ok("0")
}

pub(super) fn selection_enabled() -> bool {
    read_enabled()
        && selection_requested()
        && matches!(
            std::env::var("NEKOTRIBE_B23_GROUP_DOC_SEARCH").as_deref(),
            Ok("oracle-lexical" | CAPABILITY)
        )
}

pub(super) fn index_enabled() -> bool {
    std::env::var("NEKOTRIBE_B23_GROUP_DOC_SEARCH").as_deref() == Ok(CAPABILITY)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Identity {
    pub group_id: i64,
    pub revision: i64,
}

pub(super) fn enabled_for(scope: Scope, identity: Identity) -> bool {
    read_enabled() && scope == Scope::Group(identity.group_id)
}

#[derive(Clone)]
pub struct DocumentRun {
    session: Session,
    group_id: i64,
    file: BindingFile,
    binding: Binding,
}

impl DocumentRun {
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

    pub(super) fn selection(&self) -> &SelectionSnapshot {
        &self.binding.selection
    }

    pub(super) fn transport(&self) -> Result<super::transport::Transport, TurnError> {
        self.binding.transport().map_err(|_| TurnError::Dependency)
    }

    pub(super) fn group_id(&self) -> i64 {
        self.group_id
    }

    pub(super) fn source_kinds(&self) -> &[&'static str] {
        self.binding.knowledge_kinds()
    }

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

    pub(super) async fn check_approval(&self) -> Result<(), TurnError> {
        if !selection_enabled() || !self.file.remains_current(&self.binding).await {
            return Err(TurnError::Dependency);
        }
        Ok(())
    }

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

const SELECT: &str = "SELECT d.doc_id,d.group_id,d.revision,d.title,d.content
  FROM n_group_knowledge_docs d
  JOIN n_groups g ON g.group_id=d.group_id AND g.is_active=1 AND g.is_deleted=0
  JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:viewer_id AND m.status='active'
  JOIN n_users u ON u.user_id=m.user_id AND u.is_active=1 AND u.status='active'
  WHERE d.group_id=:group_id AND DBMS_LOB.GETLENGTH(d.content) BETWEEN 1 AND 65536";

pub(super) fn ready(db: &oracle::Connection) -> Result<(), Error> {
    check_knowledge_docs(db).map_err(|_| Error::Store)
}

fn read(
    db: &oracle::Connection,
    viewer: i64,
    group: i64,
    sql: &str,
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
    let mut stmt = db
        .statement(sql)
        .lob_locator()
        .build()
        .map_err(|_| Error::Store)?;
    let rows = stmt
        .query_named(&bind_refs(&values))
        .map_err(|_| Error::Store)?;
    let mut result = Vec::new();
    for row in rows {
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
        &format!("{SELECT} AND d.doc_id=:doc_id AND d.revision=:revision"),
        [
            ("doc_id".into(), DbValue::I64(candidate.id)),
            ("revision".into(), DbValue::I64(identity.revision)),
        ],
        1,
    )?;
    Ok(rows.pop().filter(|row| row.version == candidate.version))
}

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
        let mut rows = read(
            db,
            viewer,
            group,
            &format!("{SELECT} AND d.doc_id=:doc_id"),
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

pub(super) fn discover(
    db: &oracle::Connection,
    viewer: i64,
    group: i64,
    phrase: &str,
    limit: usize,
) -> Result<Vec<Source>, Error> {
    let Some((sql, binds)) = super::document_lexical::statement(SELECT, phrase, limit) else {
        return Ok(Vec::new());
    };
    read(db, viewer, group, &sql, binds, limit)
}

#[test]
fn document_lexical_rank_is_scoped_and_bound() {
    let (query, binds) = super::document_lexical::statement(SELECT, "x%'_ :evil --", 5).unwrap();
    assert_eq!(binds.len(), 4);
    assert!(!query.contains(":evil"));
    assert!(matches!(binds.get("row_limit"), Some(DbValue::I64(5))));
    assert_eq!(query.matches("THEN 3 ELSE").count(), 2);
    assert_eq!(query.matches("THEN 1 ELSE").count(), 2);
    for part in [
        "g.is_active=1 AND g.is_deleted=0",
        "m.user_id=:viewer_id AND m.status='active'",
        "u.user_id=m.user_id AND u.is_active=1 AND u.status='active'",
        "d.group_id=:group_id AND DBMS_LOB.GETLENGTH(d.content) BETWEEN 1 AND 65536",
        "THEN 49 ELSE",
        "WHERE lexical_score>0 ORDER BY lexical_score DESC, doc_id DESC FETCH FIRST :row_limit ROWS ONLY",
    ] {
        assert!(query.contains(part), "missing {part}");
    }
}

pub(super) fn version(group: i64, id: i64, revision: i64, title: &str, content: &str) -> String {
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

#[test]
fn document_version_matches_group_doc_contract() {
    assert_eq!(
        version(1, 2, 1, "hello", "world"),
        "d2815613a5e1b26501715d6d0516fca56a4aa264737af33e154d9062538ee1d3"
    );
    assert_eq!(
        version(42, 123, 7, "文档🐾", "甲\r\n乙é"),
        "a332dd8eeb1467cdebe723ea7e9adcc5692a73f01926e47aef6dd6eeef38ce69"
    );
}
