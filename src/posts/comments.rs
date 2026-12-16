// 帖子评论列表查询 HTTP 接口及参数定义模块。
// 核心流程：校验登录用户与帖子 ID -> 解析分页、排序与可选单条评论定位参数 -> 从仓储查询评论列表 -> 逐条水合作者公开资料并组装 `viewer_state` -> 返回带分页元数据的 JSON 响应。
// 关键不变量：传入 `comment_id` 时强制固定单条分页且拒绝重复参数；`sort` 仅在唯一出现时生效，否则回退 `"newest"`；所有响应强制禁止缓存。

use crate::{
    auth::{
        session_list::{session_pagination, SessionPage},
        sessions::NativeState,
    },
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 帖子评论列表查询条件，传递给仓储层 `list_post_comments`。
#[derive(Clone, Debug)]
pub struct CommentListQuery {
    /// 分页偏移与窗口；当指定 `comment_id` 时固定为第 1 页、每页 1 条。
    pub page: SessionPage,
    /// 排序规则（唯一传入时透传，否则默认 `"newest"`）。
    pub sort: String,
    /// 可选的单条评论精确过滤 ID。
    pub comment_id: Option<u64>,
}

/// 评论列表查询 HTTP 入口，包装内部逻辑并统一写入 `Cache-Control: private, no-store`。
pub(crate) async fn list_comments(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    let mut response = list_comments_inner(state, uri, raw, headers)
        .await
        .into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    response
}

/// 执行评论列表查询、参数解析、作者资料水合及查看者权限状态组装。
async fn list_comments_inner(
    state: NativeState,
    uri: axum::http::Uri,
    raw: String,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    // 鉴权并解析目标帖子 ID。
    let (user, id) = crate::posts::bookmark::interaction_identity(&state, &raw, &headers).await?;
    let query_text = uri.query().unwrap_or_default();
    let url = reqwest::Url::parse(&format!("http://localhost/?{query_text}")).expect("fixed URL");
    let sorts: Vec<_> = url
        .query_pairs()
        .filter(|(key, _)| key == "sort")
        .map(|(_, value)| value.into_owned())
        .collect();
    // 严格限制 `comment_id` 至多出现一次，避免多值歧义。
    let mut comment_ids = url.query_pairs().filter(|(key, _)| key == "comment_id");
    let comment_id = if let Some((_, value)) = comment_ids.next() {
        if comment_ids.next().is_some() {
            return Err(ApiError::bad_request("comment_id 参数错误"));
        }
        Some(crate::group_content::parse_content_id(&value, "comment_id")?)
    } else {
        None
    };
    // 精确查单条评论时忽略外部分页参数；`sort` 仅在恰好出现一次时采用，否则回退 `"newest"`。
    let query = CommentListQuery {
        page: if comment_id.is_some() {
            SessionPage {page: 1.0, page_size: 1.0, start: 1.0, end: 1.0}
        } else {
            session_pagination(query_text)
        },
        sort: if sorts.len() == 1 {
            sorts[0].clone()
        } else {
            "newest".into()
        },
        comment_id,
    };
    // 查询评论原始记录与总数；返回 `None` 说明帖子不存在或对当前查看者不可见。
    let (mut comments, total) = state
        .repository
        .list_post_comments(user, id, &query)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .ok_or_else(|| ApiError::not_found("帖子不存在"))?;
    // 逐条将仓储原始评论对象水合为前端接口结构（嵌套 `author` 对象与 `viewer_state`）。
    for comment in &mut comments {
        let object = comment
            .as_object_mut()
            .ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
        // 取出并移除原始 `author_id`，改由规范化后的完整作者资料对象替代。
        let author_id = object
            .remove("author_id")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
        let mut author = state
            .repository
            .read_post_author(Some(user), author_id)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
            .ok_or_else(|| ApiError::not_found("用户不存在"))?;
        // 统一将作者头像路径转换为符合当前存储策略的可访问 URL。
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
        // 折叠 `is_liked` 并结合评论作者归属计算 `can_delete`，组装查看者状态。
        let liked = object
            .remove("is_liked")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        object.insert(
            "viewer_state".into(),
            json!({"is_liked":liked,"can_delete":author_id==user}),
        );
    }
    Ok(Json(json!({"code":200,"message":"success","data":comments,"meta":{"page":query.page.page,"page_size":query.page.page_size,"total":total,"has_next":query.page.end < total as f64}})).into_response())
}
