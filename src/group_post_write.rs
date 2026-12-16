// 群组帖子写操作与发帖通知分发模块。
// 覆盖群内发帖、软删除、置顶切换及点赞/取消点赞四类事务写入，协同媒体行锁、投票与 Markdown 挂载、
// 双向拉黑可见性校验以及发布风控策略，并在发帖提交后异步向符合条件的群成员投递新帖通知。

use crate::{
    auth::{
        session_list::SessionPage,
        session_repository::{row_number, row_text, SessionExecutor},
        sessions::{NativeState, SessionStoreError},
        storage_urls::StorageUrlPolicy,
    },
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_history::query,
    group_content,
    httpx::{errors::ApiError, response::V2Response},
    posts::{
        create_notification::{self, NotificationContext, PostNoticeInput},
        markdown, poll_http, polls,
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, Method},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 群组帖子写入动作枚举，对应四类 HTTP 写接口。
pub enum Action {
    /// 发布新群组帖子（可附带媒体、公告标记、投票草案及 Markdown 正文）。
    Create {
        content: String,
        media: String,
        announcement: bool,
        poll: Option<polls::Draft>,
        markdown: Option<String>,
    },
    /// 软删除群组帖子并记录可选删除原因。
    Delete {
        reason: String,
    },
    /// 切换帖子置顶状态（true 置顶，false 取消置顶）。
    Pin(bool),
    /// 切换帖子点赞状态（true 点赞，false 取消点赞）。
    Like(bool),
}

/// 群组帖子写事务请求载荷（创建场景下 `post` 为 0）。
pub struct Request {
    pub group: u64,
    pub post: u64,
    pub action: Action,
}

/// 群组帖子写事务执行结果，供路由层映射具体 HTTP 错误码与提示。
pub enum Outcome {
    /// 写入成功并携带规范化返回数据（创建时为完整帖子详情，其余操作为对应状态快照）。
    Saved(Value),
    /// 目标群组不存在、未激活、已删除或当前用户无权查看。
    MissingGroup,
    /// 引用的托管附件不存在、未就绪或已被删除。
    MissingMedia,
    /// 规范化后的媒体 URL 列表超出长度限制或包含非法逗号分隔符。
    InvalidMedia,
    /// 账号触发全局发布限制策略（如禁言/封禁发布权限）。
    PublishForbidden,
    /// 投票相关数据库表结构未就绪，无法附带投票。
    PollUnavailable,
    /// 投票截止时间不晚于数据库当前时间，被拒绝挂载。
    PollCutoff,
    /// Markdown 扩展表结构未就绪，无法附带 Markdown 正文。
    MarkdownUnavailable,
    /// 目标帖子不存在、已删除或因作者拉黑/停用对当前用户不可见。
    MissingPost,
    /// 缺少发帖、发公告、置顶或删帖权限，携带具体中文拒绝原因。
    Forbidden(&'static str),
}

/// 事务内建帖复用的规范化输入结构。
#[derive(Clone)]
pub(crate) struct PostInput {
    pub(crate) content: String,
    pub(crate) media: String,
    pub(crate) announcement: bool,
    pub(crate) poll: Option<polls::Draft>,
    pub(crate) markdown: Option<String>,
}

/// 事务内建帖结果：返回新生成的 `post_id` 或业务拒绝原因。
pub(crate) enum Creation {
    Created(i64),
    Rejected(Outcome),
}

/// 锁定活跃且未删除的群组主行（FOR UPDATE），串行化同群组写操作并防止并发解散。
pub(crate) const LOCK: &str = "SELECT group_id FROM n_groups WHERE group_id=:group_id AND is_active=1 AND is_deleted=0 FOR UPDATE";
/// 调用 Oracle 权限函数校验用户是否可查看群组。
const VIEW: &str = "SELECT fn_can_view_group(:user_id,:group_id) AS allowed FROM dual";
/// 调用 Oracle 权限函数校验用户是否可在群组内发帖。
pub(crate) const POST: &str = "SELECT fn_can_post_in_group(:user_id,:group_id) AS allowed FROM dual";
/// 调用 Oracle 权限函数校验用户是否具备版主（moderator）及以上管理权限。
pub(crate) const MODERATE: &str =
    "SELECT fn_has_group_permission(:user_id,:group_id,'moderator') AS allowed FROM dual";
/// 校验作者账号处于活跃状态，且与查看者之间不存在双向拉黑记录。
const AUTHOR_VISIBLE: &str = "SELECT 1 AS visible FROM n_users u
WHERE u.user_id=:author_id AND u.is_active=1
  AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id=:viewer_id AND b.target_user_id=u.user_id)
       OR (b.target_user_id=:viewer_id AND b.user_id=u.user_id))";

