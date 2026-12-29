use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{
        readiness,
        session_repository::{row_number, row_text},
    },
    b31::{
        async_exports::{build_payload, export_unavailable, ExportJobSummary, ExportStatus, EXPORT_TTL_SECONDS},
        lists_threads::{MAX_LISTS_PER_USER, MAX_MEMBERS_PER_LIST, MAX_THREAD_POSTS},
        push_prefs::{
            parse_hh_mm_minutes, resolve_iana_timezone, NotificationPrefsPatch,
            PushSubscriptionInput, PushSubscriptionRecord, MAX_PUSH_SUBSCRIPTIONS_PER_USER,
        },
    },
    db::{
        oracle::{bind_refs, bind_values, BindMap, DbError},
        row::{oracle_row_to_db_row, DbRow},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::errors::ApiError,
    users::account_resources::{AccountExport, ResourceQuery},
};

#[derive(Debug, Clone)]
pub enum B31OracleOp {
    ListPushSubs { user: u64 },
    UpsertPushSub {
        user: u64,
        input: PushSubscriptionInput,
        fallback_ua: String,
    },
    DeletePushSub { user: u64, id: String },
    GetNotifPrefs { user: u64 },
    PatchNotifPrefs {
        user: u64,
        patch: NotificationPrefsPatch,
    },
    CreateThread {
        user: u64,
        items: Vec<Value>,
        visibility: String,
    },
    GetThread { viewer: u64, post_id: u64 },
    OwnedLists { user: u64 },
    CreateList {
        user: u64,
        name: String,
        description: Option<String>,
        visibility: Option<String>,
    },
    GetList { viewer: u64, list_id: u64 },
    PatchList {
        user: u64,
        list_id: u64,
        name: Option<String>,
        description: Option<String>,
        visibility: Option<String>,
    },
    DeleteList { user: u64, list_id: u64 },
    AddListMember {
        user: u64,
        list_id: u64,
        target_id: u64,
    },
    RemoveListMember {
        user: u64,
        list_id: u64,
        target_id: u64,
    },
    ListTimeline { viewer: u64, list_id: u64, paged: bool, before: String },
    CreateExport { user: u64, format: String },
    GetExport { user: u64, job_id: String },
    DownloadExport { user: u64, job_id: String },
}

#[derive(Debug)]
pub enum B31OracleOutcome {
    Fallback,
    Json(Result<Value, ApiError>),
    Binary(Result<(String, Vec<u8>), ApiError>),
}

fn ts_str(row: &DbRow, col: &str) -> String {
    match row.get(col) {
        Some(DbValue::TimestampString(s)) => s.clone(),
        Some(DbValue::String(s)) => s.clone(),
        _ => String::new(),
    }
}

fn map_list(row: &DbRow) -> Value {
    json!({
        "id": row_number(row, "LIST_ID"),
        "ownerId": row_number(row, "OWNER_ID"),
        "name": row_text(row, "NAME"),
        "description": row_text(row, "DESCRIPTION"),
        "visibility": row_text(row, "VISIBILITY"),
        "memberCount": row_number(row, "MEMBER_COUNT"),
        "createdAt": ts_str(row, "CREATED_AT"),
        "updatedAt": ts_str(row, "UPDATED_AT"),
    })
}

const LIST_TIMELINE_SQL: &str = "WITH candidates AS (
  SELECT p.post_id, p.author_id, p.thread_id, p.thread_position, p.visibility,
         p.created_at, 'thread' AS post_source, '1' AS source_rank
  FROM n_post_threads p
  JOIN n_user_list_members m ON m.member_user_id = p.author_id AND m.list_id = :list_id
  WHERE p.is_deleted = 0 AND (p.visibility = 'public' OR p.author_id = :viewer_id OR
        (p.visibility = 'followers' AND EXISTS (
          SELECT 1 FROM n_user_follows f WHERE f.follower_id = :viewer_id
            AND f.following_id = p.author_id AND f.status = 'active'
        )))
  UNION ALL
  SELECT np.post_id, np.author_id, np.post_id, 1, np.visibility,
         np.created_at, 'post', '0'
  FROM n_posts np
  JOIN n_user_list_members m ON m.member_user_id = np.author_id AND m.list_id = :list_id
  WHERE np.is_deleted = 0 AND fn_can_view_post(:viewer_id, np.post_id) = 1
    AND (np.visibility IN ('public','private','followers')
         OR (:paged = 1 AND np.visibility = 'mentioned'))
), eligible_entries AS (
  SELECT c.*, TO_CHAR(CAST(c.created_at AS TIMESTAMP(9)), 'YYYYMMDDHH24MISSFF9')
         || c.source_rank || TO_CHAR(c.post_id, 'FM0000000000000000000') AS sort_key
  FROM candidates c
  JOIN n_users u ON u.user_id = c.author_id
  JOIN n_user_lists l ON l.list_id = :list_id
  WHERE (l.visibility = 'public' OR l.owner_id = :viewer_id)
    AND u.is_active = 1 AND u.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = :viewer_id AND b.target_user_id = u.user_id)
         OR (b.user_id = u.user_id AND b.target_user_id = :viewer_id)
    )
), page_rows AS (
  SELECT * FROM eligible_entries WHERE sort_key < :before_key
  ORDER BY sort_key DESC FETCH FIRST 51 ROWS ONLY
)
SELECT x.post_id, x.author_id, x.thread_id, x.thread_position,
       NVL(t.content, n.content) AS content, x.visibility, x.created_at, x.post_source, x.sort_key
FROM page_rows x
LEFT JOIN n_post_threads t ON x.post_source = 'thread' AND t.post_id = x.post_id
LEFT JOIN n_posts n ON x.post_source = 'post' AND n.post_id = x.post_id
ORDER BY x.sort_key DESC";
const VISIBLE_THREAD_SQL: &str = "SELECT p.post_id, p.author_id, p.thread_id, p.thread_position, p.content,
       p.visibility, p.created_at
FROM n_post_threads a
JOIN n_post_threads p ON p.thread_id = a.thread_id AND p.author_id = a.author_id
JOIN n_users u ON u.user_id = p.author_id
WHERE a.post_id = :post_id AND a.is_deleted = 0 AND p.is_deleted = 0
    AND u.is_active = 1 AND u.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = :viewer_id AND b.target_user_id = u.user_id)
         OR (b.user_id = u.user_id AND b.target_user_id = :viewer_id)
    )
    AND (p.visibility = 'public' OR p.author_id = :viewer_id OR
        (p.visibility = 'followers' AND EXISTS (
          SELECT 1 FROM n_user_follows f WHERE f.follower_id = :viewer_id
            AND f.following_id = p.author_id AND f.status = 'active'
        )))
ORDER BY p.thread_position ASC";

fn timeline_page(list_id: u64, paged: bool, rows: &[DbRow]) -> Result<Value, ApiError> {
    let mut items = Vec::new();
    let mut next = None;
    for row in rows.iter().take(50) {
        let key = row_text(row, "SORT_KEY");
        let source = row_text(row, "POST_SOURCE");
        if !super::lists_threads::valid_timeline_key(&key)
            || !matches!(source.as_str(), "post" | "thread")
        {
            return Err(super::unavailable());
        }
        let mut post = map_thread_post(row);
        post["source"] = Value::String(source);
        items.push(post);
        if items.len() == 50 && rows.len() > 50 {
            next = Some(format!("v1.{list_id}.{key}"));
        }
    }
    if paged {
        Ok(json!({ "items": items, "nextCursor": next }))
    } else {
        Ok(Value::Array(items))
    }
}

fn map_thread_post(row: &DbRow) -> Value {
    json!({
        "id": row_number(row, "POST_ID"),
        "authorId": row_number(row, "AUTHOR_ID"),
        "threadId": row_number(row, "THREAD_ID"),
        "threadPosition": row_number(row, "THREAD_POSITION"),
        "content": row_text(row, "CONTENT"),
        "visibility": row_text(row, "VISIBILITY"),
        "createdAt": ts_str(row, "CREATED_AT"),
    })
}

fn map_notif_prefs(row: &DbRow) -> Value {
    json!({
        "userId": row_number(row, "USER_ID"),
        "mentions": row_number(row, "MENTIONS") == 1,
        "replies": row_number(row, "REPLIES") == 1,
        "likes": row_number(row, "LIKES") == 1,
        "follows": row_number(row, "FOLLOWS") == 1,
        "directMessages": row_number(row, "DIRECT_MESSAGES") == 1,
        "groupEvents": row_number(row, "GROUP_EVENTS") == 1,
        "pushEnabled": row_number(row, "PUSH_ENABLED") == 1,
        "quietHoursEnabled": row_number(row, "QUIET_HOURS_ENABLED") == 1,
        "quietStart": row_text(row, "QUIET_START"),
        "quietEnd": row_text(row, "QUIET_END"),
        "timezone": row_text(row, "TIMEZONE"),
        "updatedAt": ts_str(row, "UPDATED_AT"),
    })
}

fn map_push_sub(row: &DbRow) -> Result<Value, ApiError> {
    let platform = match row.get("PLATFORM") {
        None | Some(DbValue::Null) => "web_push",
        Some(value) => value.as_str().ok_or_else(super::unavailable)?,
    };
    let record = PushSubscriptionRecord::public(
        row_text(row, "SUBSCRIPTION_ID"),
        u64::try_from(row_number(row, "USER_ID")).map_err(|_| super::unavailable())?,
        platform,
        &row_text(row, "ENDPOINT"),
        row_text(row, "USER_AGENT"),
        ts_str(row, "CREATED_AT"),
        ts_str(row, "UPDATED_AT"),
    )?;
    Ok(json!(record))
}

