// 群组聊天频道发送消息模块。
//
// 职责：负责解析消息发送请求、校验频道访问与发言权限、检查话题写入与内容发布策略、
// 在单个 Oracle 事务内按有序行锁验证引用目标与私有媒体资产并持久化消息/附件/频道摘要，
// 提交后触发未读计数变更事件与 WebSocket 实时广播。
// 关键不变量：
// - 被引用的话题根/回复消息及媒体附件均按 ID 升序加 `FOR UPDATE` 锁，避免并发死锁；
// - 写入前后两次复核引用目标可见性，确保事务提交后不会留下不可见引用或被静默隐藏的 `reply_to`。

use crate::{
    auth::{
        readiness,
        session_repository::{row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    chat_channel_status::lock_channel_access,
    chat_message_history::{append_details, message_json, BY_ID},
    chat_visibility::{candidate_enabled, Visibility},
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_history::{normalize_author, query},
    httpx::{errors::ApiError, response::V2Response},
    media::private_bind::{self, Target},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::Value;
use std::collections::HashSet;

/// 经过请求体校验后的频道消息发送入参。
pub struct Input {
    /// 裁剪首尾空白后的文本内容（允许为空，但不能与 `media` 同时为空）。
    pub content: String,
    /// 可选的回复目标消息 ID。
    pub reply: Option<i64>,
    /// 去重且保留提交顺序的媒体附件 ID 列表（最多 32 项）。
    pub media: Vec<i64>,
    /// 可选的话题根消息 ID；存在时表示在指定话题下发表回复。
    thread_root: Option<i64>,
    /// 请求体中是否显式携带保留字段 `forward_from_message_id`（用于特性开启后拒绝独立转发）。
    reserved_forward: bool,
}

/// 消息发送事务的执行结果，由 HTTP 层映射为具体状态码与提示文案。
pub enum Outcome {
    /// 消息创建并提交成功，附带面向发送者的完整消息 JSON。
    Created(Value),
    /// 无权访问目标频道（非成员或无权进入私有频道）。
    Forbidden,
    /// 被全局风控/审核发布策略拦截（如禁言/封禁等）。
    PublishForbidden,
    /// 群成员状态非 `active`（如被禁言），或非管理角色尝试在公告频道发言。
    CannotSpeak,
    /// 频道类型不支持文本消息（仅允许 `text` 与 `announcement`）。
    Unsupported,
    /// 旧版模式下回复的目标消息不存在或已删除。
    InvalidReply,
    /// 话题或可见性层已启用时，话题根/回复目标不存在、跨话题或因拉黑/入群界限不可见。
    InvalidThreadTarget,
    /// 请求携带保留的独立转发字段而被拒绝。
    ReservedForward,
    /// 话题写入开关关闭、授权未核验或数据库话题结构未就绪。
    ThreadUnavailable,
    /// 附件不存在、非当前用户所有、状态非 `ready` 或不满足私有媒体绑定规则。
    InvalidMedia,
}

/// 查询频道归属群组、频道类型、成员状态以及当前用户是否具备管理角色（供发送与编辑等流程复用）。
pub(crate) const ACCESS: &str = "SELECT c.group_id,c.channel_type,gm.status,
CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage
FROM n_chat_channels c JOIN n_group_members gm ON gm.group_id=c.group_id
WHERE c.channel_id=:channel_id AND gm.user_id=:user_id";
/// 对被引用的回复或话题根消息加行级排他锁，防止并发删除或越权跨频道引用。
const LOCK_TARGET: &str = "SELECT message_id FROM n_chat_messages
WHERE message_id=:message_id AND channel_id=:channel_id AND group_id=:group_id AND is_deleted=0 FOR UPDATE";
/// 批量查验被引用目标（最多 2 条：话题根与回复目标）的当前 `thread_root_id`，配合可见性占位符执行。
const THREAD_TARGETS: &str = "SELECT m.message_id,m.thread_root_id FROM n_chat_messages m
 WHERE m.message_id IN (:first_id,:last_id) AND m.channel_id=:channel_id
 AND m.group_id=:group_id AND m.is_deleted=0";
/// 写入带 `thread_root_id` 的话题内回复消息。
const INSERT_THREAD: &str = "INSERT INTO n_chat_messages
(message_id,channel_id,group_id,author_id,message_type,content,reply_to_message_id,thread_root_id)
VALUES (:message_id,:channel_id,:group_id,:user_id,'text',:content,:reply,:thread_root_id)";
/// 锁定待绑定的就绪媒体资产并校验所有者，防止并发删除或被其他资源抢占。
const MEDIA: &str = "SELECT media_id,storage_key FROM n_media_assets
WHERE media_id=:media_id AND owner_user_id=:user_id AND status='ready' FOR UPDATE";
/// 写入普通顶层频道消息（不涉及 `thread_root_id` 列，兼容尚未迁移话题列的数据库）。
const INSERT: &str = "INSERT INTO n_chat_messages
(message_id,channel_id,group_id,author_id,message_type,content,reply_to_message_id)
VALUES (:message_id,:channel_id,:group_id,:user_id,'text',:content,:reply)";
/// 建立消息与媒体附件的有序关联记录。
const ATTACH: &str =
    "INSERT INTO n_chat_message_media (chat_message_media_id,message_id,media_id,position)
VALUES (seq_chat_message_media_id.NEXTVAL,:message_id,:media_id,:position)";
/// 原子更新频道最后一条消息指针与消息总计数。
const SUMMARY: &str = "UPDATE n_chat_channels SET last_message_id=:message_id,
last_message_at=CURRENT_TIMESTAMP,message_count=message_count+1,updated_at=CURRENT_TIMESTAMP
WHERE channel_id=:channel_id AND is_deleted=0";

/// 在单个 Oracle 事务内执行频道消息发送的全流程校验、写入与可见性回读。
///
/// 只有返回 `Outcome::Created` 时才提交事务，其他所有业务拒绝分支或数据库错误都会触发回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    user: u64,
    channel: u64,
    input: Input,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    let channel = i64::try_from(channel).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(conn);
    let result = (|| {
        // B22 候选开关或数据库话题列任一就绪时，均拒绝保留的独立转发字段。
        if input.reserved_forward && candidate_enabled() {
            return Ok(Outcome::ReservedForward);
        }
        let visibility = Visibility::load(conn)?;
        if input.reserved_forward && visibility.installed() {
            return Ok(Outcome::ReservedForward);
        }
        // 话题写入需同时满足：写开关开启、入群偏移授权已核验、且数据库通过话题 schema 就绪检查。
        if input.thread_root.is_some() {
            if !thread_write_enabled() || !visibility.grant_proven() {
                return Ok(Outcome::ThreadUnavailable);
            }
            let Some(catalog) = crate::chat_thread::load_catalog() else {
                return Ok(Outcome::ThreadUnavailable);
            };
            if readiness::check_chat_threads(conn, &catalog).is_err() {
                return Ok(Outcome::ThreadUnavailable);
            }
        }
        // 锁定频道访问记录；若请求针对话题，无权时统一伪装为目标不存在，防止探测频道/话题存在性。
        if !lock_channel_access(conn, user, channel)? {
            return Ok(if input.thread_root.is_some() {
                Outcome::InvalidThreadTarget
            } else {
                Outcome::Forbidden
            });
        }
        let mut access = query(
            conn,
            ACCESS,
            BindMap::from([
                ("channel_id".into(), DbValue::I64(channel)),
                ("user_id".into(), DbValue::I64(user)),
            ]),
        )?;
        let access = access.pop().ok_or(DbError::SchemaNotReady)?;
        let group = row_number(&access, "GROUP_ID");
        let kind = row_text(&access, "CHANNEL_TYPE");
        let manage = row_number(&access, "CAN_MANAGE") == 1;
        // 仅活跃成员可发言，且公告频道（`announcement`）仅允许群主/管理员/版主发送。
        if row_text(&access, "STATUS") != "active" || kind == "announcement" && !manage {
            return Ok(Outcome::CannotSpeak);
        }
        if !matches!(kind.as_str(), "text" | "announcement") {
            return Ok(Outcome::Unsupported);
        }
        // 检查用户级全局内容发布风控策略（如账号受限或禁言处罚）。
        if !crate::moderation::publish_policy::allowed(user, |sql, binds| query(conn, sql, binds))?
        {
            return Ok(Outcome::PublishForbidden);
        }
        // 合并话题根与回复目标 ID 并升序去重后依次加行锁，统一加锁顺序防止死锁。
        let mut targets: Vec<i64> = input.thread_root.into_iter().chain(input.reply).collect();
        targets.sort_unstable();
        targets.dedup();
        for &target in &targets {
            let binds = BindMap::from([
                ("message_id".into(), DbValue::I64(target)),
                ("channel_id".into(), DbValue::I64(channel)),
                ("group_id".into(), DbValue::I64(group)),
            ]);
            if query(conn, LOCK_TARGET, binds)?.is_empty() {
                return Ok(if visibility.installed() {
                    Outcome::InvalidThreadTarget
                } else {
                    Outcome::InvalidReply
                });
            }
        }
        let requested_root = input.thread_root;
        let references_visible = || {
            thread_targets_visible(
                conn,
                &visibility,
                user,
                channel,
                group,
                &targets,
                requested_root,
            )
        };
        // 按媒体 ID 升序锁定附件行并校验私有媒体可绑定规则，防止并发竞态与越权复用。
        let mut media_locks = input.media.clone();
        media_locks.sort_unstable();
        for media in media_locks {
            let rows = query(
                conn,
                MEDIA,
                BindMap::from([
                    ("media_id".into(), DbValue::I64(media)),
                    ("user_id".into(), DbValue::I64(user)),
                ]),
            )?;
            let Some(row) = rows.first() else {
                return Ok(Outcome::InvalidMedia);
            };
            if !private_bind::can_attach(&tx, row, DbValue::I64(media), Target::Chat)? {
                return Ok(Outcome::InvalidMedia);
            }
        }
        // Blocks can change while a media row is locked by another transaction.
        // Evaluate the targets together after acquiring every lock and before any DML.
        // 在拿齐所有行锁之后、执行任何写操作之前统一校验引用目标的可见性与同话题一致性。
        if !references_visible()? {
            return Ok(Outcome::InvalidThreadTarget);
        }
        // 分配新消息 ID 并校验其落在前端安全正整数范围内。
        let ids = query(
            conn,
            "SELECT seq_chat_message_id.NEXTVAL AS id FROM dual",
            BindMap::new(),
        )?;
        let id = ids
            .first()
            .map(|row| row_number(row, "ID"))
            .filter(|id| (1..=9_007_199_254_740_991).contains(id))
            .ok_or(DbError::SchemaNotReady)?;
        let channel_message = || {
            BindMap::from([
                ("message_id".into(), DbValue::I64(id)),
                ("channel_id".into(), DbValue::I64(channel)),
            ])
        };
        let mut binds = channel_message();
        binds.extend([
            ("group_id".into(), DbValue::I64(group)),
            ("user_id".into(), DbValue::I64(user)),
            ("content".into(), DbValue::String(input.content)),
            (
                "reply".into(),
                input.reply.map_or(DbValue::Null, DbValue::I64),
            ),
        ]);
        // 按是否携带话题根选择对应 INSERT，避免在未安装话题列的库中引用 `thread_root_id`。
        let insert = if let Some(thread_root) = input.thread_root {
            binds.insert("thread_root_id".into(), DbValue::I64(thread_root));
            INSERT_THREAD
        } else {
            INSERT
        };
        write_one(&tx, insert, binds)?;
        // 按原始提交顺序写入附件关联，position 从 1 开始递增。
        for (index, media) in input.media.into_iter().enumerate() {
            write_one(
                &tx,
                ATTACH,
                BindMap::from([
                    ("message_id".into(), DbValue::I64(id)),
                    ("media_id".into(), DbValue::I64(media)),
                    ("position".into(), DbValue::I64((index + 1) as i64)),
                ]),
            )?;
        }
        write_one(&tx, SUMMARY, channel_message())?;
        // 事务内回读新消息的可见视图，并二次核验引用目标可见性以防并发拉黑生效。
        let message = visible_message(conn, &visibility, user, channel, id, manage, storage)?;
        if !references_visible()? {
            return Ok(Outcome::InvalidThreadTarget);
        }
        let Some(message) = message else {
            return if requested_root.is_some() {
                Ok(Outcome::InvalidThreadTarget)
            } else {
                Err(DbError::SchemaNotReady)
            };
        };
        // A suppressed quote in the response must not hide a persisted reference.
        // 若已启用可见性层且响应中 `reply_to` 因引用不可见被抹除，必须拒绝并回滚，防止库内残留隐形引用。
        if visibility.installed()
            && input
                .reply
                .is_some_and(|reply| message["reply_to"]["message_id"].as_i64() != Some(reply))
        {
            return Ok(Outcome::InvalidThreadTarget);
        }
        Ok(Outcome::Created(message))
    })();
    match result {
        Ok(outcome @ Outcome::Created(_)) => match tx.commit() {
            Ok(()) => Ok(outcome),
            Err(err) => {
                let _ = tx.rollback();
                Err(err)
            }
        },
        result => {
            tx.rollback()?;
            result
        }
    }
}

/// 执行单行 DML 并断言受影响行数恰好为 1，否则返回 `SchemaNotReady` 触发事务回滚。
pub(crate) fn write_one(tx: &impl Transaction, sql: &str, binds: BindMap) -> Result<(), DbError> {
    if tx.execute(sql, binds)? != 1 {
        return Err(DbError::SchemaNotReady);
    }
    Ok(())
}

/// 加载当前可见性策略并按查看者视角读取指定消息（找不到时返回 `SchemaNotReady`）。
pub(crate) fn read_message(
    conn: &oracle::Connection,
    user: i64,
    channel: i64,
    id: i64,
    manage: bool,
    storage: &StorageUrlPolicy,
) -> Result<Value, DbError> {
    let visibility = Visibility::load(conn)?;
    visible_message(conn, &visibility, user, channel, id, manage, storage)?
        .ok_or(DbError::SchemaNotReady)
}

/// 在给定 `Visibility` 策略下查询单条消息，规范化作者头像并补齐附件、表情反应等详情字段。
///
/// 当消息不存在或因可见性规则（拉黑、话题权限、入群界限）不可见时返回 `Ok(None)`。
pub(crate) fn visible_message(
    conn: &oracle::Connection,
    visibility: &Visibility,
    user: i64,
    channel: i64,
    id: i64,
    manage: bool,
    storage: &StorageUrlPolicy,
) -> Result<Option<Value>, DbError> {
    let rows = visibility.query(
        conn,
        BY_ID,
        BindMap::from([
            ("message_id".into(), DbValue::I64(id)),
            ("channel_id".into(), DbValue::I64(channel)),
            ("viewer_id".into(), DbValue::I64(user)),
        ]),
        user,
        Some(channel),
    )?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let mut message = message_json(row, user, manage)?;
    normalize_author(&mut message, storage)?;
    append_details(
        conn,
        user,
        &rows,
        std::slice::from_mut(&mut message),
        storage,
    )?;
    Ok(Some(message))
}

/// 校验所有被引用目标（话题根与/或回复目标）对当前发送者均可见，且归属于同一话题树。
///
/// 利用 `targets` 最多包含 2 个去重元素的特性，以 `(first_id, last_id)` 单次查询全部目标；
/// 当具备完整话题授权时使用 `/* exact */`（要求在 `readable` 中），否则降级为 `/* child:m */` 仅允许普通顶层消息。
fn thread_targets_visible(
    conn: &oracle::Connection,
    visibility: &Visibility,
    viewer: i64,
    channel: i64,
    group: i64,
    targets: &[i64],
    root: Option<i64>,
) -> Result<bool, DbError> {
    let Some((&first, &last)) = targets.first().zip(targets.last()) else {
        return Ok(true);
    };
    if !visibility.installed() {
        return Ok(true);
    }
    let marker = if visibility.grant_proven() {
        "/* exact */"
    } else {
        "/* child:m */"
    };
    let rows = visibility.query(
        conn,
        &format!("{THREAD_TARGETS} {marker}"),
        BindMap::from([
            ("first_id".into(), DbValue::I64(first)),
            ("last_id".into(), DbValue::I64(last)),
            ("channel_id".into(), DbValue::I64(channel)),
            ("group_id".into(), DbValue::I64(group)),
        ]),
        viewer,
        Some(channel),
    )?;
    // 所有目标均须查回且各自满足单层话题归属约束。
    Ok(rows.len() == targets.len()
        && rows.iter().all(|row| {
            same_topic(
                row_number(row, "MESSAGE_ID"),
                row.get("THREAD_ROOT_ID").and_then(DbValue::as_i64),
                root,
            )
        }))
}

/// 检查被引用消息 `message`（其自身父话题为 `parent`）是否符合本次请求 `requested_root` 的话题层级规则：
/// - 在话题 `root` 内发言时：若引用的是 `root` 自身，则 `root` 必须是顶层消息（`parent == None`，禁止嵌套话题）；
///   若引用的是其他消息，则该消息必须同属于 `root`（`parent == Some(root)`，禁止跨话题引用）。
/// - 在主频道（`requested_root == None`）发言时：仅允许引用顶层消息（`parent == None`）。
fn same_topic(message: i64, parent: Option<i64>, requested_root: Option<i64>) -> bool {
    match requested_root {
        Some(root) if message != root => parent == Some(root),
        _ => parent.is_none(),
    }
}

/// 检查环境变量 `NEKOTRIBE_B22_THREAD_WRITE` 是否允许话题写入（默认启用，仅显式设为 `"0"` 时关闭）。
fn thread_write_enabled() -> bool {
    std::env::var("NEKOTRIBE_B22_THREAD_WRITE").as_deref() != Ok("0")
}

/// 构造话题写入暂不可用的 503 业务错误（错误码 50301）。
fn thread_unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "话题写入暂不可用")
}

