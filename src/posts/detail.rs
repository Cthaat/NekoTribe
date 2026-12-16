// 帖子详情接口与帖子数据水合（hydration）流水线模块。
// 负责处理 `GET /api/v2/posts/{id}` 详情读取、浏览量递增，并向列表与编辑接口提供
// 统一的作者信息、媒体附件、话题标签、@提及用户、投票及 Markdown 长文组装能力。
// 关键不变量：媒体与头像 URL 均需经存储策略标准化；批量加载投票/Markdown 结果数须与输入帖子数一致。

use crate::{
    auth::{
        sessions::{access_token, NativeState},
        TokenKind,
    },
    httpx::{errors::ApiError, response::V2Response},
    media::normalize_attachment_urls,
    posts::{
        markdown, poll_http,
        polls::{History, Poll},
    },
};
use axum::{
    extract::{OriginalUri, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::Value;
/// 构造统一的 500 内部服务错误。
fn failure() -> ApiError {
    ApiError::server_error("服务器内部错误")
}

/// 按当前存储 URL 策略规范化用户对象中的 `avatar_url` 字段。
fn normalize_user(state: &NativeState, user: &mut Value) -> Result<(), ApiError> {
    let avatar = user
        .get("avatar_url")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let avatar = state
        .storage_urls
        .normalize_avatar(avatar)
        .map_err(|_| failure())?;
    user.as_object_mut()
        .ok_or_else(failure)?
        .insert("avatar_url".into(), Value::String(avatar));
    Ok(())
}

/// 处理 `GET /api/v2/posts/{id}`：支持游客与登录用户读取可见帖子详情并累加浏览量。
pub(crate) async fn get_post(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let token = access_token(&headers);
    // 识别查看者身份：未携带 Token 时仅放行规范数字 ID 路径（否则按认证拦截返回 401）；
    // 携带 Token 时校验访问令牌并通过 `touch` 确认会话有效。
    let viewer = if token.is_empty() {
        let segment = uri.path().strip_prefix("/api/v2/posts/").unwrap_or("");
        if segment.is_empty()
            || segment.starts_with('0')
            || !segment.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(ApiError::unauthorized("请先登录"));
        }
        None
    } else {
        let claims = state
            .codec
            .verify(&token, TokenKind::Access, (state.clock)())
            .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
        if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
            return Err(ApiError::unauthorized("Token无效或已过期"));
        };
        Some(claims.user_id)
    };
    // 校验路径参数为无前导零且在 JS 安全整数范围内的正整数。
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::bad_request("id 参数错误"));
    };
    let id = raw
        .parse::<u64>()
        .ok()
        .filter(|x| *x > 0 && *x <= 9_007_199_254_740_991)
        .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
    // 按可见性读取帖子主体，完成全部关联数据水合后再递增浏览量，避免失败请求虚增计数。
    let post = state
        .repository
        .read_visible_post(viewer, id)
        .await
        .map_err(|_| failure())?
        .ok_or_else(|| ApiError::not_found("帖子不存在"))?;
    let post = hydrate_post(&state, viewer, post).await?;
    state
        .repository
        .increment_post_views(id)
        .await
        .map_err(|_| failure())?;
    let mut response = Json(V2Response::ok(post)).into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}

/// 为单条帖子基础 JSON 补齐投票、Markdown 及所有关联详情字段（供详情与编辑回显复用）。
pub(crate) async fn hydrate_post(
    state: &NativeState,
    viewer: Option<u64>,
    post: Value,
) -> Result<Value, ApiError> {
    let mut attached = attached_content(state, viewer, std::slice::from_ref(&post)).await?;
    hydrate_post_details(state, viewer, post, attached.pop().ok_or_else(failure)?).await
}

/// 批量加载后的帖子附加扩展内容（投票与 Markdown 长文），按位置与帖子列表一一对应。
pub(super) struct AttachedContent {
    poll: Option<Poll>,
    markdown: Option<String>,
}

