use super::protocol::uuid;
use crate::{
    auth::readiness,
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    notification_websocket::MAX_SOCKET_ID,
};
use chrono::{DateTime, Datelike, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::Value;

/// Redis's durable queue holds only this whitelisted terminal fact. Decimal
/// strings keep the identifiers exact when events cross Redis Lua and JSON.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Terminal {
    call_id: String,
    conversation_id: String,
    caller_id: String,
    callee_id: String,
    mode: String,
    outcome: String,
    invited_at: i64,
    answered_at: Option<i64>,
    ended_at: i64,
}

fn safe_id(raw: &str) -> Result<i64, DbError> {
    raw.parse::<i64>()
        .ok()
        .filter(|value| (1..=MAX_SOCKET_ID as i64).contains(value) && value.to_string() == raw)
        .ok_or(DbError::SchemaNotReady)
}

fn format_time(ms: i64) -> Result<DbValue, DbError> {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .filter(|at| ms >= 0 && (1..=9999).contains(&at.year()))
        .map(|at| DbValue::String(at.to_rfc3339_opts(SecondsFormat::Micros, true)))
        .ok_or(DbError::SchemaNotReady)
}

impl Terminal {
    pub fn decode(raw: &[u8]) -> Result<Self, DbError> {
        if raw.len() > 1024 {
            return Err(DbError::SchemaNotReady);
        }
        let decoded: Value = serde_json::from_slice(raw).map_err(|_| DbError::SchemaNotReady)?;
        if !decoded.as_object().is_some_and(|value| value.len() == 9) {
            return Err(DbError::SchemaNotReady);
        }
        let fact: Self = serde_json::from_value(decoded).map_err(|_| DbError::SchemaNotReady)?;
        fact.validate()?;
        Ok(fact)
    }

    fn validate(&self) -> Result<(), DbError> {
        if !uuid(&self.call_id)
            || self.caller_id == self.callee_id
            || !matches!(self.mode.as_str(), "voice" | "video")
            || self.invited_at > self.ended_at
            || self
                .answered_at
                .is_some_and(|at| at < self.invited_at || at > self.ended_at)
        {
            return Err(DbError::SchemaNotReady);
        }
        match (self.outcome.as_str(), self.answered_at) {
            ("declined" | "canceled" | "missed", None)
            | ("completed" | "disconnected", Some(_)) => {}
            _ => return Err(DbError::SchemaNotReady),
        }
        self.binds()?;
        Ok(())
    }

    pub fn call_id(&self) -> &str {
        &self.call_id
    }

    pub(crate) fn ended_at_ms(&self) -> i64 {
        self.ended_at
    }

    fn binds(&self) -> Result<BindMap, DbError> {
        Ok(BindMap::from([
            ("call_id".into(), DbValue::String(self.call_id.clone())),
            (
                "conversation_id".into(),
                DbValue::I64(safe_id(&self.conversation_id)?),
            ),
            ("caller_id".into(), DbValue::I64(safe_id(&self.caller_id)?)),
            ("callee_id".into(), DbValue::I64(safe_id(&self.callee_id)?)),
            ("mode".into(), DbValue::String(self.mode.clone())),
            ("outcome".into(), DbValue::String(self.outcome.clone())),
            ("invited_at".into(), format_time(self.invited_at)?),
            (
                "answered_at".into(),
                self.answered_at
                    .map(format_time)
                    .transpose()?
                    .unwrap_or(DbValue::Null),
            ),
            ("ended_at".into(), format_time(self.ended_at)?),
        ]))
    }

    fn key(&self) -> BindMap {
        BindMap::from([("call_id".into(), DbValue::String(self.call_id.clone()))])
    }

    fn timed_key(&self) -> Result<BindMap, DbError> {
        let mut key = self.key();
        key.insert("ended_at".into(), format_time(self.ended_at)?);
        Ok(key)
    }
}