/// 构造拒绝保留独立转发字段的 400 错误。
fn reserved_forward() -> ApiError {
    ApiError::bad_request("不支持独立转发")
}

/// 解析并校验发送消息的 JSON 请求体。
///
/// 规则：
/// - `forward_from_message_id` 只要键存在（即便值为 `null`）即记为 `reserved_forward`，并在候选模式直接报错；
/// - `thread_root_id`、`reply_to_message_id`、`media_ids` 元素均需落在 JS 安全正整数范围；
/// - `content` 按 JS `trim` 语义裁剪首尾空白（保留 U+0085、剔除 BOM U+FEFF），长度不超过 4000 字节；
/// - `media_ids` 最多 32 项且不允许重复；文本与附件不可同时为空。
fn parse(raw: &[u8], candidate: bool) -> Result<Input, ApiError> {
    let body: Value =
        serde_json::from_slice(raw).map_err(|_| ApiError::bad_request("请求体格式错误"))?;
    let body = body
        .as_object()
        .ok_or_else(|| ApiError::bad_request("请求体格式错误"))?;
    // 只要键名存在即判定命中保留字段，不区分值类型。
    let has_forward = body.contains_key("forward_from_message_id");
    if has_forward && candidate {
        return Err(reserved_forward());
    }
    let thread_root = body
        .get("thread_root_id")
        .map(|value| {
            value
                .as_i64()
                .filter(|id| (1..=9_007_199_254_740_991).contains(id))
                .ok_or_else(|| ApiError::bad_request("thread_root_id 参数错误"))
        })
        .transpose()?;
    let content = match body.get("content") {
        None | Some(Value::Null) => "",
        Some(value) => value
            .as_str()
            .ok_or_else(|| ApiError::bad_request("content 参数错误"))?,
    }
    // 复刻 ECMAScript `String.prototype.trim` 空白集合，避免把 NEL（U+0085）误删并兼容移除 BOM。
    .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}');
    if content.len() > 4000 {
        return Err(ApiError::bad_request("content 超过最大长度"));
    }
    // 解析整数型 ID：通过 f64 检查确保为无小数部分且在 `1..=2^53-1` 内的 JSON 数字。
    let id = |value: &Value| {
        value
            .as_f64()
            .filter(|v| (1.0..=9_007_199_254_740_991.0).contains(v) && v.fract() == 0.0)
            .map(|v| v as i64)
    };
    let reply = body
        .get("reply_to_message_id")
        .filter(|v| !v.is_null())
        .map(|v| id(v).ok_or_else(|| ApiError::bad_request("reply_to_message_id 参数错误")))
        .transpose()?;
    let mut media = Vec::new();
    if let Some(value) = body.get("media_ids") {
        let invalid = || ApiError::bad_request("media_ids 参数错误");
        let items = value
            .as_array()
            .filter(|items| items.len() <= 32)
            .ok_or_else(invalid)?;
        let mut seen = HashSet::new();
        for value in items {
            let id = id(value)
                .filter(|id| seen.insert(*id))
                .ok_or_else(invalid)?;
            media.push(id);
        }
    }
    if content.is_empty() && media.is_empty() {
        return Err(ApiError::bad_request("消息内容或附件不能为空"));
    }
    Ok(Input {
        content: content.to_owned(),
        reply,
        media,
        thread_root,
        reserved_forward: has_forward,
    })
}

