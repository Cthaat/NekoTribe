// 群组内容只读查询与 HTTP 路由模块，覆盖群组动态聚合流、单群帖子列表、单帖详情及帖子评论查询。
// 查询层通过 Oracle CTE 统一实施群组隐私权限校验、活跃账号过滤与双向拉黑隔离，并在内存中聚合用户资料、投票与 Markdown 扩展内容。
// 上游对接 Axum 路由及群组相关复用方，下游依赖 NativeState 仓储层、polls/markdown 模块与 StorageUrlPolicy。
// 所有单群内容响应均强制附带 Cache-Control: private, no-store，避免携带个人点赞与删除权限的响应被共享缓存复用。

use crate::{
    auth::{
        session_list::{session_pagination, SessionPage},
        session_repository::{
            nullable_text, profile_date, public_profile_json, row_number, row_text,
            PUBLIC_PROFILE_SQL,
        },
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    httpx::errors::ApiError,
    posts::{markdown, poll_http, polls},
};
use axum::{
    extract::{OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, Uri},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 群组帖子或评论查询参数，由路由层解析并传入仓储层执行。
/// `post` 为 0 表示群帖子列表，非 0 且 `comments` 为 false 表示单帖详情；`comments` 为 true 时 `order` 为评论排序，否则为帖子类型过滤。
pub struct Request {
    pub group: u64,
    pub post: u64,
    pub comment: u64,
    pub comments: bool,
    pub page: SessionPage,
    pub order: String,
}

/// 群组内容查询结果枚举，区分正常分页/详情数据与各类资源缺失或扩展依赖未就绪状态。
pub enum Outcome {
    Found(Value, i64),
    MissingGroup,
    MissingPost,
    MissingUser,
    PollUnavailable,
    MarkdownUnavailable,
}

/// 群组帖子列表及单帖详情查询 SQL（供本模块与 crate 内其他群组读取逻辑复用）。
/// `allowed_group` 校验群组活跃未删及公开/活跃成员访问权限；`ranked` 过滤已删除帖子、非活跃作者、双向拉黑与类型条件，
/// 并按置顶优先、公告次之、时间倒序编号；外层对计数子查询 `LEFT JOIN`，保证空页时仍返回首行以携带 `group_allowed` 与 `total`。
pub(crate) const POSTS: &str = "WITH allowed_group AS (
  SELECT g.group_id
  FROM n_groups g
  WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0
    AND (g.privacy='public' OR EXISTS (SELECT 1 FROM n_group_members m
      WHERE m.group_id=g.group_id AND m.user_id=:viewer_id AND m.status='active'))
), ranked AS (
  SELECT p.post_id,p.group_id,p.author_id,p.content,p.media_urls,p.is_pinned,p.is_announcement,p.likes_count,p.comments_count,p.views_count,p.created_at,p.updated_at,
    CASE WHEN EXISTS (SELECT 1 FROM n_group_post_likes l
      WHERE l.post_id=p.post_id AND l.user_id=:viewer_id) THEN 1 ELSE 0 END AS is_liked_by_me,
    ROW_NUMBER() OVER (ORDER BY CASE WHEN p.is_pinned=1 THEN 2 WHEN p.is_announcement=1 THEN 1 ELSE 0 END DESC,
      p.created_at DESC,p.post_id DESC) AS rn
  FROM allowed_group g
  JOIN n_group_posts p ON p.group_id=g.group_id AND p.is_deleted=0
  JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1
  WHERE (:post_id=0 OR p.post_id=:post_id)
    AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id=:viewer_id AND b.target_user_id=p.author_id)
         OR (b.target_user_id=:viewer_id AND b.user_id=p.author_id))
    AND (:post_type='all' OR :post_type='pinned' AND p.is_pinned=1
      OR :post_type='announcement' AND p.is_announcement=1)
)
SELECT (SELECT COUNT(*) FROM allowed_group) AS group_allowed,t.total,
  r.post_id,r.group_id,r.author_id,r.content,r.media_urls,r.is_pinned,r.is_announcement,r.likes_count,r.comments_count,r.views_count,r.created_at,r.updated_at,r.is_liked_by_me
FROM (SELECT COUNT(*) AS total FROM ranked) t
LEFT JOIN ranked r ON r.rn BETWEEN :start_row AND :end_row
ORDER BY r.rn";

