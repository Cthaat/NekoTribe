// WebRTC 通话终态事实（Terminal Fact）的 Oracle 持久化、审批擦除与保留期清理模块。
// 职责：对 Redis 队列中的白名单终态 JSON 进行严格解码与不变量校验，并在显式 Oracle 事务内完成
//       幂等落库（`record`）、防重放审批删除（`erase_approved`）和 90 天窗口批量清理（`purge`）。
// 不变量：先锁定对应私聊会话行再判断 90 天时间窗、防重放抑制表与已落库记录；仅在确认落库或合法排除后返回 `Ok(())` 供上层 ACK。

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
/// 通话终态白名单模型（恰好 9 个字段，禁止未知字段），由 `durable.lua` 原子生成并经 `consume` 落库。
/// `conversation_id`/`caller_id`/`callee_id` 采用十进制字符串避免经 Lua 双精度浮点或 JSON 时丢失整数精度。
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

/// 将十进制字符串 ID 校验并解析为正整数，要求无前导零/额外空白且位于 `1..=MAX_SOCKET_ID`。
fn safe_id(raw: &str) -> Result<i64, DbError> {
    raw.parse::<i64>()
        .ok()
        .filter(|value| (1..=MAX_SOCKET_ID as i64).contains(value) && value.to_string() == raw)
        .ok_or(DbError::SchemaNotReady)
}

/// 将非负毫秒时间戳格式化为 Oracle `TO_TIMESTAMP` 可解析的微秒级 UTC RFC3339 字符串（限定公元 1..=9999 年）。
fn format_time(ms: i64) -> Result<DbValue, DbError> {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .filter(|at| ms >= 0 && (1..=9999).contains(&at.year()))
        .map(|at| DbValue::String(at.to_rfc3339_opts(SecondsFormat::Micros, true)))
        .ok_or(DbError::SchemaNotReady)
}

impl Terminal {
    /// 从 Redis 原始字节解码终态事实：限制长度 <= 1024 字节且 JSON 顶层恰好 9 个键，随后执行全量业务校验。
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

    /// 校验终态事实的核心不变量：UUID 规范、主被叫非同人、模式合法、时间单调性、结果与接听时间配对，以及所有绑定参数可安全转换。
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
        // 未接通终态（declined/canceled/missed）不得携带 answered_at；已接通终态（completed/disconnected）必须携带 answered_at。
        match (self.outcome.as_str(), self.answered_at) {
            ("declined" | "canceled" | "missed", None)
            | ("completed" | "disconnected", Some(_)) => {}
            _ => return Err(DbError::SchemaNotReady),
        }
        self.binds()?;
        Ok(())
    }

    /// 返回终态记录对应的规范 `call_id`。
    pub fn call_id(&self) -> &str {
        &self.call_id
    }

    /// 返回通话结束时刻的毫秒时间戳，供 `durable::persist` 与 Redis `pending` ZSET 分值交叉比对。
    pub(crate) fn ended_at_ms(&self) -> i64 {
        self.ended_at
    }

    /// 将终态事实的全部 9 个字段转换为 Oracle 命名绑定参数集合。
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

    /// 构造仅包含 `call_id` 的主键绑定参数。
    fn key(&self) -> BindMap {
        BindMap::from([("call_id".into(), DbValue::String(self.call_id.clone()))])
    }

    /// 构造包含 `call_id` 与格式化 `ended_at` 的绑定参数，用于防重放抑制表查询与插入。
    fn timed_key(&self) -> Result<BindMap, DbError> {
        let mut key = self.key();
        key.insert("ended_at".into(), format_time(self.ended_at)?);
        Ok(key)
    }
}

/// 私聊会话行级排他锁查询：串行化同会话的通话落库、审批擦除与会话软删除操作。
const LOCK: &str = "SELECT user_low_id,user_high_id,is_deleted
FROM n_direct_conversations WHERE conversation_id=:conversation_id FOR UPDATE";
/// Oracle `TO_TIMESTAMP` / `TO_CHAR` 使用的微秒级 UTC ISO-8601 格式掩码。
const TS: &str = r#"YYYY-MM-DD"T"HH24:MI:SS.FF6"Z""#;

