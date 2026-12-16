// 群组聊天室实时事件下发鉴权与视图重构模块。
//
// 职责：在通知推送层将频道房间事件（发送、编辑、表情反应更新、软删除）投递给具体在线接收者之前，
// 以只读数据库快照验证该接收者的频道访问权与 B22 话题/拉黑/入群时间可见性，并按接收者视角重构
// 安全的 `viewer_neutral` 报文；若鉴权失败、超时或消息不可见则返回 `None` 静默拦截。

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

/// 附加到频道访问查询上的活跃账号过滤条件，防止已停用或被封禁用户继续收到实时事件。
const ACTIVE_VIEWER: &str = " AND EXISTS (
 SELECT 1 FROM n_users u WHERE u.user_id=:user_id AND u.is_active=1 AND u.status='active')";
/// 软删除消息墓碑查验语句，通过 `/* tombstone */` 占位符交由 `Visibility` 注入可见性规则。
const TOMBSTONE: &str = "SELECT m.message_id FROM n_chat_messages m
 WHERE m.message_id=:message_id AND m.channel_id=:channel_id AND m.is_deleted=1/* tombstone */";

/// 对发往指定 `(user, channel)` 的实时广播载荷执行接收方鉴权与按视角重封。
///
/// 返回 `Some(bytes)` 表示允许投递给该用户，返回 `None` 表示丢弃该事件（含 2 秒查询超时、
/// 非活跃/无权成员、消息因可见性不可见、未知事件类型或重封后超过 256 KiB 上限）。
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
    // 限制单次实时投递鉴权最多阻塞 2 秒，避免数据库抖动拖垮 WebSocket 推送循环。
    tokio::time::timeout(
        Duration::from_secs(2),
        pool.run_blocking(move |db| {
            // 使用只读事务建立一致性快照，确保权限判断、可见性加载与消息回读处于同一时刻视图。
            db.execute("SET TRANSACTION READ ONLY", &[])?;
            let tx = OracleTx::new(db);
            let result: Result<Option<Vec<u8>>, DbError> = (|| {
                let access = BindMap::from([
                    ("channel_id".into(), DbValue::I64(channel)),
                    ("user_id".into(), DbValue::I64(user)),
                ]);
                // 确认接收者仍是有效活跃用户且具备该频道访问权限。
                if query(db, &format!("{ACCESS}{ACTIVE_VIEWER}"), access)?.is_empty() {
                    return Ok(None);
                }
                let visibility = Visibility::load(db)?;
                // 若数据库尚未安装话题可见性列，则沿用旧版广播模式直接透传原报文。
                if !visibility.installed() {
                    return Ok(Some(body));
                }
                let wire: Value =
                    serde_json::from_slice(&body).map_err(|_| DbError::SchemaNotReady)?;
                let kind = wire["type"].as_str().unwrap_or_default();
                let data = &wire["data"];
                let deleted = kind == "chat_message_deleted";
                // 删除事件直接携带 `data.message_id`，其余消息事件从嵌套 `data.message.message_id` 取值。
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
                // 仅透传长度受控的去重/幂等标识 `server_id`。
                if let Some(server_id) = data["server_id"].as_str().filter(|id| id.len() <= 128) {
                    outward["server_id"] = json!(server_id);
                }
                if deleted {
                    // 删除事件也必须过墓碑可见性校验，防止通过删除通知泄露拉黑或话题外消息 ID。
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
                    // 放弃信任总线上的原始广播消息体，改由当前接收者视角从数据库重查并构建可见消息。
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
                    // 剥离与单个查看者强绑定的字段并标记 `viewer_neutral`，与客户端实时事件契约保持一致。
                    neutral_room_message(&mut message);
                    outward["message"] = message;
                    outward["viewer_neutral"] = true.into();
                } else {
                    // The candidate must not relay an opaque legacy payload containing a message.
                    // 未列入白名单的事件类型一律拦截，避免透传未经过滤的旧版不透明消息载荷。
                    return Ok(None);
                }
                let checked = json!({
                    "type":kind,"room":format!("chat:channel:{channel}"),
                    "timestamp":wire["timestamp"],"data":outward,
                })
                .to_string()
                .into_bytes();
                // 限制单帧推送体积不超过 256 KiB，防止超大报文冲击 WebSocket 通道。
                Ok((checked.len() <= 262144).then_some(checked))
            })();
            // 显式回滚以结束只读事务并释放连接快照状态。
            tx.rollback()?;
            result
        }),
    )
    .await
    .ok()?
    .ok()?
}
