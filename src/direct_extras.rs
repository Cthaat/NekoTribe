// 私信扩展能力模块：提供附件校验与锁定、消息引用回复、Emoji 表情回应及单条私信完整回执查询。
// 核心流程围绕契约 SQL 展开：先完成会话行锁鉴权与 schema 就绪探测，再执行幂等写入或批量聚合装配（附件/回复/回应），
// 并在表情回应产生真实行变更时异步推送对端实时更新；纯附件消息在库内以单空格占位并在对外展示时还原为空串。

use crate::{
    auth::{
        login::js_trim,
        readiness,
        session_repository::{media_json, row_number, row_text},
        sessions::NativeState,
    },
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_history::{conversation_id, map_message, normalize_author},
    httpx::{errors::ApiError, response::V2Response},
    media::private_read::{PrivateKey, content_url},
    notification_websocket::MAX_SOCKET_ID,
};
use axum::{
    Json,
    body::{Body, to_bytes},
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, Request, StatusCode, header::CACHE_CONTROL},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::OnceLock};

/// 私信扩展功能契约配置，反序列化自 `direct-message-extras.json`，约束附件数量、正文/表情长度上限与全部 SQL 模板。
#[derive(Deserialize)]
pub(crate) struct Contract {
    pub max_media: usize,
    pub max_content_bytes: usize,
    max_emoji_bytes: usize,
    max_emoji_utf16_units: usize,
    pub sql: Sql,
}

/// 私信扩展功能使用的契约 SQL 集合，覆盖媒体资产加锁/绑定、消息校验、回复、表情回应与批量聚合查询。
#[derive(Deserialize)]
pub(crate) struct Sql {
    asset_lock: String,
    asset_free: String,
    asset_is_linked: String,
    pub insert_media: String,
    query_message: String,
    pub insert_reply: String,
    add_reaction: String,
    remove_reaction: String,
    list_media: String,
    list_replies: String,
    list_reactions: String,
    pub private_media_read: String,
    attachment_table_present: String,
    any_extras_table_present: String,
}

/// 懒加载并全局缓存私信扩展契约配置，避免每次请求重复反序列化内嵌 JSON。
pub(crate) fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../contracts/requirements/direct-message-extras.json"
        ))
        .expect("valid direct message extras contract")
    })
}

/// 校验 JSON 数值是否为 `[1, MAX_SOCKET_ID]` 范围内的安全正整数（无小数部分），兼容前端 JS 安全整数边界。
pub(crate) fn safe_id(value: &Value) -> Option<i64> {
    value
        .as_f64()
        .filter(|id| *id >= 1.0 && *id <= MAX_SOCKET_ID as f64 && id.fract() == 0.0)
        .map(|id| id as i64)
}

/// 检查当前数据库连接上的 `direct-message-extras` 所需表与对象是否均已就绪，缺失时返回 `DbError::SchemaNotReady`。
pub(crate) fn require_schema(connection: &oracle::Connection) -> Result<(), DbError> {
    let snapshot = readiness::collect_direct_extras_snapshot(connection)?;
    readiness::validate_feature_snapshot(&snapshot, "direct-message-extras")
        .map_err(|_| DbError::SchemaNotReady)
}

/// 判断数据库错误是否为 Oracle `ORA-00942`（表或视图不存在）。
fn oracle_missing_table(error: &DbError) -> bool {
    matches!(error, DbError::Oracle(error) if error.db_error().is_some_and(|error| error.code() == 942))
}

/// 检测当前登录数据库用户是否与 `CURRENT_SCHEMA` 一致，用于区分自有旧库未迁移与跨 schema 配置异常。
const OWNER_SCHEMA: &str = "SELECT 1 FROM dual WHERE USER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA')";