/// 查询群组内未删除帖子的作者 ID。
pub(crate) const AUTHOR: &str = "SELECT author_id FROM n_group_posts WHERE group_id=:group_id AND post_id=:post_id AND is_deleted=0";
/// 写入新的群组帖子记录。
const INSERT: &str =
    "INSERT INTO n_group_posts (post_id,group_id,author_id,content,media_urls,is_announcement)
VALUES (:post_id,:group_id,:user_id,:content,:media_urls,:is_announcement)";
/// 软删除帖子并记录操作者与删除原因，条件中限定仅未删除帖子可更新。
const DELETE: &str =
    "UPDATE n_group_posts SET is_deleted=1,deleted_by=:user_id,delete_reason=:reason
WHERE group_id=:group_id AND post_id=:post_id AND is_deleted=0";
/// 更新未删除帖子的置顶标记。
const PIN: &str = "UPDATE n_group_posts SET is_pinned=:is_pinned
WHERE group_id=:group_id AND post_id=:post_id AND is_deleted=0";
/// 幂等写入点赞记录（通过 NOT EXISTS 防止重复点赞触发主键冲突）。
const LIKE: &str = "INSERT INTO n_group_post_likes (post_id,user_id)
SELECT :post_id,:user_id FROM dual WHERE NOT EXISTS
(SELECT 1 FROM n_group_post_likes WHERE post_id=:post_id AND user_id=:user_id)";
/// 取消点赞并删除对应点赞记录。
const UNLIKE: &str = "DELETE FROM n_group_post_likes WHERE post_id=:post_id AND user_id=:user_id";

/// 构造整型 SQL 绑定参数键值对。
pub(crate) fn number(key: &str, value: i64) -> (String, DbValue) {
    (key.into(), DbValue::I64(value))
}

/// 构造文本 SQL 绑定参数键值对，空字符串统一映射为 `DbValue::Null`。
fn text(key: &str, value: String) -> (String, DbValue) {
    (
        key.into(),
        if value.is_empty() {
            DbValue::Null
        } else {
            DbValue::String(value)
        },
    )
}

/// 在连接上执行群组权限函数查询，判断 `ALLOWED == 1`。
pub(crate) fn permission(
    conn: &oracle::Connection,
    sql: &str,
    group: i64,
    actor: i64,
) -> Result<bool, DbError> {
    permission_in_transaction(&OracleTx::new(conn), sql, group, actor)
}

/// 在给定事务上下文内执行群组权限查询，缺失返回行视为数据库结构未就绪。
fn permission_in_transaction(tx: &impl Transaction, sql: &str, group: i64, actor: i64) -> Result<bool, DbError> {
    let rows = tx.query(
        sql,
        BindMap::from([number("group_id", group), number("user_id", actor)]),
    )?;
    let row = rows.first().ok_or(DbError::SchemaNotReady)?;
    Ok(row_number(row, "ALLOWED") == 1)
}

/// 校验作者对当前查看者可见（作者账号活跃且双方无拉黑关系）。
pub(crate) fn author_visible(conn: &oracle::Connection, viewer: i64, author: i64) -> Result<bool, DbError> {
    let rows = query(
        conn,
        AUTHOR_VISIBLE,
        BindMap::from([number("viewer_id", viewer), number("author_id", author)]),
    )?;
    Ok(!rows.is_empty())
}