const LOCK: &str = "SELECT user_low_id,user_high_id,is_deleted
FROM n_direct_conversations WHERE conversation_id=:conversation_id FOR UPDATE";
const TS: &str = r#"YYYY-MM-DD"T"HH24:MI:SS.FF6"Z""#;

fn lock(db: &oracle::Connection, fact: &Terminal) -> Result<bool, DbError> {
    let rows = query(
        db,
        LOCK,
        BindMap::from([(
            "conversation_id".into(),
            DbValue::I64(safe_id(&fact.conversation_id)?),
        )]),
    )?;
    let Some(row) = rows.first() else {
        // Deleted conversation identities are never reused.
        return Ok(false);
    };
    let a = safe_id(&fact.caller_id)?;
    let b = safe_id(&fact.callee_id)?;
    if rows.len() != 1
        || row.get("USER_LOW_ID").and_then(DbValue::as_i64) != Some(a.min(b))
        || row.get("USER_HIGH_ID").and_then(DbValue::as_i64) != Some(a.max(b))
    {
        return Err(DbError::SchemaNotReady);
    }
    match row.get("IS_DELETED").and_then(DbValue::as_i64) {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(DbError::SchemaNotReady),
    }
}

// Compare using Oracle UTC after acquiring the conversation lock. A Redis
// fact from the future is deferred without changing its event timestamp.
fn within_window(db: &oracle::Connection, fact: &Terminal) -> Result<bool, DbError> {
    let sql = format!(
        "WITH clock AS (SELECT SYS_EXTRACT_UTC(SYSTIMESTAMP) AS now_utc,
            TO_TIMESTAMP(:ended_at,'{TS}') AS ended FROM dual)
        SELECT CASE WHEN ended>now_utc THEN 1
                    WHEN ended<=now_utc-INTERVAL '90' DAY THEN -1
                    ELSE 0 END AS window_state FROM clock"
    );
    let rows = query(
        db,
        &sql,
        BindMap::from([("ended_at".into(), format_time(fact.ended_at)?)]),
    )?;
    match rows
        .first()
        .and_then(|row| row.get("WINDOW_STATE"))
        .and_then(DbValue::as_i64)
    {
        Some(0) => Ok(true),
        Some(-1) => Ok(false),
        _ => Err(DbError::SchemaNotReady),
    }
}

// A matching suppression is evidence for ACK; a conflicting mark is not.
fn suppressed(db: &oracle::Connection, fact: &Terminal) -> Result<bool, DbError> {
    let sql = format!(
        "SELECT CASE WHEN reject_until=TO_TIMESTAMP(:ended_at,'{TS}')+INTERVAL '90' DAY
                    THEN 1 ELSE 0 END AS matches
        FROM n_call_replay_suppression WHERE call_id=:call_id"
    );
    matching_row(db, &sql, fact.timed_key()?)
}

fn same_history(db: &oracle::Connection, fact: &Terminal) -> Result<bool, DbError> {
    let sql = format!(
        "SELECT CASE WHEN conversation_id=:conversation_id AND caller_id=:caller_id
           AND callee_id=:callee_id AND mode=:mode AND outcome=:outcome
           AND invited_at=TO_TIMESTAMP(:invited_at,'{TS}')
           AND (answered_at=TO_TIMESTAMP(:answered_at,'{TS}')
                OR (answered_at IS NULL AND :answered_at IS NULL))
           AND ended_at=TO_TIMESTAMP(:ended_at,'{TS}')
          THEN 1 ELSE 0 END AS matches
        FROM n_call_history WHERE call_id=:call_id"
    );
    matching_row(db, &sql, fact.binds()?)
}

fn matching_row(db: &oracle::Connection, sql: &str, binds: BindMap) -> Result<bool, DbError> {
    let rows = query(db, sql, binds)?;
    match rows.as_slice() {
        [] => Ok(false),
        [row] if row.get("MATCHES").and_then(DbValue::as_i64) == Some(1) => Ok(true),
        _ => Err(DbError::SchemaNotReady),
    }
}