/// 判断私信扩展元数据表是否可用；`allow_legacy` 为 true 且三张扩展表均不存在时，若为自有 schema 则允许降级跳过扩展查询。
pub(crate) fn metadata_ready(connection: &oracle::Connection, allow_legacy: bool) -> Result<bool, DbError> {
    if allow_legacy {
        let tx = OracleTx::new(connection);
        // 仅当三张扩展表全部缺失且当前会话操作自有 schema 时才判定为可兼容旧库；若仅缺部分表则继续走严格校验。
        if tx.query(&contract().sql.any_extras_table_present, BindMap::new())?.is_empty() {
            if tx.query(OWNER_SCHEMA, BindMap::new())?.is_empty() {
                return Err(DbError::SchemaNotReady);
            }
            return Ok(false);
        }
    }
    require_schema(connection)?;
    Ok(true)
}

/// 确认 `ORA-00942` 错误是否确由当前自有 schema 尚未创建探测目标表引起。
fn missing_owned_table(
    tx: &impl Transaction,
    error: &DbError,
    probe: &str,
) -> Result<bool, DbError> {
    Ok(oracle_missing_table(error)
        && tx.query(probe, BindMap::new())?.is_empty()
        && !tx.query(OWNER_SCHEMA, BindMap::new())?.is_empty())
}

/// 判断错误是否源于自有旧库尚未创建私信附件关联表 `N_DIRECT_MESSAGE_MEDIA`。
pub(crate) fn attachment_table_absent(
    tx: &impl Transaction,
    error: &DbError,
) -> Result<bool, DbError> {
    missing_owned_table(tx, error, &contract().sql.attachment_table_present)
}

/// 检查指定媒体资产是否已关联到私信附件表；若旧库尚未建附件表则降级返回 `false`。
pub(crate) fn linked_asset(tx: &impl Transaction, id: DbValue) -> Result<bool, DbError> {
    let binds = BindMap::from([("media_id".into(), id)]);
    match tx.query(&contract().sql.asset_is_linked, binds) {
        Ok(rows) => Ok(!rows.is_empty()),
        Err(error) if attachment_table_absent(tx, &error)? => Ok(false),
        Err(error) => Err(error),
    }
}

