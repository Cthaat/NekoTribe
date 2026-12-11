use crate::{
    auth::storage_urls::StorageUrlPolicy,
    chat_channel_status::ACCESS,
    chat_visibility::Visibility,
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    notification_events::neutral_room_message,
};
use serde_json::{json, Value};
use std::time::Duration;

const ACTIVE_VIEWER: &str = " AND EXISTS (
 SELECT 1 FROM n_users u WHERE u.user_id=:user_id AND u.is_active=1 AND u.status='active')";
const TOMBSTONE: &str = "SELECT m.message_id FROM n_chat_messages m
 WHERE m.message_id=:message_id AND m.channel_id=:channel_id AND m.is_deleted=1/* tombstone */";

pub(crate) async fn authorize(
    pool: &OraclePool,
    storage: &StorageUrlPolicy,
    user: u64,
    channel: u64,
    body: Vec<u8>,
) -> Option<Vec<u8>> {
    let storage = storage.clone();
    let user = i64::try_from(user).ok()?;
    let channel = i64::try_from(channel).ok()?;
    tokio::time::timeout(
        Duration::from_secs(2),
        pool.run_blocking(move |db| {
            db.execute("SET TRANSACTION READ ONLY", &[])?;
            let tx = OracleTx::new(db);
            let result: Result<Option<Vec<u8>>, DbError> = (|| {
                let access = BindMap::from([
                    ("channel_id".into(), DbValue::I64(channel)),
                    ("user_id".into(), DbValue::I64(user)),
                ]);
                if query(db, &format!("{ACCESS}{ACTIVE_VIEWER}"), access)?.is_empty() {
                    return Ok(None);
                }
                let visibility = Visibility::load(db)?;
                if !visibility.installed() {
                    return Ok(Some(body));
                }
                let wire: Value =
                    serde_json::from_slice(&body).map_err(|_| DbError::SchemaNotReady)?;
                let kind = wire["type"].as_str().unwrap_or_default();
                let data = &wire["data"];
                let deleted = kind == "chat_message_deleted";
                let id = if deleted {
                    &data["message_id"]
                } else {
                    &data["message"]["message_id"]
                };
                let Some(id) = id
                    .as_i64()
                    .filter(|id| (1..=9_007_199_254_740_991).contains(id))
                else {
                    return Ok(None);
                };
                let mut outward = json!({"channel_id":channel});
                if let Some(server_id) = data["server_id"].as_str().filter(|id| id.len() <= 128) {
                    outward["server_id"] = json!(server_id);
                }
                if deleted {
                    let binds = BindMap::from([
                        ("message_id".into(), DbValue::I64(id)),
                        ("channel_id".into(), DbValue::I64(channel)),
                    ]);
                    if visibility
                        .query(db, TOMBSTONE, binds, user, Some(channel))?
                        .is_empty()
                    {
                        return Ok(None);
                    }
                    outward["message_id"] = id.into();
                } else if matches!(
                    kind,
                    "chat_message" | "chat_message_updated" | "chat_reaction_updated"
                ) {
                    let Some(mut message) = crate::chat_message_send::visible_message(
                        db,
                        &visibility,
                        user,
                        channel,
                        id,
                        false,
                        &storage,
                    )?
                    else {
                        return Ok(None);
                    };
                    neutral_room_message(&mut message);
                    outward["message"] = message;
                    outward["viewer_neutral"] = true.into();
                } else {
                    // The candidate must not relay an opaque legacy payload containing a message.
                    return Ok(None);
                }
                let checked = json!({
                    "type":kind,"room":format!("chat:channel:{channel}"),
                    "timestamp":wire["timestamp"],"data":outward,
                })
                .to_string()
                .into_bytes();
                Ok((checked.len() <= 262144).then_some(checked))
            })();
            tx.rollback()?;
            result
        }),
    )
    .await
    .ok()?
    .ok()?
}
