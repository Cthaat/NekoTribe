use axum::{
    extract::{OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

use crate::{
    auth::{
        readiness,
        session_list::{session_pagination, SessionPage},
        session_repository::{nullable_text, profile_date, row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    direct_history::query,
    group_content::{self, parse_post_id},
    group_post_write::{self, number},
    httpx::{errors::ApiError, response::V2Response},
    posts::{markdown, poll_http, polls},
};

const OWNER_SCHEMA: &str =
    "SELECT 1 FROM dual WHERE USER = SYS_CONTEXT('USERENV','CURRENT_SCHEMA')";
const TABLE_PRESENT: &str =
    "SELECT 1 AS present FROM user_tables WHERE table_name = 'N_GROUP_POST_BOOKMARKS'";
const EXISTS_SQL: &str =
    "SELECT 1 AS marked FROM n_group_post_bookmarks WHERE user_id=:user_id AND post_id=:post_id";
const INSERT_SQL: &str = "INSERT INTO n_group_post_bookmarks (user_id,group_id,post_id)
SELECT :user_id,:group_id,:post_id FROM dual WHERE NOT EXISTS
(SELECT 1 FROM n_group_post_bookmarks WHERE user_id=:user_id AND post_id=:post_id)";
const DELETE_SQL: &str =
    "DELETE FROM n_group_post_bookmarks WHERE user_id=:user_id AND group_id=:group_id AND post_id=:post_id";

const MY_BOOKMARKS_SQL: &str = "WITH visible_bookmarks AS (
  SELECT b.post_id, b.group_id, b.created_at AS bookmarked_at,
    g.name AS group_name, g.slug AS group_slug,
    p.author_id, p.content, p.media_urls, p.is_pinned, p.is_announcement,
    p.likes_count, p.comments_count, p.views_count, p.created_at, p.updated_at,
    CASE WHEN EXISTS (SELECT 1 FROM n_group_post_likes l
      WHERE l.post_id = p.post_id AND l.user_id = :viewer_id) THEN 1 ELSE 0 END AS is_liked_by_me,
    ROW_NUMBER() OVER (ORDER BY b.created_at DESC, b.post_id DESC) AS rn
  FROM n_group_post_bookmarks b
  JOIN n_group_posts p ON p.post_id = b.post_id AND p.group_id = b.group_id AND p.is_deleted = 0
  JOIN n_groups g ON g.group_id = p.group_id AND g.is_active = 1 AND g.is_deleted = 0
    AND (g.privacy = 'public' OR EXISTS (SELECT 1 FROM n_group_members m
      WHERE m.group_id = g.group_id AND m.user_id = :viewer_id AND m.status = 'active'))
  JOIN n_users post_author ON post_author.user_id = p.author_id AND post_author.is_active = 1
  WHERE b.user_id = :viewer_id
    AND NOT EXISTS (SELECT 1 FROM n_user_blocks blk
      WHERE (blk.user_id = :viewer_id AND blk.target_user_id = p.author_id)
         OR (blk.target_user_id = :viewer_id AND blk.user_id = p.author_id))
)
SELECT t.total, r.post_id, r.group_id, r.group_name, r.group_slug, r.bookmarked_at,
  r.author_id, r.content, r.media_urls, r.is_pinned, r.is_announcement,
  r.likes_count, r.comments_count, r.views_count, r.created_at, r.updated_at, r.is_liked_by_me
FROM (SELECT COUNT(*) AS total FROM visible_bookmarks) t
LEFT JOIN visible_bookmarks r ON r.rn BETWEEN :start_row AND :end_row
ORDER BY r.rn";

pub enum WriteOutcome {
    Done(Value),
    MissingGroup,
    MissingPost,
    SchemaUnavailable,
}

pub enum ListOutcome {
    Found(Value, i64),
    MissingUser,
    SchemaUnavailable,
    PollUnavailable,
    MarkdownUnavailable,
}

pub(crate) fn unavailable() -> ApiError {
    ApiError::new(
        StatusCode::SERVICE_UNAVAILABLE,
        50301,
        "服务暂不可用，请稍后重试。",
    )
}

pub(crate) fn read_bookmarked(
    tx: &impl Transaction,
    viewer: i64,
    post: i64,
) -> Result<bool, DbError> {
    if viewer <= 0 || post <= 0 {
        return Ok(false);
    }
    let rows = tx.query(
        EXISTS_SQL,
        BindMap::from([number("user_id", viewer), number("post_id", post)]),
    );
    match rows {
        Ok(rows) => Ok(!rows.is_empty()),
        Err(DbError::Oracle(error))
            if error.db_error().is_some_and(|error| error.code() == 942) =>
        {
            if !tx.query(OWNER_SCHEMA, BindMap::new())?.is_empty()
                && tx.query(TABLE_PRESENT, BindMap::new())?.is_empty()
            {
                return Ok(false);
            }
            Err(DbError::SchemaNotReady)
        }
        Err(error) => Err(error),
    }
}

fn check_schema(conn: &oracle::Connection) -> Result<bool, DbError> {
    let snapshot = readiness::collect_group_post_bookmarks_snapshot(conn)?;
    Ok(readiness::validate_feature_snapshot(&snapshot, "group-post-bookmarks").is_ok())
}

pub(crate) fn execute_write(
    conn: &oracle::Connection,
    actor: u64,
    group: u64,
    post: u64,
    bookmarked: bool,
) -> Result<WriteOutcome, DbError> {
    if !check_schema(conn)? {
        return Ok(WriteOutcome::SchemaUnavailable);
    }
    let id = |n| i64::try_from(n).map_err(|_| DbError::SchemaNotReady);
    let (actor, group, post) = (id(actor)?, id(group)?, id(post)?);
    let tx = OracleTx::new(conn);
    let outcome = (|| -> Result<WriteOutcome, DbError> {
        if !group_post_write::lock_group(conn, group, actor)? {
            return Ok(WriteOutcome::MissingGroup);
        }
        let rows = query(
            conn,
            group_post_write::AUTHOR,
            BindMap::from([number("group_id", group), number("post_id", post)]),
        )?;
        let Some(row) = rows.first() else {
            return Ok(WriteOutcome::MissingPost);
        };
        let author = row_number(row, "AUTHOR_ID");
        if !group_post_write::author_visible(conn, actor, author)? {
            return Ok(WriteOutcome::MissingPost);
        }
        let binds = BindMap::from([
            number("user_id", actor),
            number("group_id", group),
            number("post_id", post),
        ]);
        tx.execute(if bookmarked { INSERT_SQL } else { DELETE_SQL }, binds)?;
        if !group_post_write::author_visible(conn, actor, author)? {
            return Ok(WriteOutcome::MissingPost);
        }
        Ok(WriteOutcome::Done(json!({
            "post_id": post,
            "group_id": group,
            "is_bookmarked": bookmarked
        })))
    })();
    match outcome {
        Ok(WriteOutcome::Done(value)) => {
            tx.commit()?;
            Ok(WriteOutcome::Done(value))
        }
        Ok(other) => {
            tx.rollback()?;
            Ok(other)
        }
        Err(error) => {
            let _ = tx.rollback();
            Err(error)
        }
    }
}

pub(crate) fn execute_list(
    conn: &oracle::Connection,
    viewer: u64,
    page: SessionPage,
    storage: &StorageUrlPolicy,
) -> Result<ListOutcome, DbError> {
    if !check_schema(conn)? {
        return Ok(ListOutcome::SchemaUnavailable);
    }
    let viewer = i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?;
    let rows = query(
        conn,
        MY_BOOKMARKS_SQL,
        BindMap::from([
            number("viewer_id", viewer),
            ("start_row".into(), DbValue::F64(page.start)),
            ("end_row".into(), DbValue::F64(page.end)),
        ]),
    )?;
    let total = rows
        .first()
        .map(|row| row_number(row, "TOTAL"))
        .unwrap_or(0);
    let date = |row: &crate::db::row::DbRow, key: &str| {
        nullable_text(row, key)
            .map(|value| profile_date(&value))
            .unwrap_or_default()
    };
    let tx = OracleTx::new(conn);
    let mut items = Vec::new();
    for row in rows
        .iter()
        .filter(|row| row.get("POST_ID").and_then(DbValue::as_i64).is_some())
    {
        let Some(author) = group_content::user(conn, viewer, row_number(row, "AUTHOR_ID"), storage)?
        else {
            return Ok(ListOutcome::MissingUser);
        };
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
        let post_id = row_number(row, "POST_ID");
        let group_id = row_number(row, "GROUP_ID");
        let mut item = json!({
            "post_id": post_id,
            "group_id": group_id,
            "group_name": row_text(row, "GROUP_NAME"),
            "group_slug": row_text(row, "GROUP_SLUG"),
            "bookmarked_at": date(row, "BOOKMARKED_AT"),
            "author": author,
            "content": row_text(row, "CONTENT"),
            "media_urls": media,
            "is_pinned": row_number(row, "IS_PINNED") == 1,
            "is_announcement": row_number(row, "IS_ANNOUNCEMENT") == 1,
            "likes_count": row_number(row, "LIKES_COUNT"),
            "comments_count": row_number(row, "COMMENTS_COUNT"),
            "views_count": row_number(row, "VIEWS_COUNT"),
            "is_liked_by_me": row_number(row, "IS_LIKED_BY_ME") == 1,
            "is_bookmarked_by_me": true,
            "created_at": date(row, "CREATED_AT"),
            "updated_at": date(row, "UPDATED_AT"),
        });
        let target = polls::Target::Group { group_id, post_id };
        match polls::read(&tx, Some(viewer as u64), target, true) {
            Ok(Some(poll)) => {
                item["poll"] = serde_json::to_value(poll).map_err(|_| DbError::SchemaNotReady)?;
            }
            Ok(None) => {}
            Err(DbError::SchemaNotReady) => return Ok(ListOutcome::PollUnavailable),
            Err(error) => return Err(error),
        }
        match markdown::read(&tx, markdown::Source::GroupPost(post_id)) {
            Ok(Some(body)) => item["markdown"] = Value::String(body),
            Ok(None) => {}
            Err(DbError::SchemaNotReady) => return Ok(ListOutcome::MarkdownUnavailable),
            Err(error) => return Err(error),
        }
        items.push(item);
    }
    Ok(ListOutcome::Found(json!(items), total))
}

pub(crate) async fn toggle(
    State(state): State<NativeState>,
    method: Method,
    Path((group, post)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let result: Result<Json<V2Response<Value>>, ApiError> = async {
        let actor = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let group_id = crate::group_content::parse_content_id(&group, "id")?;
        let post_id = parse_post_id(&post)?;
        let outcome = state
            .repository
            .write_group_post_bookmark(actor, group_id, post_id, method == Method::POST)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        match outcome {
            WriteOutcome::Done(value) => Ok(Json(V2Response::ok(value))),
            WriteOutcome::MissingGroup => Err(ApiError::not_found("群组不存在")),
            WriteOutcome::MissingPost => Err(ApiError::not_found("群组帖子不存在")),
            WriteOutcome::SchemaUnavailable => Err(unavailable()),
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

pub(crate) async fn list_mine(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result: Result<Json<Value>, ApiError> = async {
        let viewer = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let page = session_pagination(uri.query().unwrap_or_default());
        let outcome = state
            .repository
            .list_my_group_bookmarks(viewer, page, &state.storage_urls)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        let (data, total) = match outcome {
            ListOutcome::Found(data, total) => (data, total),
            ListOutcome::MissingUser => return Err(ApiError::not_found("用户不存在")),
            ListOutcome::SchemaUnavailable => return Err(unavailable()),
            ListOutcome::PollUnavailable => return Err(poll_http::unavailable()),
            ListOutcome::MarkdownUnavailable => return Err(markdown::unavailable()),
        };
        let meta = json!({
            "page": page.page,
            "page_size": page.page_size,
            "total": total,
            "has_next": page.end < total as f64
        });
        Ok(Json(json!({"code":200,"message":"success","data":data,"meta":meta})))
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