/// 按升序锁定发送者名下的聊天媒体资产，验证其存储键属于私有 `chat` 作用域且尚未被任何消息/帖子引用。
pub(crate) fn lock_assets(
    tx: &impl Transaction,
    sender: i64,
    ids: &[i64],
) -> Result<bool, DbError> {
    let sql = &contract().sql;
    // 对媒体 ID 排序后依次 `FOR UPDATE` 加锁，避免多附件并发发送时因加锁顺序不同引发数据库死锁。
    let mut ordered_ids = ids.to_vec();
    ordered_ids.sort_unstable();
    for id in ordered_ids {
        let binds = BindMap::from([("media_id".into(), DbValue::I64(id))]);
        let mut owner_binds = binds.clone();
        owner_binds.insert("user_id".into(), DbValue::I64(sender));
        let rows = tx.query(&sql.asset_lock, owner_binds)?;
        // 校验资产归属当前发送者、状态为 ready 且 storage_key 符合私有 chat 路径规范。
        let valid = rows
            .first()
            .and_then(|row| row.get("STORAGE_KEY"))
            .and_then(DbValue::as_str)
            .and_then(|key| PrivateKey::new(key, "chat"))
            .is_some();
        // 同时确认该资产尚未被群聊、帖子或私信绑定，保证私有附件排他复用。
        if !valid || tx.query(&sql.asset_free, binds)?.is_empty() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// 校验目标私信在指定会话下存在且未被软删除，用于回复校验与单条消息操作前置检查。
pub(crate) fn message_exists(
    tx: &impl Transaction,
    conversation: i64,
    message: i64,
) -> Result<bool, DbError> {
    let binds = BindMap::from([
        ("conversation_id".into(), DbValue::I64(conversation)),
        ("message_id".into(), DbValue::I64(message)),
    ]);
    Ok(!tx.query(&contract().sql.query_message, binds)?.is_empty())
}

/// 将纯附件私信在数据库中用于满足非空约束的单空格占位符 `" "` 还原为空字符串。
pub(crate) fn visible_content(content: &str) -> &str {
    if content == " " { "" } else { content }
}

/// 批量为私信 JSON 切片补充附件列表、引用回复摘要以及带当前查看者视角（`reacted_by_me`）的表情回应统计。
pub(crate) fn enrich(
    tx: &impl Transaction,
    viewer: i64,
    messages: &mut [Value],
) -> Result<(), DbError> {
    if messages.is_empty() {
        return Ok(());
    }
    // 构建 `message_id -> 切片下标` 索引，后续批量查询结果可直接按 O(1) 定位回填到对应消息对象。
    let by_id: HashMap<_, _> = messages
        .iter()
        .enumerate()
        .map(|(index, value)| {
            let id = safe_id(&value["message_id"]).ok_or(DbError::SchemaNotReady)?;
            Ok((id, index))
        })
        .collect::<Result<_, DbError>>()?;
    let ids: Vec<_> = by_id.keys().copied().collect();
    // 将消息 ID 列表序列化为 JSON 数组传入 Oracle `JSON_TABLE`，减少往返次数并避免动态拼接 IN 列表。
    let binds = BindMap::from([(
        "message_ids".into(),
        DbValue::String(json!(ids).to_string()),
    )]);
    let sql = &contract().sql;
    let media = tx.query(&sql.list_media, binds.clone())?;
    let replies = tx.query(&sql.list_replies, binds.clone())?;
    let mut reaction_binds = binds;
    reaction_binds.insert("viewer_id".into(), DbValue::I64(viewer));
    let reactions = tx.query(&sql.list_reactions, reaction_binds)?;
    // 回填私有附件：使用受鉴权保护的 `/api/v2/media/{id}/content` 覆盖原始存储路径，并清空缩略图地址防泄露私有键。
    for row in media {
        let Some(&index) = by_id.get(&row_number(&row, "MESSAGE_ID")) else {
            continue;
        };
        let url = content_url(row_number(&row, "MEDIA_ID")).ok_or(DbError::SchemaNotReady)?;
        let mut value = media_json(&row);
        value["public_url"] = url.into();
        value["thumbnail_url"] = Value::Null;
        append(&mut messages[index]["media"], value);
    }
    // 回填引用回复摘要，并将纯附件被引用消息的单空格正文还原为空串。
    for row in replies {
        let Some(&index) = by_id.get(&row_number(&row, "MESSAGE_ID")) else {
            continue;
        };
        messages[index]["reply_to"] = json!({
            "message_id": row_number(&row, "REPLY_ID"),
            "content": visible_content(&row_text(&row, "REPLY_CONTENT")),
            "author_name": row_text(&row, "REPLY_AUTHOR_NAME"),
        });
    }
    // 回填按表情聚合的回应计数以及当前查看者是否已表态标记。
    for row in reactions {
        let Some(&index) = by_id.get(&row_number(&row, "MESSAGE_ID")) else {
            continue;
        };
        append(
            &mut messages[index]["reactions"],
            json!({
                "emoji": row_text(&row, "EMOJI"),
                "count": row_number(&row, "REACTION_COUNT"),
                "reacted_by_me": row_number(&row, "REACTED_BY_ME") == 1,
            }),
        );
    }
    Ok(())
}

/// 向目标 JSON 字段追加元素；当字段尚未初始化为数组时创建新的单元素数组。
fn append(field: &mut Value, item: Value) {
    match field {
        Value::Array(items) => items.push(item),
        _ => *field = Value::Array(vec![item]),
    }
}

/// 单条私信扩展接口支持的操作类型：纯回执读取或添加/移除表情回应。
pub enum Operation {
    Read,
    Reaction { add: bool, emoji: String },
}

/// 私信扩展事务执行结果，区分权限拒绝、消息缺失、功能未就绪及成功返回消息与可选对端推送目标。
pub enum Outcome {
    Forbidden,
    Missing,
    Unavailable,
    Found {
        message: Value,
        notify_peer: Option<u64>,
    },
}

/// 按会话与消息 ID 精确查询未删除私信及其发送者公开资料和与当前查看者的关系。
const EXACT: &str = "SELECT dm.message_id,dm.conversation_id,dm.sender_id AS user_id,dm.content,dm.is_deleted,
dm.created_at,dm.updated_at,dm.edited_at,dm.deleted_at,u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,
u.is_verified,u.followers_count,u.following_count,u.posts_count,u.likes_count,fn_get_user_relationship(:viewer_id,u.user_id) AS relation
FROM n_direct_messages dm JOIN v_user_profile_public u ON u.user_id=dm.sender_id
WHERE dm.conversation_id=:conversation_id AND dm.message_id=:message_id AND dm.is_deleted=0";

/// 在 Oracle 事务中执行单条私信回执读取或表情回应变更；仅成功命中消息时提交，其余分支或提交异常一律回滚。
pub(crate) fn execute(
    connection: &oracle::Connection,
    viewer: u64,
    conversation: u64,
    id: u64,
    operation: Operation,
) -> Result<Outcome, DbError> {
    let tx = OracleTx::new(connection);
    let result = transact(&tx, viewer, conversation, id, operation, || {
        require_schema(connection)
    });
    match result {
        Ok(outcome @ Outcome::Found { .. }) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(outcome)
        }
        other => {
            tx.rollback()?;
            other
        }
    }
}

/// 核心事务逻辑：按「锁会话鉴权 -> 校验消息存在 -> 校验扩展表就绪 -> 幂等写回应 -> 回读聚合」顺序执行，确保拒绝路径零写入。
fn transact(
    tx: &impl Transaction,
    viewer: u64,
    conversation: u64,
    id: u64,
    operation: Operation,
    schema: impl FnOnce() -> Result<(), DbError>,
) -> Result<Outcome, DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let conversation = i64::try_from(conversation).map_err(|_| DbError::SchemaNotReady)?;
    let id = i64::try_from(id).map_err(|_| DbError::SchemaNotReady)?;
    // 通过会话行锁确认查看者属于该会话并拿到对端用户 ID，同时串行化同一会话的并发写竞争。
    let Some(peer) = crate::direct_send::locked_recipient(tx, viewer, conversation)? else {
        return Ok(Outcome::Forbidden);
    };
    if !message_exists(tx, conversation, id)? {
        return Ok(Outcome::Missing);
    }
    if schema().is_err() {
        return Ok(Outcome::Unavailable);
    }
    let mut notify_peer = None;
    if let Operation::Reaction { add, emoji } = operation {
        let sql = &contract().sql;
        // 幂等执行添加（MERGE）或删除（DELETE），依据实际受影响行数决定是否需要通知对端。
        let changed = tx.execute(
            if add {
                &sql.add_reaction
            } else {
                &sql.remove_reaction
            },
            BindMap::from([
                ("message_id".into(), DbValue::I64(id)),
                ("user_id".into(), DbValue::I64(viewer)),
                ("emoji".into(), DbValue::String(emoji)),
            ]),
        )?;
        match changed {
            // 重复表态或重复取消不会改变持久化状态，跳过实时通知推送。
            0 => {}
            1 => notify_peer = Some(peer),
            _ => return Err(DbError::SchemaNotReady),
        }
    }
    // 回读最新私信主行并聚合完整扩展字段，确保读写接口返回结构完全一致。
    let rows = tx.query(
        EXACT,
        BindMap::from([
            ("conversation_id".into(), DbValue::I64(conversation)),
            ("message_id".into(), DbValue::I64(id)),
            ("viewer_id".into(), DbValue::I64(viewer)),
        ]),
    )?;
    let mut message = map_message(rows.first().ok_or(DbError::SchemaNotReady)?, viewer);
    enrich(tx, viewer, std::slice::from_mut(&mut message))?;
    Ok(Outcome::Found {
        message,
        notify_peer,
    })
}

