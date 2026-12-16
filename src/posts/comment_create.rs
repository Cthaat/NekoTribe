// 帖子评论创建模块：处理 `POST /api/v2/posts/{id}/comments`。
// 负责参数与正文校验、调用仓库落库评论（含发帖策略与父评论校验）、向帖子作者及被回复父评论作者
// 持久化并推送实时通知，最后补全规范化作者头像与 `viewer_state` 返回完整评论 DTO。
use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::Request,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::Value;
use serde_json::{json, Map};

/// 评论创建事务返回状态：覆盖发布受限、成功创建以及帖子/父评论/评论不可访问等分支。
#[derive(Debug, PartialEq)]
pub enum CommentCreation {
    PublishForbidden,
    Created(Value),
    PostUnavailable,
    ParentUnavailable,
    CommentUnavailable,
}

/// 评论落库后用于构建通知文案与 JSON 元数据的上下文（评论者昵称、帖子作者及双方摘要）。
#[derive(Clone, Debug)]
pub struct CommentNoticeContext {
    pub actor_name: String,
    pub post_author: Option<u64>,
    pub comment_excerpt: String,
    pub post_excerpt: String,
}
/// 被回复父评论的通知上下文（父评论作者 ID 与父评论摘要）。
#[derive(Clone, Debug)]
pub struct CommentParentNotice {
    pub author: Option<u64>,
    pub excerpt: String,
}
/// 待写入通知表的单条评论/回复通知载荷。
#[derive(Clone, Debug)]
pub struct CommentNoticeInput {
    pub recipient: u64,
    pub actor: u64,
    pub comment_id: u64,
    pub title: String,
    pub message: String,
    pub metadata_json: String,
}
/// 通知写入成功后的索引句柄，包含接收者 ID、通知 ID 以及是否允许触发实时推送。
#[derive(Clone, Debug)]
pub struct StoredCommentNotification {
    pub recipient: u64,
    pub id: u64,
    pub push_enabled: bool,
}

/// 解析可选的 `parent_comment_id`：支持 `null`/空串（顶级评论）、无前导零数字字符串或 JS 安全范围内的整型数字。
fn parent_id(value: Option<&Value>) -> Result<Option<u64>, ApiError> {
    let error = || ApiError::bad_request("parent_comment_id 参数错误");
    let number = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(s)) if s.is_empty() => return Ok(None),
        Some(Value::String(s)) => {
            if s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) {
                return Err(error());
            }
            s.parse::<u64>().map_err(|_| error())?
        }
        Some(Value::Number(n)) => {
            let n = n
                .as_f64()
                .filter(|v| *v >= 1.0 && *v <= 9_007_199_254_740_991.0 && v.fract() == 0.0)
                .ok_or_else(error)?;
            n as u64
        }
        _ => return Err(error()),
    };
    if number == 0 || number > 9_007_199_254_740_991 {
        return Err(error());
    }
    Ok(Some(number))
}