/// 锁定群组行并校验查看权限；群组不存在或无权查看统一返回 false 以避免泄露私密群存在性。
pub(crate) fn lock_group(
    conn: &oracle::Connection,
    group: i64,
    actor: i64,
) -> Result<bool, DbError> {
    lock_group_in_transaction(&OracleTx::new(conn), group, actor)
}

/// 在事务内先锁群组主行再核验查看权限。
fn lock_group_in_transaction(tx: &impl Transaction, group: i64, actor: i64) -> Result<bool, DbError> {
    let rows = tx.query(LOCK, BindMap::from([number("group_id", group)]))?;
    Ok(!rows.is_empty() && permission_in_transaction(tx, VIEW, group, actor)?)
}

/// 执行建帖前置权限与风控检查：群组可见加锁 -> 发帖权 -> 公告所需的版主权 -> 全局发布策略。
pub(crate) fn check_create_permissions(
    tx: &impl Transaction,
    actor: i64,
    group: i64,
    announcement: bool,
) -> Result<Option<Outcome>, DbError> {
    if !lock_group_in_transaction(tx, group, actor)? {
        return Ok(Some(Outcome::MissingGroup));
    }
    if !permission_in_transaction(tx, POST, group, actor)? {
        return Ok(Some(Outcome::Forbidden("无权发帖")));
    }
    if announcement && !permission_in_transaction(tx, MODERATE, group, actor)? {
        return Ok(Some(Outcome::Forbidden("无权发布公告")));
    }
    if !crate::moderation::publish_policy::allowed(actor, |sql, binds| tx.query(sql, binds))? {
        return Ok(Some(Outcome::PublishForbidden));
    }
    Ok(None)
}

/// 在调用方事务内完成群组帖子创建：校验权限与扩展表可用性、加锁规范化托管媒体、
/// 写入主表并按需挂载投票与 Markdown 正文。
pub(crate) fn create_in_transaction(
    tx: &impl Transaction,
    actor: i64,
    group: i64,
    input: PostInput,
    storage: &StorageUrlPolicy,
) -> Result<Creation, DbError> {
    if let Some(outcome) = check_create_permissions(tx, actor, group, input.announcement)? {
        return Ok(Creation::Rejected(outcome));
    }
    // 若附带投票或 Markdown，先验证对应扩展表结构已在目标库就绪。
    if input.poll.is_some() && polls::require_schema(tx).is_err() {
        return Ok(Creation::Rejected(Outcome::PollUnavailable));
    }
    if input.markdown.is_some() && markdown::require_schema(tx).is_err() {
        return Ok(Creation::Rejected(Outcome::MarkdownUnavailable));
    }
    // 锁定所有属于平台对象存储的媒体资产并替换为规范化公网 URL，防止并发删除或引用私密/临时文件。
    let mut urls: Vec<_> = input.media.split(',').map(str::to_owned).collect();
    if !crate::group_settings::lock_group_media_urls(tx, &mut urls, storage)? {
        return Ok(Creation::Rejected(Outcome::MissingMedia));
    }
    let media = urls.join(",");
    // 二次防御：规范化后的 URL 拼接长度不得超过列上限，且单个 URL 不得含逗号分隔符。
    if media.len() > 2000 || urls.iter().any(|url| url.contains(',')) {
        return Ok(Creation::Rejected(Outcome::InvalidMedia));
    }
    // 申请安全整数范围内的帖子主键。
    let rows = tx.query("SELECT seq_group_post_id.NEXTVAL AS id FROM dual", BindMap::new())?;
    let post = rows.first().and_then(|row| row.get("ID")).and_then(DbValue::as_i64)
        .filter(|id| (1..=9_007_199_254_740_991).contains(id))
        .ok_or(DbError::SchemaNotReady)?;
    write_one(tx, INSERT, BindMap::from([
        number("post_id", post), number("group_id", group), number("user_id", actor),
        text("content", input.content), text("media_urls", media),
        number("is_announcement", i64::from(input.announcement)),
    ]))?;
    // 挂载投票时由数据库复核截止时间必须晚于当前时间。
    if let Some(poll) = input.poll {
        if !polls::attach(tx, polls::Target::Group { group_id: group, post_id: post }, &poll)? {
            return Ok(Creation::Rejected(Outcome::PollCutoff));
        }
    }
    if let Some(body) = &input.markdown {
        markdown::attach(tx, markdown::Source::GroupPost(post), body)?;
    }
    Ok(Creation::Created(post))
}

