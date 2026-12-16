// 帖子列表与多维度时间线查询 HTTP 接口及参数解析模块。
// 核心流程：由路由路径推导列表模式（全站/热门/个人/收藏/点赞/用户主页/标签/回复/转发） -> 校验访问令牌与匿名访问权限 -> 解析分页、时间线、排序、搜索词及路径目标 -> 分派至收藏夹筛选查询或仓储 `list_visible_posts` -> 批量加载附加内容（投票、Markdown 等）并逐条水合完整帖子 -> 返回分页响应与防缓存头。
// 关键不变量：除 `all` 与 `trending` 外其余列表模式以及 `following`/`mentions` 时间线均要求已登录；`trending` 强制使用 `"popular"` 排序；路径数字 ID 拒绝前导零并限定在 JS 安全正整数范围内。

use crate::{
    auth::{
        session_list::{session_pagination, SessionPage},
        sessions::{access_token, NativeState},
        TokenKind,
    },
    httpx::errors::ApiError,
    posts::detail::{attached_content, hydrate_post_details},
};
use axum::{
    extract::{Extension, OriginalUri, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

/// 帖子列表查询参数，传递给仓储层 `list_visible_posts` 及收藏夹筛选器。
#[derive(Clone, Debug, PartialEq)]
pub struct PostListQuery {
    /// 分页参数与行号窗口。
    pub page: SessionPage,
    /// 列表模式（由请求路径决定，如 `"all"`、`"trending"`、`"me"`、`"bookmarks"`、`"user"`、`"tag"` 等）。
    pub mode: String,
    /// 时间线维度（如 `"home"`、`"following"`、`"mentions"`）。
    pub timeline: String,
    /// 排序规则（默认 `"newest"`，`trending` 模式强制覆写为 `"popular"`）。
    pub sort: String,
    /// 规范化（裁剪空白并转小写）后的全文搜索词。
    pub search: String,
    /// 去除前导 `#` 后的标签搜索词（去 `#` 为空时回退为 `search`）。
    pub tag_search: String,
    /// 路径目标正整数 ID（用于用户帖、回复、转发列表）。
    pub target_id: Option<u64>,
    /// 路径目标标签名（仅用于 `tag` 模式）。
    pub tag_name: Option<String>,
}

/// 解析帖子列表 URL 查询字符串：同名参数仅在唯一出现时生效，否则回退默认值；同时构造大小写规范化的搜索词与标签搜索词。
pub fn parse_post_list_query(raw: &str) -> PostListQuery {
    let url = reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
    let pairs: Vec<_> = url.query_pairs().collect();
    // 复刻旧版查询解析习惯：参数重复传值时不采信，直接回退默认值。
    let single = |key: &str, default: &str| {
        let values: Vec<_> = pairs.iter().filter(|(name, _)| name == key).collect();
        if values.len() == 1 {
            values[0].1.to_string()
        } else {
            default.to_owned()
        }
    };
    // 裁剪空白时排除 U+0085（NEL）并纳入 U+FEFF（BOM），与 JS `String.prototype.trim` 保持一致。
    let trim = |s: &str| {
        s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
            .to_owned()
    };
    let search = trim(&single("q", "")).to_lowercase();
    let tag = trim(search.trim_start_matches('#'));
    let tag_search = if tag.is_empty() { search.clone() } else { tag };
    PostListQuery {
        page: session_pagination(raw),
        mode: "all".into(),
        timeline: single("timeline", "home"),
        sort: single("sort", "newest"),
        search,
        tag_search,
        target_id: None,
        tag_name: None,
    }
}

/// 无路径参数的帖子列表 HTTP 入口（全站、热门、我的帖子/收藏/点赞）。
/// 当请求携带收藏夹扩展筛选参数时，将错误响应统一交给 `bookmark_collections::respond` 格式化。
pub(crate) async fn list_posts(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    pool: Option<Extension<crate::db::pool::OraclePool>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let filtered = super::bookmark_filter::requested(&uri);
    let result = list_with_target(
        state,
        uri.clone(),
        headers,
        None,
        pool.map(|ext| ext.0),
        filtered,
    )
    .await;
    if filtered {
        Ok(result.unwrap_or_else(|err| {
            super::bookmark_collections::respond::<serde_json::Value>(&uri, Err(err))
        }))
    } else {
        result
    }
}

/// 带路径目标（用户 ID、标签名或原帖 ID）的帖子列表 HTTP 入口。
pub(crate) async fn scoped_posts(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    Path(target): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    list_with_target(state, uri, headers, Some(target), None, false).await
}

/// 帖子列表核心查询编排：识别模式、鉴权、解析目标、读取帖子分页并批量水合详情与附加内容。
async fn list_with_target(
    state: NativeState,
    uri: axum::http::Uri,
    headers: HeaderMap,
    target: Option<String>,
    pool: Option<crate::db::pool::OraclePool>,
    filtered: bool,
) -> Result<Response, ApiError> {
    let token = access_token(&headers);
    // 根据规范化请求路径判定业务查询模式。
    let mode = match uri.path() {
        "/api/v2/posts/trending" => "trending",
        "/api/v2/users/me/posts" => "me",
        "/api/v2/users/me/bookmarks" => "bookmarks",
        "/api/v2/users/me/likes" => "likes",
        path if path.starts_with("/api/v2/users/") && path.ends_with("/posts") => "user",
        path if path.starts_with("/api/v2/tags/") && path.ends_with("/posts") => "tag",
        path if path.starts_with("/api/v2/posts/") && path.ends_with("/replies") => "replies",
        path if path.starts_with("/api/v2/posts/") && path.ends_with("/retweets") => "retweets",
        _ => "all",
    };
    // 除公开信息流与热门列表外，其余视图均要求提供访问令牌。
    if token.is_empty() && !matches!(mode, "all" | "trending") {
        return Err(ApiError::unauthorized("请先登录"));
    }
    // 携带令牌时校验签名有效期并在会话表中 `touch` 验证会话未被吊销。
    let viewer = if token.is_empty() {
        None
    } else {
        let claims = state
            .codec
            .verify(&token, TokenKind::Access, (state.clock)())
            .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
        if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
            return Err(ApiError::unauthorized("Token无效或已过期"));
        }
        Some(claims.user_id)
    };
    let mut query = parse_post_list_query(uri.query().unwrap_or_default());
    query.mode = mode.to_owned();
    // 按模式校验并填充路径目标：标签模式校验非空名，其余模式严格要求无前导零的安全正整数 ID。
    if let Some(raw) = target {
        if mode == "tag" {
            if raw.is_empty() {
                return Err(ApiError::bad_request("name 参数错误"));
            }
            query.tag_name = Some(raw);
        } else {
            if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ApiError::bad_request("id 参数错误"));
            }
            let id = raw
                .parse::<u64>()
                .ok()
                .filter(|id| *id > 0 && *id <= 9_007_199_254_740_991)
                .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
            query.target_id = Some(id);
        }
    }
    if mode == "trending" {
        query.sort = "popular".to_owned();
    }
    // 关注流与提及流依赖查看者身份，匿名访问时明确返回未认证错误。
    if viewer.is_none() && (query.timeline == "following" || query.timeline == "mentions") {
        return Err(ApiError::unauthorized("未认证或 token 无效"));
    }
    // 收藏夹筛选走独立连接池查询，其余走标准仓储可见帖子分页查询。
    let (rows, total) = if filtered {
        let filter = super::bookmark_filter::parse(uri.query().unwrap_or_default())?;
        let pool = pool.ok_or_else(super::bookmark_collections::unavailable)?;
        let actor = viewer.ok_or_else(|| ApiError::unauthorized("请先登录"))?;
        super::bookmark_filter::list(pool, actor, query.clone(), filter).await?
    } else {
        state
            .repository
            .list_visible_posts(viewer, &query)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
    };
    // 批量预加载所有返回帖子的附加内容（投票、Markdown），再逐条执行详情水合以减少往返开销。
    let mut posts = Vec::with_capacity(rows.len());
    let attachments = attached_content(&state, viewer, &rows).await?;
    for (row, attached) in rows.into_iter().zip(attachments) {
        posts.push(hydrate_post_details(&state, viewer, row, attached).await?);
    }
    let mut response = Json(json!({"code":200,"message":"success","data":posts,"meta":{"page":query.page.page,"page_size":query.page.page_size,"total":total,"has_next":query.page.end < total as f64}})).into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}