fn export_error_code(code: &str) -> Option<String> {
    (code == "EXPORT_FAILED").then(|| code.to_owned())
}

fn query_one(connection: &oracle::Connection, sql: &str, binds: &BindMap) -> Result<Option<DbRow>, ApiError> {
    let vals = bind_values(binds.clone());
    let refs = bind_refs(&vals);
    let mut rows = connection
        .query_named(sql, &refs)
        .map_err(|_| ApiError::server_error("db query"))?;
    match rows.next() {
        None => Ok(None),
        Some(raw) => {
            let row = oracle_row_to_db_row(&raw.map_err(|_| ApiError::server_error("db row"))?)
                .map_err(|_| ApiError::server_error("db map"))?;
            Ok(Some(row))
        }
    }
}

fn query_all(connection: &oracle::Connection, sql: &str, binds: &BindMap) -> Result<Vec<DbRow>, ApiError> {
    let vals = bind_values(binds.clone());
    let refs = bind_refs(&vals);
    let rows = connection
        .query_named(sql, &refs)
        .map_err(|_| ApiError::server_error("db query"))?;
    let mut out = Vec::new();
    for raw in rows {
        let row = oracle_row_to_db_row(&raw.map_err(|_| ApiError::server_error("db row"))?)
            .map_err(|_| ApiError::server_error("db map"))?;
        out.push(row);
    }
    Ok(out)
}

fn is_blocked_pair(connection: &oracle::Connection, a: i64, b: i64) -> Result<bool, ApiError> {
    let mut binds = BindMap::new();
    binds.insert("a".into(), DbValue::I64(a));
    binds.insert("b".into(), DbValue::I64(b));
    Ok(query_one(
        connection,
        "SELECT 1 AS hit FROM n_user_blocks WHERE (user_id = :a AND target_user_id = :b) OR (user_id = :b AND target_user_id = :a)",
        &binds,
    )?
    .is_some())
}

const SELECT_LIST_SQL: &str = "SELECT l.list_id, l.owner_id, l.name, l.description, l.visibility, l.created_at, l.updated_at, (SELECT COUNT(*) FROM n_user_list_members m WHERE m.list_id = l.list_id) AS member_count FROM n_user_lists l";

pub(crate) fn execute(
    connection: &oracle::Connection,
    op: B31OracleOp,
) -> Result<B31OracleOutcome, DbError> {
    let snapshot = match readiness::collect_b31_persistence_snapshot(connection) {
        Ok(s) => s,
        Err(_) => return Ok(B31OracleOutcome::Fallback),
    };
    if readiness::validate_feature_snapshot(&snapshot, "b31-persistence").is_err() {
        return Ok(B31OracleOutcome::Fallback);
    }
    if matches!(
        &op,
        B31OracleOp::ListPushSubs { .. } | B31OracleOp::UpsertPushSub { .. }
    ) && readiness::check_outbox(connection, "push-delivery").is_err()
    {
        return Ok(B31OracleOutcome::Fallback);
    }

    match op {
        B31OracleOp::DownloadExport { user, job_id } => {
            Ok(B31OracleOutcome::Binary(exec_download_export(&OracleTx::new(connection), user, &job_id)))
        }
        other => Ok(B31OracleOutcome::Json(exec_json(connection, other))),
    }
}

// Subscription rows cannot guard an account with no devices yet. Take the
// same owner lock for registrations and removals before inspecting devices.
fn with_push_owner(
    tx: &dyn Transaction,
    user: u64,
    operation: impl FnOnce() -> Result<Value, ApiError>,
) -> Result<Value, ApiError> {
    let result = (|| {
        let mut binds = BindMap::new();
        binds.insert("user_id".into(), DbValue::I64(user as i64));
        let rows = tx
            .query(
                "SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE WAIT 5",
                binds,
            )
            .map_err(|_| super::unavailable())?;
        if rows.len() != 1 {
            return Err(super::unavailable());
        }
        let receipt = operation()?;
        tx.commit().map_err(|_| super::unavailable())?;
        Ok(receipt)
    })();
    if result.is_err() {
        let _ = tx.rollback();
    }
    result
}

fn insert_push_endpoint(tx: &dyn Transaction, binds: BindMap) -> Result<(), ApiError> {
    let index = match binds.get("device_token") {
        Some(DbValue::String(_)) => "uq_push_device_token",
        _ => "uq_push_endpoint",
    };
    let sql = format!(
        "INSERT /*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_subscriptions, {index}) */
         INTO n_push_subscriptions (subscription_id, user_id, platform, endpoint, device_token,
            p256dh, auth_secret, user_agent, created_at, updated_at)
         VALUES (:subscription_id, :user_id, :platform, :endpoint, :device_token,
            :p256dh, :auth_secret, :user_agent, SYS_EXTRACT_UTC(SYSTIMESTAMP), SYS_EXTRACT_UTC(SYSTIMESTAMP))"
    );
    let inserted = tx.execute(&sql, binds).map_err(|_| super::unavailable())?;
    match inserted {
        1 => Ok(()),
        0 => Err(ApiError::unprocessable("请先解除原订阅，再重新登记")),
        _ => Err(super::unavailable()),
    }
}

fn upsert_push(
    tx: &dyn Transaction,
    user: u64,
    input: PushSubscriptionInput,
    fallback_ua: &str,
) -> Result<Value, ApiError> {
    let target = input.validate(fallback_ua)?;
    with_push_owner(tx, user, || {
        let owner = DbValue::I64(user as i64);
        let platform = DbValue::String(target.platform.into());
        let (column, value) = match (&target.endpoint, &target.device_token) {
            (Some(endpoint), None) => ("endpoint", endpoint),
            (None, Some(token)) => ("device_token", token),
            _ => return Err(super::unavailable()),
        };
        let find = BindMap::from([
            ("user_id".into(), owner.clone()),
            ("platform".into(), platform.clone()),
            (column.into(), DbValue::String(value.clone())),
        ]);
        let existing = tx.query(
            &format!("SELECT subscription_id FROM n_push_subscriptions WHERE user_id = :user_id AND platform = :platform AND {column} = :{column} FOR UPDATE"),
            find,
        ).map_err(|_| super::unavailable())?;
        let mut binds = BindMap::from([
            ("user_id".into(), owner.clone()),
            ("p256dh".into(), DbValue::String(target.keys.p256dh)),
            ("auth_secret".into(), DbValue::String(target.keys.auth)),
            (
                "user_agent".into(),
                if target.user_agent.is_empty() {
                    DbValue::Null
                } else {
                    DbValue::String(target.user_agent)
                },
            ),
        ]);
        let id = match existing.as_slice() {
            [row] => {
                let id = row_text(row, "SUBSCRIPTION_ID");
                binds.insert("subscription_id".into(), DbValue::String(id.clone()));
                let changed = tx.execute(
                    "UPDATE n_push_subscriptions SET p256dh = :p256dh, auth_secret = :auth_secret,
                     user_agent = COALESCE(:user_agent, user_agent), updated_at = SYS_EXTRACT_UTC(SYSTIMESTAMP)
                     WHERE subscription_id = :subscription_id AND user_id = :user_id",
                    binds,
                ).map_err(|_| super::unavailable())?;
                if changed != 1 {
                    return Err(super::unavailable());
                }
                id
            }
            [] => {
                let counts = tx
                    .query(
                        "SELECT COUNT(*) AS cnt FROM n_push_subscriptions WHERE user_id = :user_id",
                        BindMap::from([("user_id".into(), owner.clone())]),
                    )
                    .map_err(|_| super::unavailable())?;
                let [count] = counts.as_slice() else {
                    return Err(super::unavailable());
                };
                let count = count
                    .get("CNT")
                    .and_then(DbValue::as_i64)
                    .filter(|n| *n >= 0)
                    .ok_or_else(super::unavailable)?;
                if count >= MAX_PUSH_SUBSCRIPTIONS_PER_USER as i64 {
                    return Err(ApiError::unprocessable("单个用户最多绑定 10 个 Push 订阅"));
                }
                let id = Uuid::new_v4().simple().to_string();
                let endpoint = target.endpoint.unwrap_or_else(|| format!("native:{id}"));
                binds.extend([
                    ("subscription_id".into(), DbValue::String(id.clone())),
                    ("platform".into(), platform),
                    ("endpoint".into(), DbValue::String(endpoint)),
                    (
                        "device_token".into(),
                        DbValue::from_option_string(target.device_token),
                    ),
                ]);
                insert_push_endpoint(tx, binds)?;
                id
            }
            _ => return Err(super::unavailable()),
        };
        let saved = tx.query(
            "SELECT subscription_id, user_id, platform, endpoint, user_agent, created_at, updated_at
             FROM n_push_subscriptions WHERE subscription_id = :subscription_id AND user_id = :user_id",
            BindMap::from([("subscription_id".into(), DbValue::String(id)), ("user_id".into(), owner)]),
        ).map_err(|_| super::unavailable())?;
        let [row] = saved.as_slice() else {
            return Err(super::unavailable());
        };
        map_push_sub(row)
    })
}