/// 锁定并校验终态所属私聊会话：
/// - 会话不存在或 `is_deleted=1` 时返回 `Ok(false)`（允许落库跳过并安全 ACK）；
/// - 会话存在且未删除、且 `(user_low_id, user_high_id)` 精确匹配通话双方时返回 `Ok(true)`；
/// - 成员对不一致或列值异常时返回错误阻断写入。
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
/// 基于 Oracle 当前 UTC 时钟校验 `ended_at` 相对 90 天保留窗口的位置：
/// - `0`（窗口内）返回 `Ok(true)`；
/// - `-1`（已超过 90 天）返回 `Ok(false)` 表示无需落库可直接跳过；
/// - `1`（晚于 Oracle 当前时钟，可能由节点时钟微差引起）返回错误以便保留在队列中延迟重试。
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
/// 检查该 `call_id` 是否已被登记在防重放抑制表（`n_call_replay_suppression`）中。
/// 仅当 `reject_until` 与 `ended_at + 90 天` 完全一致时返回 `Ok(true)`；存在冲突标记时报错拒绝 ACK。
fn suppressed(db: &oracle::Connection, fact: &Terminal) -> Result<bool, DbError> {
    let sql = format!(
        "SELECT CASE WHEN reject_until=TO_TIMESTAMP(:ended_at,'{TS}')+INTERVAL '90' DAY
                    THEN 1 ELSE 0 END AS matches
        FROM n_call_replay_suppression WHERE call_id=:call_id"
    );
    matching_row(db, &sql, fact.timed_key()?)
}

/// 幂等重试检查：查询 `n_call_history` 中同 `call_id` 的既有行是否与当前终态的全部 9 个字段完全一致。
/// 若不存在返回 `Ok(false)`，完全一致返回 `Ok(true)`，存在任意字段差异则报错阻断。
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

/// 执行单键比对查询的通用判定：0 行返回 `Ok(false)`，唯一行且 `MATCHES=1` 返回 `Ok(true)`，否则报错。
fn matching_row(db: &oracle::Connection, sql: &str, binds: BindMap) -> Result<bool, DbError> {
    let rows = query(db, sql, binds)?;
    match rows.as_slice() {
        [] => Ok(false),
        [row] if row.get("MATCHES").and_then(DbValue::as_i64) == Some(1) => Ok(true),
        _ => Err(DbError::SchemaNotReady),
    }
}

/// 执行预期恰好影响 1 行的写语句，影响行数非 1 时视为状态异常并触发事务回滚。
fn one(tx: &OracleTx<'_>, sql: &str, binds: BindMap) -> Result<(), DbError> {
    if tx.execute(sql, binds)?.rows_affected != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

/// 统一事务收口：业务逻辑成功时提交事务，否则回滚并返回原错误。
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
/// 将单条通话终态事实幂等持久化至 `n_call_history`。
/// 事务内依次校验 schema catalog、锁会话、90 天窗口、防重放抑制及已落库同值匹配，
/// 满足合法排除或已落库条件时直接提交空事务以放行上层 Redis ACK。
pub fn record(db: &oracle::Connection, catalog: &Value, fact: &Terminal) -> Result<(), DbError> {
    fact.validate()?;
    let tx = OracleTx::new(db);
    let result = (|| {
        readiness::check_b22_catalog(db, catalog)?;
        // 会话已删、超出 90 天保留窗、已被审批抑制或已存在完全一致的历史行，均无需重复插入且可安全 ACK。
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
/// 已审批合规擦除操作：在锁定有效会话后删除目标通话历史，并在该通话仍处于 90 天窗口内时
/// 写入 `n_call_replay_suppression` 抑制记录，防止 Redis 待落库队列重放导致记录复活。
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
        // 仍在 90 天窗口内且尚未登记抑制标记时，先插入 `reject_until = ended_at + 90d` 防止异步重放。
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

/// 定期数据保留清理：以单次 Oracle UTC 时间快照为基准，按 `(时间列, call_id)` 有序分批（每表每次最多 1000 行）
/// 删除超出 90 天的通话历史以及已过期的防重放抑制记录，控制单事务锁定范围。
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
        // 两张表共享同一 `now_utc` 基准：历史表清理 90 天前结束的记录，抑制表清理已过期的 `reject_until`。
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