/// 解析并校验表情回应 JSON 请求体：禁止未知字段、裁剪 JS 空白并同时限制 UTF-8 字节数与 UTF-16 码元上限。
fn parse_emoji(bytes: &[u8]) -> Result<String, ApiError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Payload {
        emoji: String,
    }
    let invalid = || ApiError::bad_request("emoji 参数错误");
    let input: Payload = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    let emoji = js_trim(&input.emoji);
    let contract = contract();
    if emoji.is_empty()
        || emoji.len() > contract.max_emoji_bytes
        || emoji.encode_utf16().count() > contract.max_emoji_utf16_units
    {
        return Err(invalid());
    }
    Ok(emoji.to_owned())
}

/// 为私信响应附加 `Cache-Control: private, no-store`，防止中间层或浏览器缓存敏感聊天数据。
fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 统一处理单条私信回执读取与表情回应变更：完成认证、参数解析、仓储执行、对端异步通知与作者存储 URL 标准化。
async fn handle(
    state: &NativeState,
    path: (String, String),
    headers: &HeaderMap,
    reaction: Option<(bool, Body)>,
) -> Result<Json<V2Response<Value>>, ApiError> {
    let user = crate::posts::bookmark::interaction_actor(state, headers).await?;
    let conversation = conversation_id(&path.0)?;
    let id = conversation_id(&path.1).map_err(|_| ApiError::bad_request("message_id 参数错误"))?;
    let operation = match reaction {
        Some((add, body)) => {
            // 限制请求体最大为 1 MiB，防止畸形大包耗尽内存。
            let bytes = to_bytes(body, 1 << 20)
                .await
                .map_err(|_| ApiError::bad_request("请求体格式错误"))?;
            Operation::Reaction {
                add,
                emoji: parse_emoji(&bytes)?,
            }
        }
        None => Operation::Read,
    };
    let server_error = || ApiError::server_error("服务器内部错误");
    let (mut message, peer) = match state
        .repository
        .direct_message_extras(user, conversation, id, operation)
        .await
        .map_err(|_| server_error())?
    {
        Outcome::Forbidden => return Err(ApiError::forbidden("无权访问该私聊会话")),
        Outcome::Missing => return Err(ApiError::not_found("私信不存在")),
        Outcome::Unavailable => {
            return Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                50301,
                "私信功能暂不可用",
            ));
        }
        Outcome::Found {
            message,
            notify_peer,
        } => (message, notify_peer),
    };
    // 事务提交后尽力推送私信更新事件；实时通道异常仅记录日志，不回滚或失败已落库操作。
    if let (Some(peer), Some(publisher)) = (peer, &state.notification_publisher) {
        if publisher
            .publish_direct_updated(user, peer, conversation, id)
            .await
            .is_err()
        {
            eprintln!("direct message update delivery unavailable");
        }
    }
    normalize_author(&mut message, &state.storage_urls).map_err(|_| server_error())?;
    Ok(Json(V2Response::ok(message)))
}

