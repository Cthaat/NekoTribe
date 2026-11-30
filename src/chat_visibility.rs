use crate::{
    auth::session_repository::row_number,
    chat_thread::{effective_join_verified, offset_minutes, CHANNEL_SCOPE},
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        value::DbValue,
    },
    direct_history::query,
};

const SHAPE: &str = "SELECT
  CASE WHEN USER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA') THEN 1 ELSE 0 END AS owner_ok,
  (SELECT COUNT(*) FROM user_tables WHERE table_name='N_CHAT_MESSAGES' AND temporary='N') AS messages,
  (SELECT COUNT(*) FROM user_tab_cols
    WHERE table_name='N_CHAT_MESSAGES' AND column_name='THREAD_ROOT_ID') AS thread_column,
  (SELECT COUNT(*) FROM user_tab_cols WHERE table_name='N_CHAT_MESSAGES'
     AND column_name='THREAD_ROOT_ID' AND data_type='NUMBER' AND data_precision=19
     AND data_scale=0 AND nullable='Y' AND hidden_column='NO' AND virtual_column='NO') AS thread_shape,
  (SELECT COUNT(*) FROM user_tables WHERE table_name='N_SCHEMA_MIGRATIONS' AND temporary='N') AS ledger,
  (SELECT COUNT(*) FROM user_objects WHERE object_name='N_SCHEMA_MIGRATIONS') AS ledger_alias,
  (SELECT COUNT(*) FROM all_synonyms
    WHERE owner='PUBLIC' AND synonym_name='N_SCHEMA_MIGRATIONS') AS public_alias
FROM dual";

pub(crate) struct Visibility {
    installed: bool,
    delta: Option<i64>,
}

impl Visibility {
    pub(crate) fn load(conn: &oracle::Connection) -> Result<Self, DbError> {
        let rows = query(conn, SHAPE, BindMap::new())?;
        let row = rows.first().ok_or(DbError::SchemaNotReady)?;
        let num = |field| row_number(row, field);
        if num("OWNER_OK") != 1 || num("MESSAGES") != 1 {
            return Err(DbError::SchemaNotReady);
        }
        let installed = match (num("THREAD_COLUMN"), num("THREAD_SHAPE")) {
            (1, 1) => true,
            (0, 0) => {
                if num("LEDGER") == 1 {
                    let claimed = query(
                        conn,
                        "SELECT step_id FROM n_schema_migrations
                       WHERE step_id IN ('b22-chat-thread-root','b22-chat-thread-roster')",
                        BindMap::new(),
                    )?;
                    if !claimed.is_empty() {
                        return Err(DbError::SchemaNotReady);
                    }
                } else if num("LEDGER_ALIAS") != 0 || num("PUBLIC_ALIAS") != 0 {
                    return Err(DbError::SchemaNotReady);
                }
                false
            }
            _ => return Err(DbError::SchemaNotReady),
        };
        let delta = installed.then(grant_delta).flatten();
        Ok(Self { installed, delta })
    }

    pub(crate) fn installed(&self) -> bool {
        self.installed
    }

    pub(crate) fn grant_proven(&self) -> bool {
        self.delta.is_some()
    }

