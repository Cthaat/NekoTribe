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

pub(super) const MAX_ID: i64 = 999_999_999_999_999;
pub(super) const MAX_TITLE: usize = 256;
pub(super) const MAX_CONTENT: usize = 65536;

const OWNER: &str = "
 SELECT g.owner_id,g.privacy,m.role AS member_role,m.status AS member_status
 FROM n_groups g
 LEFT JOIN n_group_members m ON m.group_id=g.group_id AND m.user_id=:user_id
 WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0";

const METADATA: &str = r#"
 SELECT doc_id,group_id,title,revision,
    TO_CHAR(created_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS created_at,
    TO_CHAR(updated_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS updated_at
 FROM n_group_knowledge_docs WHERE group_id=:group_id"#;

const LIST: &str = "
 AND (:before_id IS NULL OR doc_id < :before_id)
 ORDER BY doc_id DESC FETCH FIRST :row_limit ROWS ONLY";

#[derive(Debug)]
pub(super) enum Failure {
    Session,
    Hidden,
    Forbidden,
    Conflict,
    Unavailable,
}

impl From<DbError> for Failure {
    fn from(_: DbError) -> Self {
        Self::Unavailable
    }
}

pub(super) type Result<T> = std::result::Result<T, Failure>;

#[derive(Serialize)]
pub(super) struct Metadata {
    doc_id: i64,
    group_id: i64,
    title: String,
    revision: i64,
    created_at: String,
    updated_at: String,
}

#[derive(Serialize)]
pub(super) struct Detail {
    #[serde(flatten)]
    metadata: Metadata,
    content: String,
}

impl Detail {
    #[cfg(test)]
    pub(super) fn for_index_test(revision: i64) -> Self {
        Self {
            metadata: Metadata {
                doc_id: 2,
                group_id: 1,
                revision,
                title: "hello".into(),
                created_at: String::new(),
                updated_at: String::new(),
            },
            content: "world".into(),
        }
    }

    pub(super) fn index_version(&self) -> (i64, i64, String) {
        let m = &self.metadata;
        let digest = super::knowledge_document::version(
            m.group_id,
            m.doc_id,
            m.revision,
            &m.title,
            &self.content,
        );
        (m.doc_id, m.revision, digest)
    }
}

#[derive(Serialize)]
pub(super) struct ListMeta {
    has_next: bool,
    next_before_id: Option<i64>,
}

#[derive(Serialize)]
pub(super) struct ListBody {
    code: i32,
    message: &'static str,
    data: Vec<Metadata>,
    meta: ListMeta,
}

pub(super) struct Page {
    pub before: Option<i64>,
    pub limit: i64,
}

pub(super) fn actor(session: &Session) -> Result<i64> {
    i64::try_from(session.user_id).map_err(|_| Failure::Unavailable)
}

pub(super) fn group_binds(group: i64) -> BindMap {
    BindMap::from([("group_id".into(), DbValue::I64(group))])
}

pub(super) fn member_binds(group: i64, user: i64) -> BindMap {
    let mut binds = group_binds(group);
    binds.insert("user_id".into(), DbValue::I64(user));
    binds
}

pub(super) fn doc_binds(group: i64, id: i64) -> BindMap {
    let mut binds = group_binds(group);
    binds.insert("doc_id".into(), DbValue::I64(id));
    binds
}

pub(super) fn require_session(db: &::oracle::Connection, session: &Session) -> Result<()> {
    if candidate_session::active(db, session)? {
        Ok(())
    } else {
        Err(Failure::Session)
    }
}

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
    if owner == user && role == Some("owner") && status == Some("active") {
        return Ok(());
    }
    if privacy == "public" || matches!(status, Some("active" | "muted")) {
        Err(Failure::Forbidden)
    } else {
        Err(Failure::Hidden)
    }
}

pub(super) fn valid_text(text: &str, max: usize) -> bool {
    text.len() <= max && !js_trim(text).is_empty()
}

pub(super) fn id_value(id: i64) -> bool {
    (1..=MAX_ID).contains(&id)
}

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

pub(super) fn read_clob(mut clob: Clob) -> Result<String> {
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
        if bytes.len() + len > MAX_CONTENT {
            return Err(Failure::Unavailable);
        }
        bytes.extend_from_slice(&buf[..len]);
    }
    let text = String::from_utf8(bytes).map_err(|_| Failure::Unavailable)?;
    if text.encode_utf16().count() as u64 != expected || !valid_text(&text, MAX_CONTENT) {
        return Err(Failure::Unavailable);
    }
    Ok(text)
}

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

pub(super) async fn list(
    pool: &OraclePool,
    session: Session,
    group: i64,
    page: Page,
) -> Result<ListBody> {
    read(pool, session, group, move |db| list_in(db, group, page)).await
}