/// HTTP 路由入口：获取单条私信包含附件、回复与表情回应的完整回执（不推进已读游标）。
pub(crate) async fn get(
    State(state): State<NativeState>,
    Path(path): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    no_store(handle(&state, path, &headers, None).await.into_response())
}

/// HTTP 路由入口：为指定私信添加（`POST`）或移除（`DELETE`）表情回应，并返回更新后的完整消息。
pub(crate) async fn react(
    State(state): State<NativeState>,
    Path(path): Path<(String, String)>,
    request: Request<Body>,
) -> Response {
    let (parts, body) = request.into_parts();
    let add = parts.method == axum::http::Method::POST;
    no_store(
        handle(&state, path, &parts.headers, Some((add, body)))
            .await
            .into_response(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::row::DbRow;
    use std::cell::{Cell, RefCell};

    /// 模拟私信回执读取与表情回应事务的测试桩，用于验证幂等写入计数与拒绝分支零写入行为。
    struct ReceiptTx {
        participant: bool,
        live: bool,
        reacted: Cell<bool>,
        writes: Cell<usize>,
    }

    impl Transaction for ReceiptTx {
        fn query(&self, statement: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
            let sql = &contract().sql;
            let rows = if statement.contains("n_direct_conversations")
                && statement.contains("FOR UPDATE")
            {
                assert_eq!(binds["user_id"], DbValue::I64(42));
                assert_eq!(binds["conversation_id"], DbValue::I64(11));
                self.participant
                    .then(|| DbRow::from([("RECIPIENT".into(), DbValue::I64(57))]))
            } else if statement == sql.query_message {
                assert_eq!(binds["conversation_id"], DbValue::I64(11));
                assert_eq!(binds["message_id"], DbValue::I64(12));
                self.live.then(DbRow::new)
            } else if statement == EXACT {
                Some(DbRow::from([
                    ("MESSAGE_ID".into(), DbValue::I64(12)),
                    ("USER_ID".into(), DbValue::I64(57)),
                    ("CONTENT".into(), DbValue::String(" ".into())),
                ]))
            } else if statement == sql.list_media {
                Some(DbRow::from([
                    ("MESSAGE_ID".into(), DbValue::I64(12)),
                    ("MEDIA_ID".into(), DbValue::I64(3)),
                    (
                        "PUBLIC_URL".into(),
                        DbValue::String("private/chat/raw-key".into()),
                    ),
                    (
                        "THUMBNAIL_URL".into(),
                        DbValue::String("private/chat/raw-thumbnail".into()),
                    ),
                ]))
            } else if statement == sql.list_replies {
                Some(DbRow::from([
                    ("MESSAGE_ID".into(), DbValue::I64(12)),
                    ("REPLY_ID".into(), DbValue::I64(10)),
                    ("REPLY_CONTENT".into(), DbValue::String("text".into())),
                    ("REPLY_AUTHOR_NAME".into(), DbValue::String("Alice".into())),
                ]))
            } else {
                assert_eq!(statement, sql.list_reactions);
                assert_eq!(binds["viewer_id"], DbValue::I64(42));
                self.reacted.get().then(|| {
                    DbRow::from([
                        ("MESSAGE_ID".into(), DbValue::I64(12)),
                        ("EMOJI".into(), DbValue::String("🐱".into())),
                        ("REACTION_COUNT".into(), DbValue::I64(1)),
                        ("REACTED_BY_ME".into(), DbValue::I64(1)),
                    ])
                })
            };
            Ok(rows.into_iter().collect())
        }

        fn execute(&self, statement: &str, binds: BindMap) -> Result<u64, DbError> {
            let sql = &contract().sql;
            let add = statement == sql.add_reaction;
            assert!(add || statement == sql.remove_reaction);
            assert_eq!(binds["user_id"], DbValue::I64(42));
            assert_eq!(binds["message_id"], DbValue::I64(12));
            assert_eq!(binds["emoji"], DbValue::String("🐱".into()));
            self.writes.set(self.writes.get() + 1);
            Ok(u64::from(self.reacted.replace(add) != add))
        }

        fn commit(&self) -> Result<(), DbError> {
            unreachable!()
        }
        fn rollback(&self) -> Result<(), DbError> {
            unreachable!()
        }
    }

    #[test]
    fn exact_receipt_uses_current_viewer_without_marking_and_idempotent_changes_only_notify_once() {
        let tx = ReceiptTx {
            participant: true,
            live: true,
            reacted: Cell::new(false),
            writes: Cell::new(0),
        };
        let read = transact(&tx, 42, 11, 12, Operation::Read, || Ok(())).unwrap();
        let Outcome::Found {
            message,
            notify_peer: None,
        } = read
        else {
            panic!("expected exact receipt")
        };
        assert_eq!(message["media"][0]["public_url"], "/api/v2/media/3/content");
        assert!(message["media"][0]["thumbnail_url"].is_null());
        assert_eq!(
            message["reply_to"],
            json!({"message_id":10,"content":"text","author_name":"Alice"})
        );
        assert_eq!(message["content"], "");
        assert_eq!(tx.writes.get(), 0);

        for (add, recipient) in [
            (true, Some(57)),
            (true, None),
            (false, Some(57)),
            (false, None),
        ] {
            let result = transact(
                &tx,
                42,
                11,
                12,
                Operation::Reaction {
                    add,
                    emoji: "🐱".into(),
                },
                || Ok(()),
            )
            .unwrap();
            let Outcome::Found {
                message,
                notify_peer,
            } = result
            else {
                panic!("expected updated receipt")
            };
            assert_eq!(notify_peer, recipient);
            if add {
                assert_eq!(
                    message["reactions"],
                    json!([{"emoji":"🐱","count":1,"reacted_by_me":true}])
                );
            } else {
                assert!(message.get("reactions").is_none());
            }
        }
        assert_eq!(tx.writes.get(), 4);
    }

    #[test]
    fn reaction_denials_do_not_write() {
        for (participant, live) in [(false, true), (true, false), (true, true)] {
            let tx = ReceiptTx {
                participant,
                live,
                reacted: Cell::new(false),
                writes: Cell::new(0),
            };
            let result = transact(
                &tx,
                42,
                11,
                12,
                Operation::Reaction {
                    add: true,
                    emoji: "🐱".into(),
                },
                || Err(DbError::SchemaNotReady),
            )
            .unwrap();
            assert!(match (participant, live) {
                (false, _) => matches!(result, Outcome::Forbidden),
                (_, false) => matches!(result, Outcome::Missing),
                _ => matches!(result, Outcome::Unavailable),
            });
            assert_eq!(tx.writes.get(), 0);
        }
    }

    /// 模拟媒体资产锁定与可用性检查的测试桩，记录实际加锁的 `media_id` 顺序。
    struct AssetTx {
        free: bool,
        locks: RefCell<Vec<i64>>,
    }

    impl Transaction for AssetTx {
        fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
            let id = match binds["media_id"] {
                DbValue::I64(id) => id,
                _ => panic!("expected media ID"),
            };
            if sql == contract().sql.asset_lock {
                assert_eq!(binds["user_id"], DbValue::I64(42));
                self.locks.borrow_mut().push(id);
                let key = if id == 4 {
                    "public/wrong.png"
                } else {
                    "private/chat/test/image.png"
                };
                Ok(vec![DbRow::from([(
                    "STORAGE_KEY".into(),
                    DbValue::String(key.into()),
                )])])
            } else {
                assert_eq!(sql, contract().sql.asset_free);
                Ok(if self.free {
                    vec![DbRow::new()]
                } else {
                    vec![]
                })
            }
        }
        fn execute(&self, _: &str, _: BindMap) -> Result<u64, DbError> {
            unreachable!()
        }
        fn commit(&self) -> Result<(), DbError> {
            unreachable!()
        }
        fn rollback(&self) -> Result<(), DbError> {
            unreachable!()
        }
    }

    #[test]
    fn assets_require_a_private_chat_key_and_exclusive_link_under_sorted_owner_locks() {
        let tx = AssetTx {
            free: true,
            locks: RefCell::new(vec![]),
        };
        assert!(lock_assets(&tx, 42, &[5, 3]).unwrap());
        assert_eq!(*tx.locks.borrow(), [3, 5]);
        assert!(!lock_assets(&tx, 42, &[4]).unwrap());
        let tx = AssetTx {
            free: false,
            locks: RefCell::new(vec![]),
        };
        assert!(!lock_assets(&tx, 42, &[3]).unwrap());
    }

    #[test]
    fn emoji_parser_trims_and_enforces_both_limits() {
        assert_eq!(parse_emoji(r#"{"emoji":" 🐱 "}"#.as_bytes()).unwrap(), "🐱");
        for emoji in [" ".into(), "a".repeat(17), "中".repeat(11), "🐱".repeat(9)] {
            assert!(parse_emoji(json!({"emoji":emoji}).to_string().as_bytes()).is_err());
        }
        assert!(parse_emoji(br#"{"emoji":"x","user_id":13}"#).is_err());
    }
}