/// Axum HTTP 处理器：在指定群组频道发送一条聊天消息（支持文本、回复、媒体附件与话题回复）。
///
/// 副作用：数据库提交成功后会通知未读计数模块失效对应频道受众，并尽力向通知总线推送实时聊天事件；
/// 响应头强制设置 `Cache-Control: private, no-store`。
pub(crate) async fn send(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        // 解析登录态与路径中的 `channel_id`。
        let (user, channel) =
            crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
        let bytes = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体格式错误"))?;
        let input = parse(&bytes, candidate_enabled())?;
        let thread_requested = input.thread_root.is_some();
        let outcome = state
            .repository
            .send_chat_message(user, channel, input, &state.storage_urls)
            .await
            .map_err(|_| {
                // 话题写入遇到仓储/schema 异常时降级返回 50301，普通消息返回 500。
                if thread_requested {
                    thread_unavailable()
                } else {
                    ApiError::server_error("服务器内部错误")
                }
            })?;
        let message = match outcome {
            Outcome::Created(message) => message,
            Outcome::PublishForbidden => {
                return Err(ApiError::forbidden(
                    crate::moderation::publish_policy::message(),
                ))
            }
            Outcome::Forbidden => return Err(ApiError::forbidden("无权访问该聊天频道")),
            Outcome::CannotSpeak => return Err(ApiError::forbidden("当前群组状态不允许发送消息")),
            Outcome::Unsupported => {
                return Err(ApiError::bad_request("该频道类型暂不支持文字消息"))
            }
            Outcome::InvalidReply => return Err(ApiError::bad_request("回复消息不存在")),
            Outcome::InvalidThreadTarget => return Err(ApiError::not_found("聊天消息不存在")),
            Outcome::ThreadUnavailable => return Err(thread_unavailable()),
            Outcome::ReservedForward => return Err(reserved_forward()),
            Outcome::InvalidMedia => return Err(ApiError::bad_request("附件不存在或无权使用")),
        };
        // 触发频道未读受众刷新事件。
        if let Some(id) = message["message_id"].as_u64() {
            crate::unread_events::audience_changed(crate::unread_events::Audience::ChannelMessage(
                channel, id,
            ));
        }
        // 实时投递采用尽力而为策略：广播通道故障仅记日志告警，不影响已持久化的创建结果。
        if let Some(publisher) = &state.notification_publisher {
            if publisher
                .publish_chat_message(channel, &message)
                .await
                .is_err()
            {
                tracing::warn!("chat message delivery unavailable");
            }
        }
        Ok(Json(V2Response::ok_with_message(
            message,
            "chat message created",
        )))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_optional_thread_id_and_rejects_reserved_field_by_presence() {
        assert_eq!(
            parse(br#"{"content":"hi","thread_root_id":4}"#, true)
                .unwrap()
                .thread_root,
            Some(4),
        );
        for body in [
            br#"{"content":"hi","thread_root_id":null}"#.as_slice(),
            br#"{"content":"hi","thread_root_id":0}"#,
            br#"{"content":"hi","thread_root_id":9007199254740992}"#,
            br#"{"forward_from_message_id":4}"#,
            br#"{"content":"hi","forward_from_message_id":4}"#,
            br#"{"content":"hi","forward_from_message_id":null}"#,
        ] {
            assert!(parse(body, true).is_err());
        }
        assert!(
            parse(
                br#"{"content":"legacy","forward_from_message_id":null}"#,
                false
            )
            .unwrap()
            .reserved_forward
        );
    }

    #[test]
    fn rejects_nested_roots_and_cross_thread_quotes() {
        assert!(same_topic(4, None, Some(4)));
        assert!(same_topic(8, Some(4), Some(4)));
        assert!(!same_topic(4, Some(2), Some(4)));
        assert!(!same_topic(8, Some(2), Some(4)));
        assert!(!same_topic(8, None, Some(4)));
        assert!(!same_topic(8, Some(4), None));
    }

    #[test]
    fn parses_attachment_only_and_rejects_duplicate_or_invalid_ids() {
        assert_eq!(
            parse(br#"{"media_ids":[8,7]}"#, false).unwrap().media,
            vec![8, 7]
        );
        for input in [
            br#"{"media_ids":[8,8]}"#.as_slice(),
            br#"{"content":"hi","reply_to_message_id":1.5}"#,
            br#"{"content":" "}"#,
        ] {
            assert!(parse(input, false).is_err());
        }
    }
}