fn delete_push_subscription(
    tx: &dyn Transaction,
    user: u64,
    id: String,
) -> Result<Value, ApiError> {
    with_push_owner(tx, user, || {
        let mut binds = BindMap::new();
        binds.insert("id".into(), DbValue::String(id.clone()));
        binds.insert("user_id".into(), DbValue::I64(user as i64));
        let removed = tx.execute(
            "DELETE FROM n_push_subscriptions WHERE subscription_id = :id AND user_id = :user_id",
            binds,
        ).map_err(|_| ApiError::server_error("delete"))?;
        match removed {
            0 => Err(ApiError::not_found("Push 订阅不存在")),
            1 => Ok(json!({ "deleted": true, "id": id })),
            _ => Err(super::unavailable()),
        }
    })
}

fn exec_json(connection: &oracle::Connection, op: B31OracleOp) -> Result<Value, ApiError> {
    match op {
        B31OracleOp::ListPushSubs { user } => {
            let mut b = BindMap::new();
            b.insert("user_id".into(), DbValue::I64(user as i64));
            let rows = query_all(
                connection,
                "SELECT subscription_id, user_id, platform, endpoint, user_agent, created_at, updated_at FROM n_push_subscriptions WHERE user_id = :user_id ORDER BY created_at ASC",
                &b,
            )?;
            rows.iter()
                .map(map_push_sub)
                .collect::<Result<Vec<_>, _>>()
                .map(Value::Array)
        }
        B31OracleOp::UpsertPushSub {
            user,
            input,
            fallback_ua,
        } => upsert_push(&OracleTx::new(connection), user, input, &fallback_ua),
        B31OracleOp::DeletePushSub { user, id } => {
            delete_push_subscription(&OracleTx::new(connection), user, id)
        }
        B31OracleOp::GetNotifPrefs { user } => {
            let mut b = BindMap::new();
            b.insert("user_id".into(), DbValue::I64(user as i64));
            match query_one(
                connection,
                "SELECT user_id, mentions, replies, likes, follows, direct_messages, group_events, push_enabled, quiet_hours_enabled, quiet_start, quiet_end, timezone, updated_at FROM n_user_notif_prefs WHERE user_id = :user_id",
                &b,
            )? {
                Some(row) => Ok(map_notif_prefs(&row)),
                None => Ok(json!({
                    "userId": user,
                    "mentions": true,
                    "replies": true,
                    "likes": true,
                    "follows": true,
                    "directMessages": true,
                    "groupEvents": true,
                    "pushEnabled": true,
                    "quietHoursEnabled": false,
                    "quietStart": "22:00",
                    "quietEnd": "07:00",
                    "timezone": "UTC",
                    "updatedAt": "1970-01-01T00:00:00Z",
                })),
            }
        }
        B31OracleOp::PatchNotifPrefs { user, patch } => {
            let mut clauses: Vec<&str> = Vec::new();
            let mut ub = BindMap::new();
            ub.insert("user_id".into(), DbValue::I64(user as i64));
            let bool_pairs: [(Option<bool>, &str, &str); 8] = [
                (patch.mentions, "mentions", "mentions = :mentions"),
                (patch.replies, "replies", "replies = :replies"),
                (patch.likes, "likes", "likes = :likes"),
                (patch.follows, "follows", "follows = :follows"),
                (patch.direct_messages, "direct_messages", "direct_messages = :direct_messages"),
                (patch.group_events, "group_events", "group_events = :group_events"),
                (patch.push_enabled, "push_enabled", "push_enabled = :push_enabled"),
                (patch.quiet_hours_enabled, "quiet_hours_enabled", "quiet_hours_enabled = :quiet_hours_enabled"),
            ];
            for (opt, col, clause) in bool_pairs {
                if let Some(v) = opt {
                    clauses.push(clause);
                    ub.insert(col.into(), DbValue::BoolNumber(v));
                }
            }
            if let Some(ref s) = patch.quiet_start {
                parse_hh_mm_minutes(s)?;
                clauses.push("quiet_start = :quiet_start");
                ub.insert("quiet_start".into(), DbValue::String(s.clone()));
            }
            if let Some(ref s) = patch.quiet_end {
                parse_hh_mm_minutes(s)?;
                clauses.push("quiet_end = :quiet_end");
                ub.insert("quiet_end".into(), DbValue::String(s.clone()));
            }
            if let Some(ref tz) = patch.timezone {
                if resolve_iana_timezone(tz).is_none() {
                    return Err(ApiError::unprocessable("timezone 必须为合法 IANA 时区标识"));
                }
                clauses.push("timezone = :timezone");
                ub.insert("timezone".into(), DbValue::String(tz.clone()));
            }
            let tx = OracleTx::new(connection);
            let mut mb = BindMap::new();
            mb.insert("user_id".into(), DbValue::I64(user as i64));
            tx.execute(
                "MERGE INTO n_user_notif_prefs p USING (SELECT :user_id AS user_id FROM dual) src ON (p.user_id = src.user_id) WHEN NOT MATCHED THEN INSERT (user_id) VALUES (src.user_id)",
                mb,
            )
            .map_err(|_| ApiError::server_error("merge"))?;
            if !clauses.is_empty() {
                let sql = format!(
                    "UPDATE n_user_notif_prefs SET {}, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id",
                    clauses.join(", ")
                );
                tx.execute(&sql, ub).map_err(|_| ApiError::server_error("update"))?;
            }
            let mut sb = BindMap::new();
            sb.insert("user_id".into(), DbValue::I64(user as i64));
            let row = query_one(
                connection,
                "SELECT user_id, mentions, replies, likes, follows, direct_messages, group_events, push_enabled, quiet_hours_enabled, quiet_start, quiet_end, timezone, updated_at FROM n_user_notif_prefs WHERE user_id = :user_id",
                &sb,
            )?
            .ok_or_else(|| ApiError::server_error("missing prefs"))?;
            tx.commit().map_err(|_| ApiError::server_error("commit"))?;
            Ok(map_notif_prefs(&row))
        }
        B31OracleOp::CreateThread {
            user,
            items,
            visibility,
        } => {
            if items.is_empty() || items.len() > MAX_THREAD_POSTS {
                return Err(ApiError::unprocessable("帖子串联长度须为 1-25 条"));
            }
            let mut contents = Vec::with_capacity(items.len());
            for item in &items {
                let text = match item {
                    Value::String(s) => s.clone(),
                    Value::Object(map) => map
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    _ => String::new(),
                };
                if text.trim().is_empty() || text.chars().count() > 2000 {
                    return Err(ApiError::unprocessable("串联条目内容为空或超限"));
                }
                contents.push(text);
            }
            let vis = if visibility == "followers" || visibility == "private" {
                visibility
            } else {
                "public".to_owned()
            };
            let tx = OracleTx::new(connection);
            let thread_id = query_one(
                connection,
                "SELECT seq_post_threads_group.NEXTVAL AS id FROM dual",
                &BindMap::new(),
            )?
            .map(|r| row_number(&r, "ID"))
            .filter(|n| *n > 0)
            .ok_or_else(|| ApiError::server_error("seq"))?;
            for (idx, content) in contents.into_iter().enumerate() {
                let post_id = query_one(
                    connection,
                    "SELECT seq_post_threads_post.NEXTVAL AS id FROM dual",
                    &BindMap::new(),
                )?
                .map(|r| row_number(&r, "ID"))
                .filter(|n| *n > 0)
                .ok_or_else(|| ApiError::server_error("seq"))?;
                let mut ib = BindMap::new();
                ib.insert("post_id".into(), DbValue::I64(post_id));
                ib.insert("thread_id".into(), DbValue::I64(thread_id));
                ib.insert("thread_position".into(), DbValue::I64((idx + 1) as i64));
                ib.insert("author_id".into(), DbValue::I64(user as i64));
                ib.insert("content".into(), DbValue::String(content));
                ib.insert("visibility".into(), DbValue::String(vis.clone()));
                tx.execute(
                    "INSERT INTO n_post_threads (post_id, thread_id, thread_position, author_id, content, visibility, is_deleted) VALUES (:post_id, :thread_id, :thread_position, :author_id, :content, :visibility, 0)",
                    ib,
                )
                .map_err(|_| ApiError::server_error("insert"))?;
            }
            let mut sb = BindMap::new();
            sb.insert("thread_id".into(), DbValue::I64(thread_id));
            let rows = query_all(
                connection,
                "SELECT post_id, author_id, thread_id, thread_position, content, visibility, created_at FROM n_post_threads WHERE thread_id = :thread_id AND is_deleted = 0 ORDER BY thread_position ASC",
                &sb,
            )?;
            tx.commit().map_err(|_| ApiError::server_error("commit"))?;
            Ok(json!({
                "threadId": thread_id,
                "posts": rows.iter().map(map_thread_post).collect::<Vec<_>>(),
            }))
        }
        B31OracleOp::GetThread { viewer, post_id } => {
            let mut binds = BindMap::new();
            binds.insert("post_id".into(), DbValue::I64(post_id as i64));
            binds.insert("viewer_id".into(), DbValue::I64(viewer as i64));
            let rows = query_all(connection, VISIBLE_THREAD_SQL, &binds)?;
            let anchor = rows.iter().find(|row| row_number(row, "POST_ID") == post_id as i64)
                .ok_or_else(|| ApiError::not_found("帖子串联不存在"))?;
            Ok(json!({
                "threadId": row_number(anchor, "THREAD_ID"),
                "posts": rows.iter().map(map_thread_post).collect::<Vec<_>>(),
            }))
        }
        B31OracleOp::OwnedLists { user } => {
            let mut b = BindMap::new();
            b.insert("owner_id".into(), DbValue::I64(user as i64));
            let sql = format!("{SELECT_LIST_SQL} WHERE l.owner_id = :owner_id ORDER BY l.list_id ASC");
            let rows = query_all(connection, &sql, &b)?;
            Ok(Value::Array(rows.iter().map(map_list).collect()))
        }
        B31OracleOp::CreateList {
            user,
            name,
            description,
            visibility,
        } => {
            let trimmed_name = name.trim().to_owned();
            if !(1..=64).contains(&trimmed_name.chars().count()) {
                return Err(ApiError::unprocessable("列表名称长度须为 1-64 字符"));
            }
            let trimmed_desc = description.unwrap_or_default().trim().to_owned();
            if trimmed_desc.chars().count() > 256 {
                return Err(ApiError::unprocessable("列表简介最多 256 字符"));
            }
            let vis = match visibility.as_deref() {
                None | Some("private") => "private".to_owned(),
                Some("public") => "public".to_owned(),
                _ => return Err(ApiError::unprocessable("visibility 仅支持 public 或 private")),
            };
            let tx = OracleTx::new(connection);
            let mut cb = BindMap::new();
            cb.insert("owner_id".into(), DbValue::I64(user as i64));
            let cnt = query_one(
                connection,
                "SELECT COUNT(*) AS cnt FROM n_user_lists WHERE owner_id = :owner_id",
                &cb,
            )?
            .map(|r| row_number(&r, "CNT") as usize)
            .unwrap_or(0);
            if cnt >= MAX_LISTS_PER_USER {
                let _ = tx.rollback();
                return Err(ApiError::unprocessable("单个用户最多创建 20 个列表"));
            }
            let list_id = query_one(
                connection,
                "SELECT seq_user_lists.NEXTVAL AS id FROM dual",
                &BindMap::new(),
            )?
            .map(|r| row_number(&r, "ID"))
            .filter(|n| *n > 0)
            .ok_or_else(|| ApiError::server_error("seq"))?;
            let mut ib = BindMap::new();
            ib.insert("list_id".into(), DbValue::I64(list_id));
            ib.insert("owner_id".into(), DbValue::I64(user as i64));
            ib.insert("name".into(), DbValue::String(trimmed_name));
            ib.insert(
                "description".into(),
                if trimmed_desc.is_empty() { DbValue::Null } else { DbValue::String(trimmed_desc) },
            );
            ib.insert("visibility".into(), DbValue::String(vis));
            tx.execute(
                "INSERT INTO n_user_lists (list_id, owner_id, name, description, visibility) VALUES (:list_id, :owner_id, :name, :description, :visibility)",
                ib,
            )
            .map_err(|_| ApiError::server_error("insert"))?;
            let mut sb = BindMap::new();
            sb.insert("list_id".into(), DbValue::I64(list_id));
            let sql = format!("{SELECT_LIST_SQL} WHERE l.list_id = :list_id");
            let saved = query_one(connection, &sql, &sb)?
                .ok_or_else(|| ApiError::server_error("missing list"))?;
            tx.commit().map_err(|_| ApiError::server_error("commit"))?;
            Ok(map_list(&saved))
        }
        B31OracleOp::GetList { viewer, list_id } => {
            let mut b = BindMap::new();
            b.insert("list_id".into(), DbValue::I64(list_id as i64));
            let sql = format!("{SELECT_LIST_SQL} WHERE l.list_id = :list_id");
            let row = query_one(connection, &sql, &b)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            if row_text(&row, "VISIBILITY") == "private" && row_number(&row, "OWNER_ID") != viewer as i64 {
                return Err(ApiError::not_found("列表不存在"));
            }
            Ok(map_list(&row))
        }
        B31OracleOp::PatchList {
            user,
            list_id,
            name,
            description,
            visibility,
        } => {
            let mut clauses: Vec<&str> = Vec::new();
            let mut ub = BindMap::new();
            ub.insert("list_id".into(), DbValue::I64(list_id as i64));
            ub.insert("owner_id".into(), DbValue::I64(user as i64));
            if let Some(raw_name) = name {
                let s = raw_name.trim().to_owned();
                if !(1..=64).contains(&s.chars().count()) {
                    return Err(ApiError::unprocessable("列表名称长度须为 1-64 字符"));
                }
                clauses.push("name = :name");
                ub.insert("name".into(), DbValue::String(s));
            }
            if let Some(raw_desc) = description {
                let s = raw_desc.trim().to_owned();
                if s.chars().count() > 256 {
                    return Err(ApiError::unprocessable("列表简介最多 256 字符"));
                }
                clauses.push("description = :description");
                ub.insert(
                    "description".into(),
                    if s.is_empty() { DbValue::Null } else { DbValue::String(s) },
                );
            }
            if let Some(v) = visibility {
                if v != "public" && v != "private" {
                    return Err(ApiError::unprocessable("visibility 仅支持 public 或 private"));
                }
                clauses.push("visibility = :visibility");
                ub.insert("visibility".into(), DbValue::String(v));
            }
            let tx = OracleTx::new(connection);
            let mut sb = BindMap::new();
            sb.insert("list_id".into(), DbValue::I64(list_id as i64));
            let sql = format!("{SELECT_LIST_SQL} WHERE l.list_id = :list_id");
            let existing = query_one(connection, &sql, &sb)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            if row_number(&existing, "OWNER_ID") != user as i64 {
                let _ = tx.rollback();
                return Err(ApiError::not_found("列表不存在"));
            }
            if !clauses.is_empty() {
                let usql = format!(
                    "UPDATE n_user_lists SET {}, updated_at = CURRENT_TIMESTAMP WHERE list_id = :list_id AND owner_id = :owner_id",
                    clauses.join(", ")
                );
                tx.execute(&usql, ub).map_err(|_| ApiError::server_error("update"))?;
            }
            let updated = query_one(connection, &sql, &sb)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            tx.commit().map_err(|_| ApiError::server_error("commit"))?;
            Ok(map_list(&updated))
        }
        B31OracleOp::DeleteList { user, list_id } => {
            let tx = OracleTx::new(connection);
            let mut sb = BindMap::new();
            sb.insert("list_id".into(), DbValue::I64(list_id as i64));
            let sql = format!("{SELECT_LIST_SQL} WHERE l.list_id = :list_id");
            let existing = query_one(connection, &sql, &sb)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            if row_number(&existing, "OWNER_ID") != user as i64 {
                let _ = tx.rollback();
                return Err(ApiError::not_found("列表不存在"));
            }
            let mut db = BindMap::new();
            db.insert("list_id".into(), DbValue::I64(list_id as i64));
            db.insert("owner_id".into(), DbValue::I64(user as i64));
            tx.execute(
                "DELETE FROM n_user_lists WHERE list_id = :list_id AND owner_id = :owner_id",
                db,
            )
            .map_err(|_| ApiError::server_error("delete"))?;
            tx.commit().map_err(|_| ApiError::server_error("commit"))?;
            Ok(json!({ "deleted": true, "id": list_id }))
        }
        B31OracleOp::AddListMember {
            user,
            list_id,
            target_id,
        } => {
            let tx = OracleTx::new(connection);
            let mut sb = BindMap::new();
            sb.insert("list_id".into(), DbValue::I64(list_id as i64));
            let sql = format!("{SELECT_LIST_SQL} WHERE l.list_id = :list_id");
            let existing = query_one(connection, "SELECT owner_id FROM n_user_lists WHERE list_id = :list_id FOR UPDATE", &sb)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            if row_number(&existing, "OWNER_ID") != user as i64 {
                let _ = tx.rollback();
                return Err(ApiError::not_found("列表不存在"));
            }
            let mut target = BindMap::new();
            target.insert("member_user_id".into(), DbValue::I64(target_id as i64));
            if query_one(connection, "SELECT user_id FROM n_users WHERE user_id = :member_user_id AND is_active = 1 AND status = 'active'", &target)?.is_none()
                || is_blocked_pair(connection, user as i64, target_id as i64)?
            {
                let _ = tx.rollback();
                return Err(ApiError::unprocessable("无法加入该成员"));
            }
            let mut mb = BindMap::new();
            mb.insert("list_id".into(), DbValue::I64(list_id as i64));
            mb.insert("member_user_id".into(), DbValue::I64(target_id as i64));
            if query_one(
                connection,
                "SELECT 1 AS hit FROM n_user_list_members WHERE list_id = :list_id AND member_user_id = :member_user_id",
                &mb,
            )?
            .is_none()
            {
                let cnt = query_one(
                    connection,
                    "SELECT COUNT(*) AS cnt FROM n_user_list_members WHERE list_id = :list_id",
                    &sb,
                )?
                .map(|r| row_number(&r, "CNT") as usize)
                .unwrap_or(0);
                if cnt >= MAX_MEMBERS_PER_LIST {
                    let _ = tx.rollback();
                    return Err(ApiError::unprocessable("单个列表最多包含 200 名成员"));
                }
                tx.execute(
                    "INSERT INTO n_user_list_members (list_id, member_user_id) VALUES (:list_id, :member_user_id)",
                    mb,
                )
                .map_err(|_| ApiError::server_error("insert member"))?;
            }
            let updated = query_one(connection, &sql, &sb)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            tx.commit().map_err(|_| ApiError::server_error("commit"))?;
            Ok(map_list(&updated))
        }
        B31OracleOp::RemoveListMember {
            user,
            list_id,
            target_id,
        } => {
            let tx = OracleTx::new(connection);
            let mut sb = BindMap::new();
            sb.insert("list_id".into(), DbValue::I64(list_id as i64));
            let sql = format!("{SELECT_LIST_SQL} WHERE l.list_id = :list_id");
            let existing = query_one(connection, "SELECT owner_id FROM n_user_lists WHERE list_id = :list_id FOR UPDATE", &sb)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            if row_number(&existing, "OWNER_ID") != user as i64 {
                let _ = tx.rollback();
                return Err(ApiError::not_found("列表不存在"));
            }
            let mut mb = BindMap::new();
            mb.insert("list_id".into(), DbValue::I64(list_id as i64));
            mb.insert("member_user_id".into(), DbValue::I64(target_id as i64));
            tx.execute(
                "DELETE FROM n_user_list_members WHERE list_id = :list_id AND member_user_id = :member_user_id",
                mb,
            )
            .map_err(|_| ApiError::server_error("delete member"))?;
            let updated = query_one(connection, &sql, &sb)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            tx.commit().map_err(|_| ApiError::server_error("commit"))?;
            Ok(map_list(&updated))
        }
        B31OracleOp::ListTimeline { viewer, list_id, paged, before } => {
            let mut sb = BindMap::new();
            sb.insert("list_id".into(), DbValue::I64(list_id as i64));
            let sql = format!("{SELECT_LIST_SQL} WHERE l.list_id = :list_id");
            let existing = query_one(connection, &sql, &sb)?
                .ok_or_else(|| ApiError::not_found("列表不存在"))?;
            if row_text(&existing, "VISIBILITY") == "private" && row_number(&existing, "OWNER_ID") != viewer as i64 {
                return Err(ApiError::not_found("列表不存在"));
            }
            let mut tb = BindMap::new();
            tb.insert("list_id".into(), DbValue::I64(list_id as i64));
            tb.insert("viewer_id".into(), DbValue::I64(viewer as i64));
            tb.insert("paged".into(), DbValue::I64(if paged { 1 } else { 0 }));
            tb.insert("before_key".into(), DbValue::String(before));
            let rows = query_all(connection, LIST_TIMELINE_SQL, &tb)?;
            timeline_page(list_id, paged, &rows)
        }
        B31OracleOp::CreateExport { user, format } => {
            let queued = std::env::var("NEKO_B31_EXPORT_QUEUE").as_deref() == Ok("1");
            create_export(&OracleTx::new(connection), user, &format, queued)
        }
        B31OracleOp::GetExport { user, job_id } => {
            get_export(&OracleTx::new(connection), user, &job_id)
        }
        B31OracleOp::DownloadExport { .. } => unreachable!(),
    }
}

