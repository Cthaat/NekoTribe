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

pub(super) const MAX_ID: i64 = 999_999_999_999_999;
const SOURCE_LIMIT: usize = 65536;
const SNAPSHOT_LIMIT: usize = 524288;
const PREFIX_LIMIT: usize = 1024;

const ACCESS: &str = r#"
 SELECT group_id,TO_CHAR(joined_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS cohort
 FROM channel_access"#;
const CURSOR: &str = r#"
 SELECT TO_CHAR(created_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS created
 FROM readable WHERE message_id=:cursor_id"#;
const PROJECTION: &str = r#"
 SELECT message_id,content,
        TO_CHAR(created_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS created,
        TO_CHAR(updated_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6') AS source_version,
        thread_root_id
 FROM readable"#;
const PAGE: &str = r#"
 WHERE (:cursor_id IS NULL
        OR created_at < TO_TIMESTAMP(:created,'YYYY-MM-DD"T"HH24:MI:SS.FF6')
        OR (created_at = TO_TIMESTAMP(:created,'YYYY-MM-DD"T"HH24:MI:SS.FF6')
            AND message_id < :cursor_id))
 ORDER BY created_at DESC,message_id DESC FETCH FIRST :page_limit ROWS ONLY"#;
const DELIVERY: &str = r#"
 WHERE INSTR(:wanted, ',' || TO_CHAR(message_id,'TM9') || ',')>0
 ORDER BY created_at DESC,message_id DESC"#;

#[derive(Clone, Copy, Debug)]
pub(super) enum Failure {
    Session,
    Hidden,
    Changed,
    Unavailable,
}

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Input {
    #[serde(default, deserialize_with = "present_id")]
    before_message_id: Option<i64>,
    limit: i64,
}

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
    pub fn valid(&self) -> bool {
        (1..=50).contains(&self.limit)
            && self
                .before_message_id
                .is_none_or(|id| (1..=MAX_ID).contains(&id))
    }
}

#[derive(PartialEq, Eq)]
struct Cursor {
    id: i64,
    created: String,
}

#[derive(PartialEq, Eq)]
pub(super) struct Source {
    pub id: i64,
    pub prefix: String,
    sha: [u8; 32],
    created: String,
    version: String,
    root_id: Option<i64>,
}

pub(super) struct Snapshot {
    group_id: i64,
    cohort: String,
    cursor: Option<Cursor>,
    pub messages: Vec<Source>,
}

pub(super) enum ReadMode {
    Initial(Input),
    Delivery(Snapshot),
}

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
        db.execute("SET TRANSACTION READ ONLY", &[])?;
        if !candidate_session::active(db, &session)? {
            return Ok(Err(Failure::Session));
        }
        let delta = settings.verified_delta(db)?;
        let viewer = i64::try_from(session.user_id).map_err(|_| DbError::SchemaNotReady)?;
        let mut binds = BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("channel_id".into(), DbValue::I64(channel)),
        ]);
        let rows = query(db, &format!("{CHANNEL_ACCESS}{ACCESS}"), binds.clone())?;
        let [scope] = rows.as_slice() else {
            return if rows.is_empty() {
                Ok(Err(Failure::Hidden))
            } else {
                Err(DbError::SchemaNotReady)
            };
        };
        let group_id = id(scope, "GROUP_ID")?;
        let cohort = required_text(scope, "COHORT")?;
        if let ReadMode::Delivery(previous) = &mode {
            if group_id != previous.group_id {
                return Ok(Err(Failure::Hidden));
            }
        }
        if !binding.allows_group(group_id) || !file.remains_current_blocking(&binding) {
            return Ok(Err(Failure::Unavailable));
        }
        binds.insert("membership_delta".into(), DbValue::I64(delta));
        read_messages(db, binds, group_id, cohort, mode)
    })
    .await
    .map_err(|_| Failure::Unavailable)?
}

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
    let mut messages = rows
        .iter()
        .rev()
        .map(|row| source(row, &mut remaining))
        .collect::<Result<Vec<_>, _>>()?;
    if let ReadMode::Delivery(previous) = mode {
        if messages.len() != previous.messages.len() {
            return Ok(Err(Failure::Hidden));
        }
        if messages != previous.messages || previous.cursor != cursor || previous.cohort != cohort {
            return Ok(Err(Failure::Changed));
        }
    } else {
        messages.retain(|message| !crate::auth::login::js_trim(&message.prefix).is_empty());
    }
    Ok(Ok(Snapshot {
        group_id,
        cohort,
        cursor,
        messages,
    }))
}

fn id(row: &DbRow, column: &str) -> Result<i64, DbError> {
    row.get(column)
        .and_then(DbValue::as_i64)
        .filter(|id| (1..=MAX_ID).contains(id))
        .ok_or(DbError::SchemaNotReady)
}

fn required_text(row: &DbRow, column: &str) -> Result<String, DbError> {
    row.get(column)
        .and_then(DbValue::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or(DbError::SchemaNotReady)
}

fn source(row: &DbRow, remaining: &mut usize) -> Result<Source, DbError> {
    let content = match row.get("CONTENT") {
        Some(DbValue::String(content)) => content.as_str(),
        Some(DbValue::Null) => "",
        _ => return Err(DbError::SchemaNotReady),
    };
    if content.len() > SOURCE_LIMIT || content.len() > *remaining {
        return Err(DbError::SchemaNotReady);
    }
    *remaining -= content.len();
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