/// 群组帖子评论查询 SQL，支持分页浏览与 `target_comment_id` 单条定位。
/// 先经 `allowed_group`、`allowed_post` 逐级验证群组和帖子可见性；`ranked` 过滤被拉黑/非活跃评论作者，
/// 对非活跃或存在双向拉黑的被回复用户隐藏 `reply_to_user_id`，并实时计算 `is_liked_by_me` 与管理/作者删除权限 `can_delete_by_me`。
const COMMENTS: &str = "WITH allowed_group AS (
  SELECT g.group_id
  FROM n_groups g
  WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0
    AND (g.privacy='public' OR EXISTS (SELECT 1 FROM n_group_members m
      WHERE m.group_id=g.group_id AND m.user_id=:viewer_id AND m.status='active'))
), allowed_post AS (
  SELECT p.post_id,p.group_id
  FROM allowed_group g
  JOIN n_group_posts p ON p.group_id=g.group_id AND p.is_deleted=0
  JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1
  WHERE p.post_id=:post_id
    AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id=:viewer_id AND b.target_user_id=p.author_id)
         OR (b.target_user_id=:viewer_id AND b.user_id=p.author_id))
), ranked AS (
  SELECT c.comment_id,c.post_id,c.author_id,c.parent_comment_id,
    CASE WHEN EXISTS (SELECT 1 FROM n_users reply_author
      WHERE reply_author.user_id=c.reply_to_user_id AND reply_author.is_active=1
        AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
          WHERE (b.user_id=:viewer_id AND b.target_user_id=reply_author.user_id)
             OR (b.target_user_id=:viewer_id AND b.user_id=reply_author.user_id)))
      THEN c.reply_to_user_id END AS reply_to_user_id,
    c.content,c.likes_count,c.created_at,c.updated_at,
    CASE WHEN EXISTS (SELECT 1 FROM n_group_comment_likes l
      WHERE l.comment_id=c.comment_id AND l.user_id=:viewer_id) THEN 1 ELSE 0 END AS is_liked_by_me,
    CASE WHEN c.author_id=:viewer_id OR EXISTS (SELECT 1 FROM n_group_members m
      WHERE m.group_id=p.group_id AND m.user_id=:viewer_id AND m.status='active'
        AND m.role IN ('owner','admin','moderator')) THEN 1 ELSE 0 END AS can_delete_by_me,
    ROW_NUMBER() OVER (ORDER BY
      CASE WHEN :comment_sort='popular' THEN c.likes_count END DESC,
      CASE WHEN :comment_sort='oldest' THEN c.created_at END ASC,
      CASE WHEN :comment_sort='oldest' THEN c.comment_id END ASC,
      c.created_at DESC,c.comment_id DESC) AS rn
  FROM allowed_post p
  JOIN n_group_comments c ON c.post_id=p.post_id AND c.is_deleted=0
  JOIN n_users comment_author ON comment_author.user_id=c.author_id AND comment_author.is_active=1
  WHERE (:target_comment_id=0 OR c.comment_id=:target_comment_id)
    AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id=:viewer_id AND b.target_user_id=c.author_id)
         OR (b.target_user_id=:viewer_id AND b.user_id=c.author_id))
)
SELECT (SELECT COUNT(*) FROM allowed_group) AS group_allowed,
  (SELECT COUNT(*) FROM allowed_post) AS post_allowed,t.total,
  r.comment_id,r.post_id,r.author_id,r.parent_comment_id,r.reply_to_user_id,r.content,r.likes_count,r.created_at,r.updated_at,r.is_liked_by_me,r.can_delete_by_me
FROM (SELECT COUNT(*) AS total FROM ranked) t
LEFT JOIN ranked r ON r.rn BETWEEN :start_row AND :end_row
ORDER BY r.rn";

/// 按访问者视角查询单个用户的公开资料，并通过存储策略规范化其头像 URL。
pub(crate) fn user(
    conn: &oracle::Connection,
    viewer: i64,
    id: i64,
    storage: &StorageUrlPolicy,
) -> Result<Option<Value>, DbError> {
    let profiles = query(
        conn,
        PUBLIC_PROFILE_SQL,
        BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("user_id".into(), DbValue::I64(id)),
        ]),
    )?;
    profiles
        .first()
        .map(|row| {
            let mut profile = public_profile_json(row);
            profile["avatar_url"] = storage
                .normalize_avatar(profile["avatar_url"].as_str().unwrap_or_default())
                .map_err(|_| DbError::SchemaNotReady)?
                .into();
            Ok(profile)
        })
        .transpose()
}