fn get_export(tx: &dyn Transaction, user: u64, job_id: &str) -> Result<Value, ApiError> {
    let mut binds = BindMap::new();
    binds.insert("user_id".into(), DbValue::I64(user as i64));
    // Select the winner and its metadata in one Oracle snapshot.
    let filter = if job_id == "latest" {
        "AND status IN ('pending','running','ready','failed')
         AND expires_at > SYS_EXTRACT_UTC(SYSTIMESTAMP)
         ORDER BY CASE WHEN status IN ('pending','running') THEN 0 ELSE 1 END, j.created_at DESC, j.job_id DESC
         FETCH FIRST 1 ROW ONLY"
    } else {
        binds.insert("job_id".into(), DbValue::String(job_id.to_owned()));
        "AND job_id = :job_id"
    };
    let sql = format!(
        r#"SELECT job_id, export_format, status, artifact_bytes, last_error_code,
                  TO_CHAR(failed_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS failed_at,
                  TO_CHAR(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS created_at,
                  TO_CHAR(expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS expires_at,
                  CASE WHEN status = 'expired' OR expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP)
                       THEN 1 ELSE 0 END AS is_expired
           FROM n_account_export_jobs j WHERE user_id = :user_id {filter}"#
    );
    let row = tx.query(&sql, binds.clone()).map_err(|_| export_unavailable())?
        .into_iter().next().ok_or_else(|| ApiError::not_found("导出任务不存在"))?;
    let status = if export_expired(&row)? {
        expire_export(tx, binds)?;
        ExportStatus::Expired
    } else {
        ExportStatus::from_db(&row_text(&row, "STATUS"))?
    };
    let (error_code, failed_at) = if status == ExportStatus::Failed {
        (
            row.get("LAST_ERROR_CODE").and_then(DbValue::as_str).and_then(export_error_code),
            row.get("FAILED_AT").and_then(DbValue::as_str).map(str::to_owned),
        )
    } else {
        (None, None)
    };
    let artifact_bytes = row.get("ARTIFACT_BYTES").and_then(DbValue::as_i64)
        .filter(|_| status == ExportStatus::Ready)
        .and_then(|bytes| usize::try_from(bytes).ok());
    Ok(json!(ExportJobSummary {
        id: row_text(&row, "JOB_ID"),
        user_id: user,
        format: row_text(&row, "EXPORT_FORMAT"),
        status,
        created_at: ts_str(&row, "CREATED_AT"),
        expires_at: ts_str(&row, "EXPIRES_AT"),
        artifact_bytes,
        error_code,
        failed_at,
    }))
}

fn export_expired(row: &DbRow) -> Result<bool, ApiError> {
    match row.get("IS_EXPIRED").and_then(DbValue::as_i64) {
        Some(1) => Ok(true),
        Some(0) if row_text(row, "STATUS") != "expired" => Ok(false),
        _ => Err(export_unavailable()),
    }
}

// Both columns are zone-less TIMESTAMPs. Use one UTC value for the manifest,
// the stored job and the creation response, independent of session time zones.
fn export_times(tx: &dyn Transaction) -> Result<(String, String), ApiError> {
    let rows = tx.query(
        r#"SELECT TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP), 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS export_utc FROM dual"#,
        BindMap::new(),
    ).map_err(|_| export_unavailable())?;
    let [row] = rows.as_slice() else { return Err(export_unavailable()); };
    let sample = row_text(row, "EXPORT_UTC");
    let now = DateTime::parse_from_rfc3339(&sample)
        .map_err(|_| export_unavailable())?
        .with_timezone(&Utc);
    if now.to_rfc3339_opts(SecondsFormat::Millis, true) != sample {
        return Err(export_unavailable());
    }
    let expiry = now + Duration::seconds(EXPORT_TTL_SECONDS);
    Ok((sample, expiry.to_rfc3339_opts(SecondsFormat::Millis, true)))
}

fn create_export(tx: &dyn Transaction, user: u64, format: &str, queued: bool) -> Result<Value, ApiError> {
    if !matches!(format, "json" | "markdown" | "zip") {
        return Err(ApiError::unprocessable("导出格式仅支持 json、markdown 或 zip"));
    }
    let result = (|| {
        let mut ub = BindMap::new();
        ub.insert("user_id".into(), DbValue::I64(user as i64));
        let locked = tx.query(
            "SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE", ub.clone()
        ).map_err(|_| export_unavailable())?;
        if locked.len() != 1 {
            return Err(export_unavailable());
        }
        tx.execute(
            "UPDATE n_account_export_jobs SET status = 'expired', artifact_bytes = NULL, payload_base64 = NULL WHERE user_id = :user_id
               AND (status = 'expired' OR expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP))
               AND (status != 'expired' OR artifact_bytes IS NOT NULL OR payload_base64 IS NOT NULL)",
            ub.clone(),
        ).map_err(|_| export_unavailable())?;
        let active = tx.query(
            "SELECT job_id FROM n_account_export_jobs WHERE user_id = :user_id AND status IN ('pending','running') FETCH FIRST 1 ROWS ONLY",
            ub.clone(),
        ).map_err(|_| export_unavailable())?;
        if !active.is_empty() {
            return Err(ApiError::conflict("已有进行中的导出任务"));
        }
        if queued {
            let (created_at, expires_at) = export_times(tx)?;
            let job_id = format!("q1-{}", Uuid::new_v4().simple());
            ub.insert("job_id".into(), DbValue::String(job_id.clone()));
            ub.insert("export_format".into(), DbValue::String(format.to_owned()));
            ub.insert("created_at".into(), DbValue::String(created_at.clone()));
            ub.insert("expires_at".into(), DbValue::String(expires_at.clone()));
            let count = tx.execute(
                r#"INSERT INTO n_account_export_jobs (job_id, user_id, export_format, status, created_at, expires_at)
                   VALUES (:job_id, :user_id, :export_format, 'pending',
                           TO_TIMESTAMP(:created_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'),
                           TO_TIMESTAMP(:expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'))"#,
                ub,
            ).map_err(|_| export_unavailable())?;
            if count != 1 {
                return Err(export_unavailable());
            }
            tx.commit().map_err(|_| export_unavailable())?;
            return Ok(json!(ExportJobSummary {
                id: job_id, user_id: user, format: format.to_owned(), status: ExportStatus::Pending,
                created_at, expires_at, artifact_bytes: None, error_code: None, failed_at: None,
            }));
        }
        let posts = tx.query(ResourceQuery::Posts.sql(), ub.clone()).map_err(|_| export_unavailable())?;
        let bookmarks = tx.query(ResourceQuery::Bookmarks.sql(), ub).map_err(|_| export_unavailable())?;
        let snapshot = AccountExport::from_rows(&posts, &bookmarks);
        let (created_at, expires_at) = export_times(tx)?;
        let (content_type, payload) = build_payload(user, format, &created_at, &snapshot)?;
        let job_id = Uuid::new_v4().simple().to_string();
        let bytes_len = payload.len() as i64;
        let mut ib = BindMap::new();
        ib.insert("job_id".into(), DbValue::String(job_id.clone()));
        ib.insert("user_id".into(), DbValue::I64(user as i64));
        ib.insert("export_format".into(), DbValue::String(format.to_owned()));
        ib.insert("content_type".into(), DbValue::String(content_type.to_owned()));
        ib.insert("artifact_bytes".into(), DbValue::I64(bytes_len));
        ib.insert("created_at".into(), DbValue::String(created_at.clone()));
        ib.insert("expires_at".into(), DbValue::String(expires_at.clone()));
        let inserted = tx.execute_clob(
            r#"INSERT INTO n_account_export_jobs (job_id, user_id, export_format, status, content_type, artifact_bytes, payload_base64, created_at, expires_at) VALUES (:job_id, :user_id, :export_format, 'ready', :content_type, :artifact_bytes, :payload_base64,
                TO_TIMESTAMP(:created_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'),
                TO_TIMESTAMP(:expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'))"#,
            ib,
            "payload_base64",
            &STANDARD.encode(&payload),
        ).map_err(|_| export_unavailable())?;
        if inserted != 1 {
            return Err(export_unavailable());
        }
        tx.commit().map_err(|_| export_unavailable())?;
        Ok(json!(ExportJobSummary {
            id: job_id, user_id: user, format: format.to_owned(), status: ExportStatus::Ready,
            created_at, expires_at, artifact_bytes: Some(payload.len()), error_code: None, failed_at: None,
        }))
    })();
    if result.is_err() {
        let _ = tx.rollback();
    }
    result
}

fn expire_export(tx: &dyn Transaction, binds: BindMap) -> Result<(), ApiError> {
    let result = tx.execute(
        "UPDATE n_account_export_jobs SET status = 'expired', artifact_bytes = NULL, payload_base64 = NULL
         WHERE job_id = :job_id AND user_id = :user_id
           AND (status = 'expired' OR expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP))",
        binds,
    );
    if !matches!(result, Ok(1)) || tx.commit().is_err() {
        let _ = tx.rollback();
        return Err(export_unavailable());
    }
    Ok(())
}

fn exec_download_export(
    tx: &dyn Transaction,
    user: u64,
    job_id: &str,
) -> Result<(String, Vec<u8>), ApiError> {
    let mut b = BindMap::new();
    b.insert("job_id".into(), DbValue::String(job_id.to_owned()));
    b.insert("user_id".into(), DbValue::I64(user as i64));
    let row = tx.query(
        "SELECT status, content_type, payload_base64, artifact_bytes, CASE WHEN status = 'expired' OR expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP) THEN 1 ELSE 0 END AS is_expired FROM n_account_export_jobs WHERE job_id = :job_id AND user_id = :user_id",
        b.clone(),
    ).map_err(|_| export_unavailable())?.into_iter().next()
    .ok_or_else(|| ApiError::not_found("导出任务不存在"))?;
    if export_expired(&row)? {
        expire_export(tx, b)?;
        return Err(ApiError::new(
            axum::http::StatusCode::GONE,
            41001,
            "导出链接已过期并清理",
        ));
    }
    if ExportStatus::from_db(&row_text(&row, "STATUS"))? != ExportStatus::Ready {
        return Err(ApiError::conflict("导出任务尚未就绪"));
    }
    let b64 = row_text(&row, "PAYLOAD_BASE64");
    let payload = STANDARD
        .decode(b64.as_bytes())
        .map_err(|_| export_unavailable())?;
    let ct = row_text(&row, "CONTENT_TYPE");
    if ct.is_empty() || payload.is_empty() || payload.len() as i64 != row_number(&row, "ARTIFACT_BYTES")
        || STANDARD.encode(&payload) != b64
    {
        return Err(export_unavailable());
    }
    Ok((ct, payload))
}

#[cfg(test)]
mod export_tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::io::Cursor;

    #[derive(Default)]
    struct ExportTx {
        failure: &'static str,
        jobs: Vec<DbRow>,
        committed: Cell<bool>,
        rolled_back: Cell<bool>,
        bytes: RefCell<Vec<u8>>,
    }

    impl Transaction for ExportTx {
        fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
            if sql.contains("AS export_utc") {
                assert!(binds.is_empty());
                assert!(sql.contains("SYS_EXTRACT_UTC(SYSTIMESTAMP)"));
                let mut row = DbRow::new();
                if self.failure != "clock" {
                    row.insert("EXPORT_UTC".into(), DbValue::String("2024-02-29T23:59:59.123Z".into()));
                }
                return Ok(vec![row]);
            }
            if sql.contains("AS is_expired") {
                assert!(sql.contains("user_id = :user_id"));
                assert!(sql.contains("expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP)"));
                if sql.contains("AS created_at") {
                    assert!(sql.contains("last_error_code"));
                    assert!(sql.contains(r#"TO_CHAR(failed_at, 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS failed_at"#));
                }
                let mut owned = self.jobs.iter().filter(|row| row["USER_ID"] == binds["user_id"]);
                let selected = if let Some(id) = binds.get("job_id") {
                    assert!(sql.contains("job_id = :job_id"));
                    owned.find(|row| &row["JOB_ID"] == id)
                } else {
                    assert!(sql.contains("status IN ('pending','running','ready','failed')"));
                    assert!(sql.contains("expires_at > SYS_EXTRACT_UTC(SYSTIMESTAMP)"));
                    assert!(sql.contains("ORDER BY CASE WHEN status IN ('pending','running') THEN 0 ELSE 1 END, j.created_at DESC, j.job_id DESC"));
                    assert!(sql.ends_with("FETCH FIRST 1 ROW ONLY"));
                    owned.filter(|row| !export_expired(row).unwrap()).max_by_key(|row| (
                        matches!(row_text(row, "STATUS").as_str(), "pending" | "running"),
                        row_text(row, "CREATED_AT"),
                        row_text(row, "JOB_ID"),
                    ))
                };
                return Ok(selected.cloned().into_iter().collect());
            }
            assert_eq!(binds["user_id"].as_i64(), Some(42));
            if sql.contains("FOR UPDATE") {
                return Ok(vec![DbRow::new()]);
            }
            if sql.starts_with("SELECT job_id FROM n_account_export_jobs") {
                assert!(sql.contains("WHERE user_id = :user_id AND status IN ('pending','running') FETCH FIRST 1 ROWS ONLY"));
                let busy = self.jobs.iter().any(|row| {
                    row["USER_ID"] == binds["user_id"]
                        && matches!(row_text(row, "STATUS").as_str(), "pending" | "running")
                });
                return Ok(if busy || self.failure == "busy" { vec![DbRow::new()] } else { vec![] });
            }
            let post = sql == ResourceQuery::Posts.sql();
            assert!(post || sql == ResourceQuery::Bookmarks.sql());
            if !post && self.failure == "bookmarks" {
                return Err(DbError::SchemaNotReady);
            }
            if self.failure == "empty" {
                return Ok(vec![]);
            }
            let mut row = DbRow::new();
            row.insert("POST_ID".into(), DbValue::I64(if post { 5 } else { 8 }));
            row.insert("CREATED_AT".into(), DbValue::String("2026-01-01T00:00:00Z".into()));
            if post {
                row.insert("CONTENT".into(), DbValue::String("测试正文".into()));
            }
            Ok(vec![row])
        }

        fn execute(&self, sql: &str, binds: BindMap) -> Result<u64, DbError> {
            if sql.starts_with("UPDATE") {
                assert!(sql.contains("expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP)"));
                if binds.contains_key("job_id") {
                    assert!(sql.contains("job_id = :job_id AND user_id = :user_id"));
                    assert!(sql.contains("artifact_bytes = NULL, payload_base64 = NULL"));
                    assert_eq!(binds["user_id"].as_i64(), Some(42));
                    return Ok(match self.failure {
                        "missing" => 0,
                        "multiple" => 2,
                        _ => 1,
                    });
                }
                return Ok(0);
            }
            assert!(sql.starts_with("INSERT INTO n_account_export_jobs"));
            assert!(sql.contains("TO_TIMESTAMP(:created_at"));
            assert!(sql.contains("TO_TIMESTAMP(:expires_at"));
            assert_eq!(binds["created_at"].as_str(), Some("2024-02-29T23:59:59.123Z"));
            assert_eq!(binds["expires_at"].as_str(), Some("2024-03-01T23:59:59.123Z"));
            assert_eq!(binds["user_id"].as_i64(), Some(42));
            if sql.contains("'pending'") {
                assert!(binds["job_id"].as_str().unwrap().starts_with("q1-"));
                assert!(!binds.contains_key("payload_base64"));
                return Ok(if self.failure == "insert" { 0 } else { 1 });
            }
            let data = STANDARD.decode(binds["payload_base64"].as_str().unwrap()).unwrap();
            assert_eq!(binds["artifact_bytes"].as_i64(), Some(data.len() as i64));
            self.bytes.replace(data);
            Ok(if self.failure == "insert" { 0 } else { 1 })
        }

        fn commit(&self) -> Result<(), DbError> {
            if self.failure == "commit" {
                return Err(DbError::SchemaNotReady);
            }
            self.committed.set(true);
            Ok(())
        }

        fn rollback(&self) -> Result<(), DbError> {
            self.rolled_back.set(true);
            Ok(())
        }
    }

    fn stored_job(id: &str, status: &str, day: u8) -> DbRow {
        DbRow::from([
            ("JOB_ID".into(), DbValue::String(id.into())),
            ("USER_ID".into(), DbValue::I64(42)),
            ("EXPORT_FORMAT".into(), DbValue::String("json".into())),
            ("STATUS".into(), DbValue::String(status.into())),
            ("CREATED_AT".into(), DbValue::String(format!("2024-02-{day:02}T00:00:00.000Z"))),
            ("EXPIRES_AT".into(), DbValue::String("2024-03-01T00:00:00.000Z".into())),
            ("IS_EXPIRED".into(), DbValue::I64(i64::from(status == "expired"))),
            ("LAST_ERROR_CODE".into(), DbValue::String("EXPORT_FAILED".into())),
            ("FAILED_AT".into(), DbValue::String("2024-02-29T01:02:03.456Z".into())),
        ])
    }

    #[test]
    fn failed_status_and_latest_serialize_public_metadata() {
        let mut elapsed = stored_job("elapsed", "failed", 29);
        elapsed.insert("IS_EXPIRED".into(), DbValue::I64(1));
        let mut tx = ExportTx {
            jobs: vec![
                stored_job("z", "ready", 26),
                stored_job("b", "failed", 27),
                stored_job("a", "ready", 27),
                stored_job("expired", "expired", 28),
                elapsed,
            ],
            ..Default::default()
        };
        let job = get_export(&tx, 42, "b").unwrap();
        assert_eq!(job, json!({
            "id": "b", "userId": 42, "format": "json", "status": "failed",
            "createdAt": "2024-02-27T00:00:00.000Z", "expiresAt": "2024-03-01T00:00:00.000Z",
            "artifactBytes": null, "errorCode": "EXPORT_FAILED", "failedAt": "2024-02-29T01:02:03.456Z"
        }));
        assert_eq!(get_export(&tx, 42, "latest").unwrap(), job);
        assert_eq!(get_export(&tx, 7, "latest").unwrap_err().body().code, 40401);
        tx.jobs.push(stored_job("active", "running", 25));
        let active = get_export(&tx, 42, "latest").unwrap();
        assert_eq!(active["id"], "active");
        assert_eq!(active.get("errorCode"), Some(&Value::Null));
        assert_eq!(active.get("failedAt"), Some(&Value::Null));
    }

    #[test]
    fn export_only_allows_the_exact_public_failure_code() {
        for status in ["pending", "running", "ready", "expired"] {
            let tx = ExportTx { jobs: vec![stored_job("job", status, 28)], ..Default::default() };
            let job = get_export(&tx, 42, "job").unwrap();
            assert_eq!(job.get("errorCode"), Some(&Value::Null));
            assert_eq!(job.get("failedAt"), Some(&Value::Null));
        }
        for raw in [
            "", "export_failed", "EXPORT_FAILED ", " EXPORT_FAILED", "EXPORT_TIMEOUT",
            "ORA-00942: table missing", "SELECT * FROM users", "panic\nat src", "失败",
            &"A".repeat(64), &"A".repeat(65),
        ] {
            let mut row = stored_job("job", "failed", 28);
            row.insert("LAST_ERROR_CODE".into(), DbValue::String(raw.into()));
            row.insert("FAILED_AT".into(), DbValue::Null);
            let tx = ExportTx { jobs: vec![row], ..Default::default() };
            let job = get_export(&tx, 42, "job").unwrap();
            assert_eq!(job.get("errorCode"), Some(&Value::Null));
            assert_eq!(job.get("failedAt"), Some(&Value::Null));
        }
    }

    #[test]
    fn download_checks_owner_before_expiry_and_conflict() {
        for status in ["pending", "running", "failed", "expired"] {
            let tx = ExportTx { jobs: vec![stored_job("job", status, 28)], ..Default::default() };
            assert_eq!(exec_download_export(&tx, 7, "job").unwrap_err().body().code, 40401);
            let err = exec_download_export(&tx, 42, "job").unwrap_err();
            assert_eq!(err.body().code, if status == "expired" { 41001 } else { 40901 });
        }
        let mut elapsed = stored_job("job", "failed", 28);
        elapsed.insert("IS_EXPIRED".into(), DbValue::I64(1));
        let tx = ExportTx { jobs: vec![elapsed], ..Default::default() };
        assert_eq!(exec_download_export(&tx, 42, "job").unwrap_err().body().code, 41001);
        assert!(tx.committed.get());
    }

    #[test]
    fn only_active_jobs_block_another_export() {
        for status in ["failed", "ready", "expired", "pending", "running"] {
            let tx = ExportTx { jobs: vec![stored_job("old", status, 28)], ..Default::default() };
            let result = create_export(&tx, 42, "json", true);
            if matches!(status, "pending" | "running") {
                assert_eq!(result.unwrap_err().body().code, 40901);
                assert!(tx.rolled_back.get() && !tx.committed.get());
            } else {
                let new = result.unwrap();
                assert_eq!(new["status"], "pending");
                assert_eq!(new.get("errorCode"), Some(&Value::Null));
                assert_eq!(new.get("failedAt"), Some(&Value::Null));
                assert!(tx.committed.get());
            }
        }
    }

    #[test]
    fn export_queue_persists_metadata_without_reading_resources() {
        let tx = ExportTx { failure: "bookmarks", ..Default::default() };
        let job = create_export(&tx, 42, "zip", true).unwrap();
        assert!(job["id"].as_str().unwrap().starts_with("q1-"));
        assert_eq!(job["status"], "pending");
        assert_eq!(job["format"], "zip");
        assert!(job["artifactBytes"].is_null());
        assert!(tx.committed.get() && tx.bytes.borrow().is_empty());
        for failure in ["insert", "commit", "busy", "clock"] {
            let tx = ExportTx { failure, ..Default::default() };
            let err = create_export(&tx, 42, "json", true).unwrap_err();
            assert_eq!(err.status().as_u16(), if failure == "busy" { 409 } else { 503 });
            assert!(tx.rolled_back.get() && !tx.committed.get());
        }
    }

    #[test]
    fn export_expiry_requires_a_valid_database_decision() {
        let mut row = DbRow::new();
        assert!(export_expired(&row).is_err());
        row.insert("STATUS".into(), DbValue::String("ready".into()));
        row.insert("IS_EXPIRED".into(), DbValue::I64(0));
        assert!(!export_expired(&row).unwrap());
        row.insert("STATUS".into(), DbValue::String("expired".into()));
        assert!(export_expired(&row).is_err());
        row.insert("IS_EXPIRED".into(), DbValue::I64(1));
        assert!(export_expired(&row).unwrap());
    }

    #[test]
    fn export_cleanup_requires_one_owned_row_and_a_commit() {
        for failure in ["missing", "multiple", "commit", ""] {
            let tx = ExportTx { failure, ..Default::default() };
            let mut binds = BindMap::new();
            binds.insert("job_id".into(), DbValue::String("job1".into()));
            binds.insert("user_id".into(), DbValue::I64(42));
            let result = expire_export(&tx, binds);
            assert_eq!(result.is_ok(), failure.is_empty());
            assert_eq!(tx.committed.get(), failure.is_empty());
            assert_eq!(tx.rolled_back.get(), !failure.is_empty());
            if let Err(error) = result {
                assert_eq!(error.status().as_u16(), 503);
            }
        }
    }

    #[test]
    fn export_requires_both_queries_one_insert_and_commit() {
        for failure in ["bookmarks", "busy", "insert", "commit", "clock"] {
            let tx = ExportTx { failure, ..Default::default() };
            let error = create_export(&tx, 42, "json", false).unwrap_err();
            assert_eq!(error.status().as_u16(), if failure == "busy" { 409 } else { 503 });
            assert!(tx.rolled_back.get());
            assert!(!tx.committed.get());
        }
        let tx = ExportTx { failure: "empty", ..Default::default() };
        create_export(&tx, 42, "json", false).unwrap();
        let parsed: Value = serde_json::from_slice(&tx.bytes.borrow()).unwrap();
        assert_eq!(parsed["posts"], json!([]));
        assert_eq!(parsed["bookmarks"], json!([]));
    }

    #[test]
    fn export_reopens_the_authenticated_snapshot_in_all_formats() {
        for format in ["json", "markdown", "zip"] {
            let tx = ExportTx::default();
            let result = create_export(&tx, 42, format, false).unwrap();
            assert!(tx.committed.get());
            assert!(!tx.rolled_back.get());
            assert_eq!(result["status"], "ready");
            assert_eq!(result.get("errorCode"), Some(&Value::Null));
            assert_eq!(result.get("failedAt"), Some(&Value::Null));
            assert_eq!(result["createdAt"], "2024-02-29T23:59:59.123Z");
            assert_eq!(result["expiresAt"], "2024-03-01T23:59:59.123Z");
            let bytes = tx.bytes.into_inner();
            match format {
                "markdown" => {
                    let md = String::from_utf8(bytes).unwrap();
                    assert!(md.contains("测试正文") && md.contains("Post 8"));
                }
                "zip" => {
                    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
                    let posts: Value = serde_json::from_reader(archive.by_name("posts.json").unwrap()).unwrap();
                    let bookmarks: Value = serde_json::from_reader(archive.by_name("bookmarks.json").unwrap()).unwrap();
                    assert_eq!(posts[0]["content"], "测试正文");
                    assert_eq!(bookmarks[0]["post_id"], 8);
                }
                _ => {
                    let data: Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(data["manifest"]["exportedAt"], result["createdAt"]);
                    assert_eq!(data["manifest"]["postsCount"], 1);
                    assert_eq!(data["profile"]["userId"], 42);
                    assert_eq!(data["posts"][0]["content"], "测试正文");
                    assert_eq!(data["bookmarks"][0]["post_id"], 8);
                }
            }
        }
    }
}

#[cfg(test)]
mod timeline_tests {
    use super::*;

    #[test]
    fn only_the_extra_row_enables_next_page() {
        let rows: Vec<_> = (1..=51).rev().map(|id| {
            let mut row = DbRow::new();
            row.insert("POST_ID".into(), DbValue::I64(id));
            row.insert("POST_SOURCE".into(), DbValue::String("thread".into()));
            row.insert("SORT_KEY".into(), DbValue::String(format!("202612280102031234567891{id:019}")));
            row
        }).collect();
        let legacy = timeline_page(7, false, &rows).unwrap();
        assert_eq!(legacy.as_array().unwrap().len(), 50);
        assert_eq!(legacy[0]["source"], "thread");
        let page = timeline_page(7, true, &rows).unwrap();
        assert_eq!(page["items"][49]["id"], 2);
        assert_eq!(page["nextCursor"], "v1.7.2026122801020312345678910000000000000000002");
        for len in [0, 49, 50] {
            let last = timeline_page(7, true, &rows[..len]).unwrap();
            assert_eq!(last["items"].as_array().unwrap().len(), len);
            assert!(last["nextCursor"].is_null());
        }
        assert!(timeline_page(7, true, &[DbRow::new()]).is_err());
    }
}

#[cfg(test)]
mod push_write_tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct PushTx {
        events: RefCell<Vec<&'static str>>,
        removed: u64,
        failure: &'static str,
    }

    impl Transaction for PushTx {
        fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
            if sql.starts_with("SELECT subscription_id FROM n_push_subscriptions") {
                self.events.borrow_mut().push("find");
                assert!(sql
                    .contains("platform = :platform AND device_token = :device_token FOR UPDATE"));
                assert_eq!(binds["user_id"].as_i64(), Some(42));
                assert_eq!(binds["platform"].as_str(), Some("apns"));
                assert_eq!(binds["device_token"], DbValue::String("ab".repeat(32)));
                return Ok(vec![]);
            }
            if sql.contains("COUNT(*) AS cnt FROM n_push_subscriptions") {
                self.events.borrow_mut().push("count");
                return Ok(vec![DbRow::from([("CNT".into(), DbValue::I64(9))])]);
            }
            if sql.starts_with("SELECT subscription_id, user_id, platform") {
                self.events.borrow_mut().push("read");
                assert!(!sql.contains("device_token"));
                return Ok(vec![DbRow::from([
                    ("SUBSCRIPTION_ID".into(), binds["subscription_id"].clone()),
                    ("USER_ID".into(), DbValue::I64(42)),
                    ("PLATFORM".into(), DbValue::String("apns".into())),
                    ("ENDPOINT".into(), DbValue::String("native:hidden".into())),
                    ("USER_AGENT".into(), DbValue::String("private".into())),
                ])]);
            }
            self.events.borrow_mut().push("lock");
            assert!(sql.contains("FROM n_users WHERE user_id = :user_id FOR UPDATE WAIT 5"));
            assert_eq!(binds["user_id"].as_i64(), Some(42));
            if self.failure == "lock" {
                return Err(DbError::SchemaNotReady);
            }
            Ok(vec![DbRow::new()])
        }

        fn execute(&self, sql: &str, binds: BindMap) -> Result<u64, DbError> {
            if sql
                .contains("IGNORE_ROW_ON_DUPKEY_INDEX(n_push_subscriptions, uq_push_device_token)")
            {
                self.events.borrow_mut().push("native");
                let id = binds["subscription_id"].as_str().unwrap();
                assert_eq!(binds["endpoint"], DbValue::String(format!("native:{id}")));
                assert_eq!(binds["device_token"], DbValue::String("ab".repeat(32)));
                assert_eq!(binds["p256dh"].as_str(), Some("-"));
                assert_eq!(binds["auth_secret"].as_str(), Some("-"));
                assert_eq!(binds["user_agent"], DbValue::Null);
                return Ok(self.removed);
            }
            if sql.contains(
                "/*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_subscriptions, uq_push_endpoint) */",
            ) {
                self.events.borrow_mut().push("insert");
                return Ok(self.removed);
            }
            self.events.borrow_mut().push("delete");
            assert!(sql.contains("WHERE subscription_id = :id AND user_id = :user_id"));
            assert_eq!(binds["user_id"].as_i64(), Some(42));
            assert_eq!(binds["id"].as_str(), Some("device"));
            Ok(self.removed)
        }

        fn commit(&self) -> Result<(), DbError> {
            self.events.borrow_mut().push("commit");
            if self.failure == "commit" {
                return Err(DbError::SchemaNotReady);
            }
            Ok(())
        }

        fn rollback(&self) -> Result<(), DbError> {
            self.events.borrow_mut().push("rollback");
            Ok(())
        }
    }

    #[test]
    fn native_owner_lock_and_unique_index_fence_competing_registrations() {
        for rows in [0, 1] {
            let tx = PushTx {
                removed: rows,
                ..Default::default()
            };
            let input = serde_json::from_value(json!({
                "platform":"apns", "deviceToken":"AB".repeat(32)
            }))
            .unwrap();
            let result = upsert_push(&tx, 42, input, "private");
            if rows == 1 {
                let record = result.unwrap();
                assert_eq!(record["endpoint"], "");
                assert!(record["endpointHash"].is_null());
                assert_eq!(record["hasDeviceToken"], true);
                assert_eq!(record["userAgent"], "");
                assert_eq!(
                    tx.events.into_inner(),
                    ["lock", "find", "count", "native", "read", "commit"]
                );
            } else {
                assert_eq!(result.unwrap_err().body().code, 42201);
                assert_eq!(
                    tx.events.into_inner(),
                    ["lock", "find", "count", "native", "rollback"]
                );
            }
        }
    }

    #[test]
    fn oracle_projection_hashes_the_full_address_but_returns_only_its_origin() {
        let mut row = DbRow::from([
            (
                "ENDPOINT".into(),
                DbValue::String("https://push.example.org/Device?a=B".into()),
            ),
            ("AUTH_SECRET".into(), DbValue::String("secret".into())),
            ("P256DH".into(), DbValue::String("private".into())),
        ]);
        let web = map_push_sub(&row).unwrap();
        assert_eq!(web["endpoint"], "https://push.example.org");
        assert_eq!(
            web["endpointHash"],
            "d48c41cd25af2db1e201eef7011a4e6fc99225806d3811c4af3e6c393fdddcf5"
        );
        assert_eq!(web["platform"], "web_push");
        assert!(web.get("hasDeviceToken").is_none());
        assert!(!web.to_string().contains("secret"));
        assert!(!web.to_string().contains("private"));
        row.insert("PLATFORM".into(), DbValue::String("broken".into()));
        assert_eq!(map_push_sub(&row).unwrap_err().body().code, 50301);
    }

    #[test]
    fn insert_losing_endpoint_race_rolls_back_without_a_receipt() {
        for rows in [0, 1, 2] {
            let tx = PushTx {
                removed: rows,
                ..Default::default()
            };
            let result = with_push_owner(&tx, 42, || {
                insert_push_endpoint(&tx, BindMap::new())?;
                Ok(json!(true))
            });
            if rows == 1 {
                assert_eq!(result.unwrap(), json!(true));
                assert_eq!(*tx.events.borrow(), ["lock", "insert", "commit"]);
            } else {
                let err = result.unwrap_err();
                if rows == 0 {
                    assert_eq!(err.status(), axum::http::StatusCode::UNPROCESSABLE_ENTITY);
                }
                assert_eq!(*tx.events.borrow(), ["lock", "insert", "rollback"]);
            }
        }
    }

    #[test]
    fn push_deletion_requires_exactly_one_owner_scoped_row() {
        for removed in [0, 1, 2] {
            let tx = PushTx {
                removed,
                ..Default::default()
            };
            let result = delete_push_subscription(&tx, 42, "device".into());
            if removed == 1 {
                assert_eq!(result.unwrap(), json!({ "deleted": true, "id": "device" }));
                assert_eq!(*tx.events.borrow(), ["lock", "delete", "commit"]);
            } else {
                let error = result.unwrap_err();
                if removed == 0 {
                    assert_eq!(error, ApiError::not_found("Push 订阅不存在"));
                }
                assert_eq!(*tx.events.borrow(), ["lock", "delete", "rollback"]);
            }
        }
    }

    #[test]
    fn failed_push_lock_or_commit_cannot_return_a_receipt() {
        for failure in ["lock", "commit"] {
            let tx = PushTx {
                removed: 1,
                failure,
                ..Default::default()
            };
            let result = delete_push_subscription(&tx, 42, "device".into());
            assert_eq!(result.unwrap_err(), super::super::unavailable());
            if failure == "lock" {
                assert_eq!(*tx.events.borrow(), ["lock", "rollback"]);
            } else {
                assert_eq!(
                    *tx.events.borrow(),
                    ["lock", "delete", "commit", "rollback"]
                );
            }
        }
    }

    #[test]
    fn quota_rejection_rolls_back_the_account_lock() {
        let tx = PushTx::default();
        let result = with_push_owner(&tx, 42, || {
            tx.events.borrow_mut().push("quota");
            Err(ApiError::unprocessable("quota"))
        });
        assert_eq!(result.unwrap_err(), ApiError::unprocessable("quota"));
        assert_eq!(*tx.events.borrow(), ["lock", "quota", "rollback"]);
    }
}
