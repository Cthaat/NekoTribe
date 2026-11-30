use std::io::Read;

use oracle::sql_type::{Clob, Lob};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{
    candidate_session::{self, Session},
    translation_binding::{Binding, BindingFile},
};
use crate::db::{oracle::DbError, pool::OraclePool};

const MAX_ID: i64 = 999_999_999_999_999;
const MAX_SOURCE: usize = 65536;
const MAX_SNAPSHOT: usize = 524288;
const POST_PREFIX: usize = 16384;
const COMMENT_PREFIX: usize = 2048;

// Project the ordinary detail ACL as SQL so a missing table, invalid view, or
// other Oracle error cannot become the legacy function's catch-all denial.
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

#[derive(Clone, Copy, Debug)]
pub(super) enum Failure {
    Session,
    Hidden,
    Changed,
    Unavailable,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
pub(super) struct SourceRef {
    pub kind: &'static str,
    pub id: i64,
}

#[derive(PartialEq, Eq)]
struct Source {
    reference: SourceRef,
    updated: String,
    sha256: [u8; 32],
    prefix: String,
}

pub(super) struct Snapshot {
    public: bool,
    root: Source,
    comments: Vec<Source>,
}

impl Snapshot {
    pub fn inputs(&self) -> impl Iterator<Item = (SourceRef, &str)> {
        std::iter::once(&self.root)
            .chain(&self.comments)
            .filter(|item| !item.prefix.trim().is_empty())
            .map(|item| (item.reference, item.prefix.as_str()))
    }
}

pub(super) enum ReadMode {
    Initial { comments: bool },
    Delivery(Snapshot),
}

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
        current
            .comments
            .retain(|item| !item.prefix.trim().is_empty());
    }
    Ok(Ok(current))
}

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
        if units != size {
            return Err(DbError::SchemaNotReady);
        }
    }
    *used += raw.len();
    let text = String::from_utf8(raw).map_err(|_| DbError::SchemaNotReady)?;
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