/// 将单条群组评论数据库行装配为接口 JSON。
/// 依次水合评论作者与可选被回复用户的公开资料（任一缺失则返回 `Ok(None)`，由调用方转换为 `MissingUser`），并规范化日期与布尔标志。
pub(crate) fn hydrate_comment(
    conn: &oracle::Connection,
    viewer: i64,
    row: &DbRow,
    storage: &StorageUrlPolicy,
) -> Result<Option<Value>, DbError> {
    let Some(author) = user(conn, viewer, row_number(row, "AUTHOR_ID"), storage)? else {
        return Ok(None);
    };
    // 当回复目标存在时同步加载其公开资料；SQL 已提前屏蔽非活跃或被拉黑的回复目标 ID
    let reply = row_number(row, "REPLY_TO_USER_ID");
    let reply_to = if reply == 0 {
        Value::Null
    } else {
        let Some(profile) = user(conn, viewer, reply, storage)? else {
            return Ok(None);
        };
        profile
    };
    let date = |key| {
        nullable_text(row, key)
            .map(|value| profile_date(&value))
            .unwrap_or_default()
    };
    Ok(Some(json!({
      "comment_id":row_number(row,"COMMENT_ID"),"post_id":row_number(row,"POST_ID"),"author":author,
      "parent_comment_id":row.get("PARENT_COMMENT_ID").and_then(DbValue::as_i64),"reply_to_user":reply_to,
      "content":row_text(row,"CONTENT"),"likes_count":row_number(row,"LIKES_COUNT"),
      "is_liked_by_me":row_number(row,"IS_LIKED_BY_ME")==1,"can_delete_by_me":row_number(row,"CAN_DELETE_BY_ME")==1,
      "created_at":date("CREATED_AT"),"updated_at":date("UPDATED_AT")
    })))
}

/// 执行群组帖子列表、单帖详情或帖子评论的统一数据库查询与结果水合。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    request: Request,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let id = |n| i64::try_from(n).map_err(|_| DbError::SchemaNotReady);
    let viewer = id(viewer)?;
    let mut binds = BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("group_id".into(), DbValue::I64(id(request.group)?)),
            ("post_id".into(), DbValue::I64(id(request.post)?)),
            ("start_row".into(), DbValue::F64(request.page.start)),
            ("end_row".into(), DbValue::F64(request.page.end)),
            (
                if request.comments {
                    "comment_sort"
                } else {
                    "post_type"
                }
                .into(),
                DbValue::String(request.order),
            ),
    ]);
    // 评论模式额外绑定单条定位 ID（0 表示不过滤具体评论）
    if request.comments {
        binds.insert("target_comment_id".into(), DbValue::I64(id(request.comment)?));
    }
    let rows = query(conn, if request.comments { COMMENTS } else { POSTS }, binds)?;
    // 外层查询对总数表做 LEFT JOIN，正常情况下至少返回一行用于读取权限标记与总条数
    let first = rows.first().ok_or(DbError::SchemaNotReady)?;
    if row_number(first, "GROUP_ALLOWED") != 1 {
        return Ok(Outcome::MissingGroup);
    }
    if request.comments && row_number(first, "POST_ALLOWED") != 1 {
        return Ok(Outcome::MissingPost);
    }
    let total = row_number(first, "TOTAL");
    if !request.comments {
        return hydrate_post_page(conn, viewer, &rows, total, request.post != 0, storage);
    }
    // 过滤 LEFT JOIN 空分页产生的占位行，仅水合实际存在 COMMENT_ID 的评论记录
    let mut items = Vec::new();
    for row in rows
        .iter()
        .filter(|row| row.get("COMMENT_ID").and_then(DbValue::as_i64).is_some())
    {
        let Some(comment) = hydrate_comment(conn, viewer, row, storage)? else {
            return Ok(Outcome::MissingUser);
        };
        items.push(comment);
    }
    Ok(Outcome::Found(json!(items), total))
}

/// 查询当前登录用户的群组动态聚合流，并复用帖子水合逻辑装配完整帖子数据。
pub(crate) fn execute_activity(
    conn: &oracle::Connection,
    viewer: u64,
    page: SessionPage,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let rows = query(
        conn,
        &crate::home_feed::sql().group_activity,
        BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer)),
            ("start_row".into(), DbValue::F64(page.start)),
            ("end_row".into(), DbValue::F64(page.end)),
        ]),
    )?;
    let total = row_number(rows.first().ok_or(DbError::SchemaNotReady)?, "TOTAL");
    hydrate_post_page(conn, viewer, &rows, total, false, storage)
}