fn one(tx: &OracleTx<'_>, sql: &str, binds: BindMap) -> Result<(), DbError> {
    if tx.execute(sql, binds)?.rows_affected != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

fn finish(tx: &OracleTx<'_>, result: Result<(), DbError>) -> Result<(), DbError> {
    match result {
        Ok(()) => tx.commit(),
        Err(error) => {
            let _ = tx.rollback();
            Err(error)
        }
    }
}

/// Only successful return permits ACK. A commit error leaves the fact
/// pending; the next attempt compares all nine values or verified exclusion.
pub fn record(db: &oracle::Connection, catalog: &Value, fact: &Terminal) -> Result<(), DbError> {
    fact.validate()?;
    let tx = OracleTx::new(db);
    let result = (|| {
        readiness::check_b22_catalog(db, catalog)?;
        if !lock(db, fact)?
            || !within_window(db, fact)?
            || suppressed(db, fact)?
            || same_history(db, fact)?
        {
            return Ok(());
        }
        let sql = format!(
            "INSERT INTO n_call_history (
              call_id,conversation_id,caller_id,callee_id,mode,outcome,invited_at,answered_at,ended_at
            ) VALUES (
              :call_id,:conversation_id,:caller_id,:callee_id,:mode,:outcome,
              TO_TIMESTAMP(:invited_at,'{TS}'),TO_TIMESTAMP(:answered_at,'{TS}'),TO_TIMESTAMP(:ended_at,'{TS}')
            )"
        );
        one(&tx, &sql, fact.binds()?)
    })();
    finish(&tx, result)
}

/// Repository operation for an already approved management workflow. The
/// caller must supply its independently verified original terminal fact.
/// The application exposes no new HTTP endpoint or operator permission.
pub fn erase_approved(
    db: &oracle::Connection,
    catalog: &Value,
    fact: &Terminal,
) -> Result<(), DbError> {
    fact.validate()?;
    let tx = OracleTx::new(db);
    let result = (|| {
        readiness::check_b22_catalog(db, catalog)?;
        if !lock(db, fact)? {
            return Err(DbError::SchemaNotReady);
        }
        let current = within_window(db, fact)?;
        let exists = same_history(db, fact)?;
        if current && !suppressed(db, fact)? {
            let sql = format!(
                "INSERT INTO n_call_replay_suppression(call_id,reject_until)
                 VALUES (:call_id,TO_TIMESTAMP(:ended_at,'{TS}')+INTERVAL '90' DAY)"
            );
            one(&tx, &sql, fact.timed_key()?)?;
        }
        if exists {
            one(
                &tx,
                "DELETE FROM n_call_history WHERE call_id=:call_id",
                fact.key(),
            )?;
        }
        Ok(())
    })();
    finish(&tx, result)
}

pub fn purge(db: &oracle::Connection, catalog: &Value) -> Result<(), DbError> {
    let tx = OracleTx::new(db);
    let result = (|| {
        readiness::check_b22_catalog(db, catalog)?;
        let stamp = query(
            db,
            &format!("SELECT TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP),'{TS}') AS now_utc FROM dual"),
            BindMap::new(),
        )?
        .into_iter()
        .next()
        .and_then(|mut row| row.remove("NOW_UTC"))
        .ok_or(DbError::SchemaNotReady)?;
        for (table, column, window) in [
            ("n_call_history", "ended_at", "-INTERVAL '90' DAY"),
            ("n_call_replay_suppression", "reject_until", ""),
        ] {
            let cutoff = format!("TO_TIMESTAMP(:now_utc,'{TS}'){window}");
            let sql = format!(
                "DELETE FROM {table} WHERE {column}<={cutoff} AND ROWID IN (
                    SELECT rid FROM (SELECT ROWID AS rid FROM {table}
                      WHERE {column}<={cutoff} ORDER BY {column},call_id) WHERE ROWNUM<=1000
                )"
            );
            tx.execute(&sql, BindMap::from([("now_utc".into(), stamp.clone())]))?;
        }
        Ok(())
    })();
    finish(&tx, result)
}