/// HTTP 处理器入口：创建帖子评论，并统一追加 `Cache-Control: private, no-store` 防止响应被缓存。
pub(crate) async fn create(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    request: Request<Body>,
) -> Response {
    let mut response = create_inner(state, raw, request).await.into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response
}
/// 评论创建核心流程：鉴权与请求校验 -> 落库评论 -> 发送帖子作者与父评论作者通知 -> 拼装作者与视角状态。
async fn create_inner(
    state: NativeState,
    raw: String,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let (user, post) =
        crate::posts::bookmark::interaction_identity(&state, &raw, &parts.headers).await?;
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = crate::auth::login::request_body(&parts.headers, &bytes)?;
    let parent = parent_id(body.get("parent_comment_id"))?;
    let raw_content = crate::auth::login::scalar(body.get("content"));
    let content = crate::auth::login::js_trim(&raw_content);
    if content.is_empty() {
        return Err(ApiError::bad_request("content 不能为空"));
    }
    let mut comment = match state
        .repository
        .create_post_comment(user, post, content, parent)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
    {
        CommentCreation::Created(value) => value,
        CommentCreation::PublishForbidden => return Err(ApiError::forbidden(crate::moderation::publish_policy::message())),
        CommentCreation::PostUnavailable => return Err(ApiError::not_found("帖子不存在")),
        CommentCreation::ParentUnavailable => return Err(ApiError::not_found("父评论不存在")),
        CommentCreation::CommentUnavailable => return Err(ApiError::not_found("评论不存在")),
    };
    let comment_id = comment
        .get("comment_id")
        .and_then(Value::as_u64)
        .ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
    let notice = state
        .repository
        .comment_notice_context(user, post, comment_id)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    // 通知 1：若帖子作者存在（仓库查询层已排除评论者自评），写入并推送 `comment_created` 通知。
    if let Some(recipient) = notice.post_author {
        let meta=format!("{{\"post_id\":{post},\"target_post_id\":{post},\"comment_id\":{comment_id},\"comment_excerpt\":{},\"post_excerpt\":{},\"event\":\"comment_created\"}}",notice.comment_excerpt,notice.post_excerpt);
        let input = CommentNoticeInput {
            recipient,
            actor: user,
            comment_id,
            title: format!("{} 评论了你的推文", notice.actor_name),
            message: "你的推文收到了一条新评论。".into(),
            metadata_json: meta,
        };
        deliver(&state, &input).await?;
    }
    // 通知 2：若为楼中楼回复，且父评论作者与帖子作者不同，额外发送 `comment_reply` 避免同一用户收到双份提醒。
    if let Some(parent) = parent {
        let parent_notice = state
            .repository
            .comment_parent_notice(parent, notice.post_author)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        if let Some(recipient) = parent_notice
            .author
            .filter(|id| Some(*id) != notice.post_author)
        {
            let meta=format!("{{\"post_id\":{post},\"target_post_id\":{post},\"comment_id\":{comment_id},\"parent_comment_id\":{parent},\"comment_excerpt\":{},\"parent_comment_excerpt\":{},\"post_excerpt\":{},\"event\":\"comment_reply\"}}",notice.comment_excerpt,parent_notice.excerpt,notice.post_excerpt);
            let input = CommentNoticeInput {
                recipient,
                actor: user,
                comment_id,
                title: format!("{} 回复了你的评论", notice.actor_name),
                message: "你的评论收到了一条新回复。".into(),
                metadata_json: meta,
            };
            deliver(&state, &input).await?;
        }
    }
    // 剥离仓库返回的扁平内部字段，校验作者一致后替换为带规范化头像 URL 的嵌套 `author` 与 `viewer_state`。
    let object = comment
        .as_object_mut()
        .ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
    if object.remove("author_id").and_then(|v| v.as_u64()) != Some(user) {
        return Err(ApiError::server_error("服务器内部错误"));
    }
    object.remove("is_liked");
    let mut author = state
        .repository
        .read_post_author(Some(user), user)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .ok_or_else(|| ApiError::not_found("用户不存在"))?;
    let avatar = author
        .get("avatar_url")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let avatar = state
        .storage_urls
        .normalize_avatar(avatar)
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    author
        .as_object_mut()
        .ok_or_else(|| ApiError::server_error("服务器内部错误"))?
        .insert("avatar_url".into(), avatar.into());
    object.insert("author".into(), author);
    object.insert(
        "viewer_state".into(),
        json!({"is_liked":false,"can_delete":true}),
    );
    Ok(Json(V2Response::ok_with_message(comment, "comment created")).into_response())
}
/// 持久化单条评论通知，并在回读水合后按接收者推送开关向实时推送通道发布 `notification_created` 事件。
async fn deliver(state: &NativeState, input: &CommentNoticeInput) -> Result<(), ApiError> {
    let stored = state
        .repository
        .store_comment_notification(input)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    if let Some(stored) = stored {
        if let Some(mut item) = state
            .repository
            .read_notification(stored.recipient, stored.id)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            crate::notifications::hydrate_notification(state, stored.recipient, &mut item).await?;
            if stored.push_enabled {
                let mut data = Map::new();
                data.insert("notification".into(), item);
                data.insert("notification_type".into(), "comment".into());
                let sent = match &state.notification_publisher {
                    Some(p) => p
                        .publish(stored.recipient, "notification_created", &data)
                        .await
                        .is_ok(),
                    None => false,
                };
                // 实时通道不可用时仅输出日志而不报错，确保已提交的评论与站内通知落盘不受影响。
                if !sent {
                    eprintln!("notification delivery unavailable");
                }
            }
        }
    }
    Ok(())
}