/// 将帖子查询结果行批量装配为接口 JSON；`detail` 为 true 时返回单帖对象而非数组。
/// 内部会过滤空占位行、规范化逗号分隔的媒体 URL、按需附加群名，并聚合投票与 Markdown 正文扩展数据。
fn hydrate_post_page(
    conn: &oracle::Connection,
    viewer: i64,
    rows: &[DbRow],
    total: i64,
    detail: bool,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let date = |row: &DbRow, key| {
        nullable_text(row, key)
            .map(|value| profile_date(&value))
            .unwrap_or_default()
    };
    let mut items = Vec::new();
    // 复用同一事务上下文读取各帖关联的投票与 Markdown 扩展表
    let tx = OracleTx::new(conn);
    for row in rows
        .iter()
        .filter(|row| row.get("POST_ID").and_then(DbValue::as_i64).is_some())
    {
        let Some(author) = user(conn, viewer, row_number(row, "AUTHOR_ID"), storage)? else {
            return Ok(Outcome::MissingUser);
        };
        // 将逗号分隔的媒体路径裁剪去空，并经存储 URL 策略统一校验与重写
        let media = row_text(row, "MEDIA_URLS")
            .split(',')
            .map(crate::group_settings::trim)
            .filter(|value| !value.is_empty())
            .map(|value| {
                storage
                    .normalize_avatar(value)
                    .map_err(|_| DbError::SchemaNotReady)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut item = json!({
            "post_id": row_number(row,"POST_ID"), "author":author, "content":row_text(row,"CONTENT"),
            "likes_count":row_number(row,"LIKES_COUNT"),"is_liked_by_me":row_number(row,"IS_LIKED_BY_ME")==1,
            "created_at":date(row,"CREATED_AT"),"updated_at":date(row,"UPDATED_AT"),
            "group_id":row_number(row,"GROUP_ID"),"media_urls":media,
            "is_pinned":row_number(row,"IS_PINNED")==1,"is_announcement":row_number(row,"IS_ANNOUNCEMENT")==1,
            "comments_count":row_number(row,"COMMENTS_COUNT"),"views_count":row_number(row,"VIEWS_COUNT")
        });
        // 群组动态聚合查询会额外投影 GROUP_NAME 列，单群查询则不含该列
        if row.contains_key("GROUP_NAME") {
            item["group_name"] = row_text(row, "GROUP_NAME").into();
        }
        // 读取群组帖子关联投票；扩展表未初始化时显式映射为 PollUnavailable
        let target = polls::Target::Group {
            group_id: row_number(row, "GROUP_ID"),
            post_id: row_number(row, "POST_ID"),
        };
        match polls::read(&tx, Some(viewer as u64), target, true) {
            Ok(Some(poll)) => {
                item["poll"] = serde_json::to_value(poll).map_err(|_| DbError::SchemaNotReady)?;
            }
            Ok(None) => {}
            Err(DbError::SchemaNotReady) => return Ok(Outcome::PollUnavailable),
            Err(error) => return Err(error),
        }
        // 读取群组帖子 Markdown 扩展正文；扩展表未初始化时映射为 MarkdownUnavailable
        match markdown::read(&tx, markdown::Source::GroupPost(row_number(row, "POST_ID"))) {
            Ok(Some(body)) => item["markdown"] = Value::String(body),
            Ok(None) => {}
            Err(DbError::SchemaNotReady) => return Ok(Outcome::MarkdownUnavailable),
            Err(error) => return Err(error),
        }
        items.push(item);
    }
    // 详情模式仅返回唯一命中的单帖，未命中说明帖子不存在或因拉黑/删除被过滤
    if detail {
        return Ok(match items.pop() {
            Some(item) => Outcome::Found(item, total),
            None => Outcome::MissingPost,
        });
    }
    Ok(Outcome::Found(json!(items), total))
}

/// 解析并校验群组帖子 ID 路径参数。
pub(crate) fn parse_post_id(value: &str) -> Result<u64, ApiError> {
    parse_content_id(value, "post_id")
}

/// 严格校验内容主键 ID：须为纯 ASCII 数字、无前导零，且落在 JavaScript 安全正整数范围内（`1..=2^53-1`）。
pub(crate) fn parse_content_id(value: &str, field: &str) -> Result<u64, ApiError> {
    value
        .parse::<u64>()
        .ok()
        .filter(|id| {
            (1..=9_007_199_254_740_991).contains(id)
                && value.bytes().all(|b| b.is_ascii_digit())
                && !value.starts_with('0')
        })
        .ok_or_else(|| ApiError::bad_request(format!("{field} 参数错误")))
}

/// 群组帖子列表、单帖详情与评论列表的公共 HTTP 处理器。
/// 负责访问者鉴权、查询参数白名单校验、详情/单评论分页收敛，以及为响应附加 `private, no-store` 缓存头。
async fn route(
    state: NativeState,
    headers: HeaderMap,
    uri: Uri,
    group: String,
    post: Option<String>,
    comments: bool,
) -> Response {
    let result = async {
        let (viewer, group) = crate::posts::bookmark::interaction_identity(&state, &group, &headers).await?;
        let post = post.as_deref().map(parse_post_id).transpose()?.unwrap_or_default();
        let raw = uri.query().unwrap_or_default();
        let mut page = session_pagination(raw);
        let url = reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
        let mut comment = 0;
        // 评论列表支持通过唯一的 comment_id 参数精准定位单条评论，并将分页范围锁定为第 1 条
        if comments {
            let mut ids = url.query_pairs().filter(|(key, _)| key == "comment_id");
            if let Some((_, value)) = ids.next() {
                if ids.next().is_some() {
                    return Err(ApiError::bad_request("comment_id 参数错误"));
                }
                comment = parse_content_id(&value, "comment_id")?;
                page = SessionPage { page: 1.0, page_size: 1.0, start: 1.0, end: 1.0 };
            }
        }
        // 单帖详情模式固定只取第 1 行，且不应用帖子类型筛选
        let detail = post != 0 && !comments;
        if detail {
            page.start = 1.0;
            page.end = 1.0;
        }
        // 列表模式按接口类型白名单校验 sort（评论）或 type（帖子），重复或空值时回退默认项
        let order = if detail {
            "all".into()
        } else {
            let (key, default, allowed) = if comments {
                ("sort", "newest", ["newest", "oldest", "popular"])
            } else {
                ("type", "all", ["all", "pinned", "announcement"])
            };
            let mut pairs = url.query_pairs().filter(|(name, _)| name == key);
            match (pairs.next(), pairs.next()) {
                (Some((_, value)), None) if !value.is_empty() => {
                    if !allowed.contains(&value.as_ref()) {
                        return Err(ApiError::bad_request(format!("{key} 参数错误")));
                    }
                    value.into_owned()
                }
                _ => default.into(),
            }
        };
        let request = Request { group, post, comment, comments, page, order };
        let outcome = state.repository.read_group_content(viewer, request, &state.storage_urls).await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        content_response(outcome, (!detail).then_some(page))
    }.await;
    // 响应包含用户态点赞与删除权限，禁止代理或浏览器缓存
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 将仓储层 `Outcome` 转换为标准 JSON 响应或对应的业务/依赖错误；列表场景附带分页 `meta`。
fn content_response(outcome: Outcome, page: Option<SessionPage>) -> Result<Json<Value>, ApiError> {
    let (data, total) = match outcome {
        Outcome::Found(data, total) => (data, total),
        Outcome::MissingGroup => return Err(ApiError::not_found("群组不存在")),
        Outcome::MissingPost => return Err(ApiError::not_found("群组帖子不存在")),
        Outcome::MissingUser => return Err(ApiError::not_found("用户不存在")),
        Outcome::PollUnavailable => return Err(poll_http::unavailable()),
        Outcome::MarkdownUnavailable => return Err(markdown::unavailable()),
    };
    let meta = page.map(|page| json!({"page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64}));
    Ok(Json(json!({"code":200,"message":"success","data":data,"meta":meta})))
}

/// HTTP 路由：分页获取当前登录用户所属群组的动态聚合帖子流。
pub(crate) async fn activity(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let viewer = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
    let page = session_pagination(uri.query().unwrap_or_default());
    let outcome = state
        .repository
        .read_group_activity(viewer, page, &state.storage_urls)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    content_response(outcome, Some(page))
}

/// HTTP 路由：分页获取指定群组的帖子列表（支持 `type=all|pinned|announcement` 过滤）。
pub(crate) async fn posts(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    Path(group): Path<String>,
    headers: HeaderMap,
) -> Response {
    route(state, headers, uri, group, None, false).await
}

/// HTTP 路由：获取指定群组下单个帖子的完整详情。
pub(crate) async fn detail(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    Path((group, post)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    route(state, headers, uri, group, Some(post), false).await
}

/// HTTP 路由：分页获取指定群组帖子的评论列表（支持 `sort` 排序与 `comment_id` 单条定位）。
pub(crate) async fn comments(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    Path((group, post)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    route(state, headers, uri, group, Some(post), true).await
}