/// 群组帖子写操作统一事务入口：根据 `Action` 分派建帖、软删、置顶或点赞，
/// 仅在返回 `Outcome::Saved` 时提交事务，其余业务拒绝与错误均显式回滚。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    request: Request,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let id = |value| i64::try_from(value).map_err(|_| DbError::SchemaNotReady);
    let (actor, group, post) = (id(viewer)?, id(request.group)?, id(request.post)?);
    let tx = OracleTx::new(conn);
    let result = (|| {
        if let Action::Create {
            content,
            media,
            announcement,
            poll,
            markdown,
        } = request.action
        {
            let input = PostInput { content, media, announcement, poll, markdown };
            let post = match create_in_transaction(&tx, actor, group, input, storage)? {
                Creation::Created(post) => post,
                Creation::Rejected(outcome) => return Ok(outcome),
            };
            // 在同一未提交事务连接上立即回读完整帖子详情，确保返回结构与查询接口一致。
            let detail = group_content::execute(
                conn,
                viewer,
                group_content::Request {
                    group: request.group,
                    post: post as u64,
                    comment: 0,
                    comments: false,
                    page: SessionPage {
                        page: 1.0,
                        page_size: 1.0,
                        start: 1.0,
                        end: 1.0,
                    },
                    order: "all".into(),
                },
                storage,
            )?;
            return match detail {
                group_content::Outcome::Found(detail, _) => Ok(Outcome::Saved(detail)),
                group_content::Outcome::PollUnavailable => Ok(Outcome::PollUnavailable),
                group_content::Outcome::MarkdownUnavailable => Ok(Outcome::MarkdownUnavailable),
                _ => Err(DbError::SchemaNotReady),
            };
        }

        // 针对已有帖子的修改操作：先锁群组并核验帖子未删除，再根据动作执行作者可见性与管理权限校验。
        if !lock_group(conn, group, actor)? {
            return Ok(Outcome::MissingGroup);
        }
        let scoped = BindMap::from([number("group_id", group), number("post_id", post)]);
        let authors = query(conn, AUTHOR, scoped.clone())?;
        let Some(row) = authors.first() else {
            return Ok(Outcome::MissingPost);
        };
        let author = row_number(row, "AUTHOR_ID");
        // 置顶开启与点赞/取消点赞要求作者对操作者可见（未被停用且无双向拉黑）；取消置顶与删帖不受拉黑阻断。
        let check_visibility = matches!(&request.action, Action::Pin(true) | Action::Like(_));
        if check_visibility && !author_visible(conn, actor, author)? {
            return Ok(Outcome::MissingPost);
        }
        // 置顶始终需要版主权限；删帖允许作者自删，非作者则要求版主权限。
        let denied = match request.action {
            Action::Pin(_) => Some("无权置顶帖子"),
            Action::Delete { .. } if row_number(row, "AUTHOR_ID") != actor => Some("无权删除帖子"),
            _ => None,
        };
        if let Some(message) = denied {
            if !permission(conn, MODERATE, group, actor)? {
                return Ok(Outcome::Forbidden(message));
            }
        }
        let mut binds = scoped;
        let data = match request.action {
            Action::Delete { reason } => {
                binds.extend([number("user_id", actor), text("reason", reason)]);
                write_one(&tx, DELETE, binds)?;
                Value::Null
            }
            Action::Pin(pin) => {
                binds.insert("is_pinned".into(), DbValue::I64(i64::from(pin)));
                write_one(&tx, PIN, binds)?;
                json!({"post_id":post,"is_pinned":pin})
            }
            Action::Like(liked) => {
                tx.execute(
                    if liked { LIKE } else { UNLIKE },
                    BindMap::from([number("post_id", post), number("user_id", actor)]),
                )?;
                // 写完点赞关系后读取数据库触发器/计数器维护的最新 likes_count。
                let counts = query(
                    conn,
                    "SELECT likes_count FROM n_group_posts WHERE post_id=:post_id",
                    BindMap::from([number("post_id", post)]),
                )?;
                let count = counts.first().ok_or(DbError::SchemaNotReady)?;
                json!({"post_id":post,"is_liked":liked,"likes_count":row_number(count,"LIKES_COUNT")})
            }
            Action::Create { .. } => return Err(DbError::SchemaNotReady),
        };
        // 提交前再次复核作者可见性，防止事务执行期间并发拉黑导致越权落库。
        if check_visibility && !author_visible(conn, actor, author)? {
            return Ok(Outcome::MissingPost);
        }
        Ok(Outcome::Saved(data))
    })();
    // 仅在写入成功时提交，否则回滚释放群组与帖子相关锁。
    match result {
        Ok(value @ Outcome::Saved(_)) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(value)
        }
        other => {
            tx.rollback()?;
            other
        }
    }
}