    fn readable(&self, alias: &str) -> String {
        if self.delta.is_none() {
            return "1=0".into();
        }
        format!(
            "EXISTS (SELECT 1 FROM readable vr WHERE vr.message_id={alias}.message_id
            AND vr.channel_id={alias}.channel_id AND vr.group_id={alias}.group_id)"
        )
    }

    fn ordinary(alias: &str) -> String {
        format!(
            "({alias}.thread_root_id IS NULL AND NOT EXISTS (
             SELECT 1 FROM n_chat_messages ch WHERE ch.thread_root_id={alias}.message_id
               AND ch.channel_id={alias}.channel_id AND ch.group_id={alias}.group_id
            ))"
        )
    }

    fn children(&self, alias: &str) -> String {
        format!("({} OR {})", Self::ordinary(alias), self.readable(alias))
    }

    fn quote(&self) -> String {
        if self.delta.is_some() {
            return self.readable("rm");
        }
        Self::ordinary("rm")
    }

    fn tombstone(&self) -> String {
        if self.delta.is_none() {
            return Self::ordinary("m");
        }
        "EXISTS (SELECT 1 FROM eligible_messages e WHERE e.message_id=m.message_id
          AND (e.thread_root_id IS NULL OR EXISTS (SELECT 1 FROM readable r
            WHERE r.message_id=e.thread_root_id AND r.thread_root_id IS NULL
              AND r.channel_id=e.channel_id AND r.group_id=e.group_id)))"
            .into()
    }

    pub(crate) fn query(
        &self,
        conn: &oracle::Connection,
        sql: &str,
        mut binds: BindMap,
        viewer: i64,
        channel: Option<i64>,
    ) -> Result<Vec<DbRow>, DbError> {
        if !self.installed {
            return query(conn, sql, binds);
        }
        let mut statement = sql
            .replace("/* child:m */", &format!(" AND {}", self.children("m")))
            .replace("/* child:lm */", &format!(" AND {}", self.children("lm")))
            .replace(
                "/* quote */",
                &format!(" AND rm.group_id=m.group_id AND {}", self.quote()),
            )
            .replace("/* exact */", &format!(" AND {}", self.readable("m")))
            .replace("/* tombstone */", &format!(" AND {}", self.tombstone()));
        if statement.contains("/* last read */") {
            statement = statement.replace("r.last_read_message_id /* last read */", &format!(
                "(SELECT m.message_id FROM n_chat_messages m
                  WHERE m.channel_id=r.channel_id AND m.message_id=r.last_read_message_id AND m.is_deleted=0 AND {}) AS last_read_message_id",
                self.children("m")
            ));
        }
        if statement.contains("/* latest */") {
            statement = statement.replace("c.last_message_id /* latest */", &format!(
                "(SELECT MAX(m.message_id) FROM n_chat_messages m
                  WHERE m.channel_id=c.channel_id AND m.group_id=c.group_id AND m.is_deleted=0 AND {})",
                self.children("m")
            ));
        }
        if statement.contains("/* thread fields */") {
            let fields = match self.delta {
                Some(_) => {
                    ", m.thread_root_id,
                  CASE WHEN m.thread_root_id IS NULL THEN
                    (SELECT COUNT(*) FROM readable tc WHERE tc.thread_root_id=m.message_id
                     AND tc.channel_id=m.channel_id AND tc.group_id=m.group_id)
                  ELSE 0 END AS thread_reply_count"
                }
                None => ", m.thread_root_id, 0 AS thread_reply_count",
            };
            statement = statement.replace("/* thread fields */", fields);
        }
        if let Some(delta) = self.delta {
            if statement.contains("FROM readable ") || statement.contains("FROM eligible_messages ")
            {
                let scope = CHANNEL_SCOPE
                    .replace(":viewer_id", ":thread_viewer")
                    .replace(":channel_id", ":thread_channel");
                statement = if let Some(tail) = statement.strip_prefix("WITH ") {
                    format!("{scope}, {tail}")
                } else {
                    format!("{scope} {statement}")
                };
                binds.extend([
                    ("thread_viewer".into(), DbValue::I64(viewer)),
                    (
                        "thread_channel".into(),
                        channel.map_or(DbValue::Null, DbValue::I64),
                    ),
                    ("membership_delta".into(), DbValue::I64(delta)),
                ]);
            }
        }
        query(conn, &statement, binds)
    }
}

pub(crate) fn candidate_enabled() -> bool {
    [
        "NEKOTRIBE_B22_THREAD_READ",
        "NEKOTRIBE_B22_MESSAGE_SEARCH",
        "NEKOTRIBE_B22_THREAD_WRITE",
        "NEKOTRIBE_B22_CALL_HISTORY",
        "NEKOTRIBE_B22_CALL_RECORD",
    ]
    .into_iter()
    .any(|key| std::env::var(key).as_deref() == Ok("1"))
}

fn grant_delta() -> Option<i64> {
    if !effective_join_verified() {
        return None;
    }
    let messages =
        offset_minutes(&std::env::var("NEKOTRIBE_B22_CHANNEL_MESSAGE_UTC_OFFSET").ok()?)?;
    let membership =
        offset_minutes(&std::env::var("NEKOTRIBE_B22_CHANNEL_MEMBERSHIP_UTC_OFFSET").ok()?)?;
    Some(messages - membership)
}