/// 批量读取一组帖子的投票和 Markdown 附加内容，并校验返回条数与输入严格对齐。
///
/// 若底层投票或 Markdown 特性表未就绪，直接返回对应的 503 服务不可用错误。
pub(super) async fn attached_content(
    state: &NativeState,
    viewer: Option<u64>,
    posts: &[Value],
) -> Result<Vec<AttachedContent>, ApiError> {
    if posts.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<_> = posts
        .iter()
        .map(|post| post["post_id"].as_u64().ok_or_else(failure))
        .collect::<Result<_, _>>()?;
    // 批量查询投票历史并校验长度不变量，防止错位挂载到错误帖子上。
    let polls = match state
        .repository
        .read_attached_post_polls(viewer, ids.clone())
        .await
        .map_err(|_| failure())?
    {
        History::Ready(polls) if polls.len() == posts.len() => polls,
        History::Ready(_) => return Err(failure()),
        History::Unavailable => return Err(poll_http::unavailable()),
    };
    // 批量查询 Markdown 长文并校验长度不变量。
    let markdown = match state
        .repository
        .read_attached_post_markdown(ids)
        .await
        .map_err(|_| failure())?
    {
        markdown::History::Ready(rows) if rows.len() == posts.len() => rows,
        markdown::History::Ready(_) => return Err(failure()),
        markdown::History::Unavailable => return Err(markdown::unavailable()),
    };
    Ok(polls
        .into_iter()
        .zip(markdown)
        .map(|(poll, markdown)| AttachedContent { poll, markdown })
        .collect())
}

/// 为单条帖子补全作者资料、标准化媒体附件、话题标签、@提及用户以及预加载的投票/Markdown。
pub(super) async fn hydrate_post_details(
    state: &NativeState,
    viewer: Option<u64>,
    mut post: Value,
    attached: AttachedContent,
) -> Result<Value, ApiError> {
    let id = post
        .get("post_id")
        .and_then(Value::as_u64)
        .ok_or_else(failure)?;
    let author_id = post
        .get("author")
        .and_then(|v| v.get("user_id"))
        .and_then(Value::as_u64)
        .ok_or_else(failure)?;
    // 读取结合 viewer 关系（如关注态）的作者完整信息并规范化头像 URL。
    let mut author = state
        .repository
        .read_post_author(viewer, author_id)
        .await
        .map_err(|_| failure())?
        .ok_or_else(|| ApiError::not_found("用户不存在"))?;
    normalize_user(&state, &mut author)?;
    // 读取附件前确认媒体存储特性就绪，避免媒体表异常时返回残缺附件列表。
    state.repository.media_readiness().await.map_err(|_| {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    })?;
    let mut media = state
        .repository
        .read_post_media(id)
        .await
        .map_err(|_| failure())?;
    for item in &mut media {
        normalize_attachment_urls(&state.storage_urls, item).map_err(|_| failure())?;
    }
    let tags = state
        .repository
        .read_post_tags(id)
        .await
        .map_err(|_| failure())?;
    let mut mentions = state
        .repository
        .read_post_mentions(viewer, id)
        .await
        .map_err(|_| failure())?;
    for user in &mut mentions {
        normalize_user(&state, user)?;
    }
    // 将水合结果写回帖子 JSON 对象；投票与 Markdown 仅在存在时插入键。
    let object = post.as_object_mut().ok_or_else(failure)?;
    object.insert("author".into(), author);
    object.insert("media".into(), media.into());
    object.insert(
        "tags".into(),
        serde_json::to_value(tags).map_err(|_| failure())?,
    );
    object.insert("mentions".into(), mentions.into());
    if let Some(poll) = attached.poll {
        object.insert(
            "poll".into(),
            serde_json::to_value(poll).map_err(|_| failure())?,
        );
    }
    if let Some(body) = attached.markdown {
        object.insert("markdown".into(), Value::String(body));
    }
    Ok(post)
}