/// 路由层内部操作类型标记，用于指导请求体解析与成功响应文案。
#[derive(Clone, Copy)]
enum Operation {
    Create,
    Delete,
    Pin,
    Like(bool),
}

/// 解析并校验群组帖子写接口的 JSON 请求体；删除操作允许纯空白请求体视作未填写删除原因。
fn parse(operation: Operation, raw: &[u8]) -> Result<Action, ApiError> {
    let error = |key| ApiError::bad_request(format!("{key} 参数错误"));
    if matches!(operation, Operation::Delete)
        && raw
            .iter()
            .all(|&b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
    {
        return Ok(Action::Delete {
            reason: String::new(),
        });
    }
    let bad_body = || ApiError::bad_request("请求体必须是 JSON 对象");
    let value: Value = serde_json::from_slice(raw).map_err(|_| bad_body())?;
    let body = value.as_object().ok_or_else(bad_body)?;
    match operation {
        Operation::Create => {
            let content = body
                .get("content")
                .and_then(Value::as_str)
                .map(crate::group_settings::trim)
                .filter(|s| !s.is_empty() && s.len() <= 4000)
                .ok_or_else(|| error("content"))?;
            let announcement = match body.get("is_announcement") {
                None => false,
                Some(value) => value.as_bool().ok_or_else(|| error("is_announcement"))?,
            };
            let mut media = Vec::new();
            if let Some(urls) = body.get("media_urls") {
                for value in urls.as_array().ok_or_else(|| error("media_urls"))? {
                    let url = value
                        .as_str()
                        .filter(|s| !s.contains(','))
                        .ok_or_else(|| error("media_urls"))?;
                    let url = crate::group_settings::trim(url);
                    if !url.is_empty() {
                        media.push(url);
                    }
                }
            }
            let media = media.join(",");
            if media.len() > 2000 {
                return Err(error("media_urls"));
            }
            Ok(Action::Create {
                content: content.into(),
                media,
                announcement,
                poll: body
                    .get("poll")
                    .map(|value| polls::parse_draft(&value.to_string()))
                    .transpose()?,
                markdown: body.get("markdown").map(markdown::parse_value).transpose()?,
            })
        }
        Operation::Delete => {
            let reason = match body.get("reason") {
                None | Some(Value::Null) => "",
                Some(value) => value
                    .as_str()
                    .filter(|s| s.len() <= 200)
                    .ok_or_else(|| error("reason"))?,
            };
            Ok(Action::Delete {
                reason: reason.into(),
            })
        }
        Operation::Pin => Ok(Action::Pin(
            body.get("is_pinned")
                .and_then(Value::as_bool)
                .ok_or_else(|| error("is_pinned"))?,
        )),
        Operation::Like(liked) => Ok(Action::Like(liked)),
    }
}

/// 统一处理群组帖子四类写路由的 HTTP 流程：身份与路径 ID 校验、请求体读取解析、
/// 执行数据库事务、错误映射及发帖后的异步群成员通知，最终附加 `private, no-store` 响应头。
async fn route(
    state: NativeState,
    headers: HeaderMap,
    group: String,
    post: Option<String>,
    operation: Operation,
    body: Body,
) -> Response {
    let result = async {
        let (actor, group) =
            crate::posts::bookmark::interaction_identity(&state, &group, &headers).await?;
        let post = post
            .as_deref()
            .map(group_content::parse_post_id)
            .transpose()?
            .unwrap_or_default();
        let action = if let Operation::Like(liked) = operation {
            Action::Like(liked)
        } else {
            let bytes = to_bytes(body, 1 << 20)
                .await
                .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
            parse(operation, &bytes)?
        };
        let outcome = state
            .repository
            .write_group_post(
                actor,
                Request {
                    group,
                    post,
                    action,
                },
                &state.storage_urls,
            )
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        let data = match outcome {
            Outcome::Saved(value) => value,
            Outcome::MissingGroup => return Err(ApiError::not_found("群组不存在")),
            Outcome::MissingMedia => return Err(ApiError::bad_request("群组附件不存在或已删除")),
            Outcome::InvalidMedia => return Err(ApiError::bad_request("media_urls 参数错误")),
            Outcome::MissingPost => return Err(ApiError::not_found("群组帖子不存在")),
            Outcome::PollUnavailable => return Err(poll_http::unavailable()),
            Outcome::PollCutoff => return Err(ApiError::bad_request("投票截止时间必须晚于当前时间")),
            Outcome::MarkdownUnavailable => return Err(markdown::unavailable()),
            Outcome::PublishForbidden => {
                return Err(ApiError::forbidden(
                    crate::moderation::publish_policy::message(),
                ))
            }
            Outcome::Forbidden(message) => return Err(ApiError::unprocessable(message)),
        };
        let message = match operation {
            Operation::Create => {
                // 发帖成功后尽力推送群成员通知，通知链路失败仅记录错误不影响主写入成功返回。
                if notify(&state, actor, group, &data).await.is_err() {
                    eprintln!("group post notification unavailable");
                }
                "group post created"
            }
            Operation::Delete => "group post deleted",
            Operation::Pin => "pin status updated",
            Operation::Like(_) => "success",
        };
        Ok::<_, ApiError>(Json(V2Response::ok_with_message(data, message)))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 发布群组帖子 HTTP 路由入口。
pub(crate) async fn create(
    State(state): State<NativeState>,
    Path(group): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, headers, group, None, Operation::Create, body).await
}

/// 软删除群组帖子 HTTP 路由入口。
pub(crate) async fn delete(
    State(state): State<NativeState>,
    Path((group, post)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, headers, group, Some(post), Operation::Delete, body).await
}

/// 切换群组帖子置顶状态 HTTP 路由入口。
pub(crate) async fn pin(
    State(state): State<NativeState>,
    Path((group, post)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    route(state, headers, group, Some(post), Operation::Pin, body).await
}

/// 群组帖子点赞/取消点赞 HTTP 路由入口（POST 表示点赞，其余如 DELETE 表示取消点赞）。
pub(crate) async fn like(
    State(state): State<NativeState>,
    Path((group, post)): Path<(String, String)>,
    headers: HeaderMap,
    method: Method,
) -> Response {
    route(
        state,
        headers,
        group,
        Some(post),
        Operation::Like(method == Method::POST),
        Body::empty(),
    )
    .await
}

/// 群发帖通知接收者信息（含展示用群名与发帖人名称）。
pub struct Recipient {
    pub(crate) id: u64,
    pub(crate) group: String,
    pub(crate) actor: String,
}

/// 查询应接收新群帖通知的活跃成员：排除发帖人本人、已关闭该群通知偏好的成员，以及与作者存在双向拉黑的用户。
const RECIPIENTS: &str = "SELECT m.user_id,g.name,COALESCE(u.display_name,u.username) AS actor_name
FROM n_group_members m
JOIN n_groups g ON g.group_id=m.group_id AND g.is_active=1 AND g.is_deleted=0
JOIN n_group_posts p ON p.group_id=g.group_id AND p.post_id=:post_id AND p.is_deleted=0 AND p.author_id=:actor_id
JOIN n_users u ON u.user_id=:actor_id AND u.is_active=1
JOIN n_users recipient ON recipient.user_id=m.user_id AND recipient.is_active=1
LEFT JOIN n_group_notification_preferences pref ON pref.group_id=g.group_id AND pref.user_id=m.user_id
WHERE g.group_id=:group_id AND m.status='active' AND m.user_id<>:actor_id AND NVL(pref.is_enabled,1)=1
  AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id=m.user_id AND b.target_user_id=:actor_id)
       OR (b.target_user_id=m.user_id AND b.user_id=:actor_id))
ORDER BY m.user_id";

/// 查询指定群帖的通知接收者列表，并按 `user_id` 升序返回。
pub(crate) async fn recipients<E: SessionExecutor>(
    executor: &E,
    actor: u64,
    group: u64,
    post: u64,
) -> Result<Vec<Recipient>, SessionStoreError> {
    let id = |n| i64::try_from(n).map_err(|_| SessionStoreError);
    let rows = executor
        .query(
            RECIPIENTS,
            BindMap::from([
                number("actor_id", id(actor)?),
                number("group_id", id(group)?),
                number("post_id", id(post)?),
            ]),
        )
        .await?;
    rows.iter()
        .map(|row| {
            Ok(Recipient {
                id: u64::try_from(row_number(row, "USER_ID")).map_err(|_| SessionStoreError)?,
                group: row_text(row, "NAME"),
                actor: row_text(row, "ACTOR_NAME"),
            })
        })
        .collect()
}

/// 从建帖返回 JSON 提取 `post_id` 与正文，触发群新帖通知投递。
async fn notify(
    state: &NativeState,
    actor: u64,
    group: u64,
    data: &Value,
) -> Result<(), SessionStoreError> {
    let post = data["post_id"].as_u64().ok_or(SessionStoreError)?;
    let content = data["content"].as_str().unwrap_or_default();
    notify_with(&NotificationContext::from(state), actor, group, post, content).await
}

/// 逐一向符合条件的群成员投递 `group_post` 通知；单个接收者投递失败仅记录日志，不中断其余成员通知。
pub(crate) async fn notify_with(
    context: &NotificationContext<'_>,
    actor: u64,
    group: u64,
    post: u64,
    content: &str,
) -> Result<(), SessionStoreError> {
    let message = notice_excerpt(content);
    for recipient in context
        .repository
        .group_post_recipients(actor, group, post)
        .await?
    {
        let title = notice_title(format!(
            "{} 在 {} 发布了新帖子",
            recipient.actor, recipient.group
        ));
        let input = PostNoticeInput {
            recipient: recipient.id,
            actor,
            resource_id: post,
            kind: "group_post",
            title,
            message: message.clone(),
            metadata_json: json!({"group_id":group,"post_id":post,"event":"group_post_created"})
                .to_string(),
        };
        if create_notification::deliver_with(context, &input).await.is_err() {
            eprintln!("group post notification unavailable for recipient");
        }
    }
    Ok(())
}

/// 按 UTF-16 码元截取最多 120 个单元作为通知摘要（与 JS 字符串截取语义一致）；
/// 若末位恰好截断在 UTF-16 高代理项（0xD800..=0xDBFF），主动弹出以避免生成非法孤立代理字符。
pub(crate) fn notice_excerpt(content: &str) -> String {
    let mut units: Vec<_> = content.encode_utf16().take(120).collect();
    if units
        .last()
        .is_some_and(|unit| (0xd800..=0xdbff).contains(unit))
    {
        units.pop();
    }
    String::from_utf16_lossy(&units)
}

/// 按 UTF-8 字节长度将通知标题截断至不超过 200 字节，逐字符 `pop()` 保证字符边界安全。
pub(crate) fn notice_title(mut title: String) -> String {
    while title.len() > 200 {
        title.pop();
    }
    title
}
