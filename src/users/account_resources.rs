// 账号资源统计与数据导出模块：提供当前用户的资源用量汇总（AI 配额、媒体存储占用、AI 对话数）
// 以及个人帖子/收藏数据的 JSON 或 Markdown 附件导出接口。
// 查询 SQL 从 `contracts/requirements/account-resources.json` 编译期契约加载，由仓储层执行。

use crate::{
    ai::model_quota::{self, AiModelQuota},
    auth::{
        session_repository::{nullable_text, row_number, row_text},
        sessions::NativeState,
    },
    httpx::{errors::ApiError, response::V2Response},
    posts::bookmark::interaction_actor,
};
use axum::{
    extract::{OriginalUri, State},
    http::{header, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{fmt::Write, sync::OnceLock};

/// 账号资源契约顶层结构，对应 `contracts/requirements/account-resources.json`。
#[derive(Deserialize)]
struct Contract {
    sql: Queries,
}

/// 账号资源相关 SQL 语句集合。
#[derive(Deserialize)]
struct Queries {
    /// 统计当前用户就绪媒体文件数、总字节数及 AI 会话数。
    usage: String,
    /// 查询当前用户本人可见且未删除的帖子列表。
    posts: String,
    /// 查询当前用户收藏且仍可见的帖子引用列表。
    bookmarks: String,
}

/// 账号资源查询类别，用于在仓储层路由到对应的契约 SQL。
pub enum ResourceQuery {
    /// 资源用量汇总查询。
    Usage,
    /// 导出用帖子明细查询。
    Posts,
    /// 导出用收藏明细查询。
    Bookmarks,
}

impl ResourceQuery {
    /// 返回当前查询类别对应的静态 SQL 文本（首次调用时经 `OnceLock` 反序列化契约并永久缓存）。
    pub(crate) fn sql(&self) -> &'static str {
        static CONTRACT: OnceLock<Contract> = OnceLock::new();
        let sql = &CONTRACT
            .get_or_init(|| {
                serde_json::from_str(include_str!(
                    "../../contracts/requirements/account-resources.json"
                ))
                .expect("valid account resources contract")
            })
            .sql;
        match self {
            Self::Usage => &sql.usage,
            Self::Posts => &sql.posts,
            Self::Bookmarks => &sql.bookmarks,
        }
    }
}

/// 为私有账号响应统一注入 `Cache-Control: private, no-store`，防止敏感数据被代理或浏览器缓存。
fn private(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

/// 查询当前登录用户的账号资源用量汇总。
///
/// 汇总数据库统计（就绪媒体字节数/文件数、AI 对话数）与运行时 `AiModelQuota` 配额快照。
pub(crate) async fn usage(
    State(state): State<NativeState>,
    quota: Option<Extension<AiModelQuota>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let actor = interaction_actor(&state, &headers).await?;
    let rows = state
        .repository
        .account_resources(actor, ResourceQuery::Usage)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    // `FROM dual` 聚合查询始终应返回 1 行；为空视为底层异常
    let row = rows
        .first()
        .ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
    let ai_quota = model_quota::account_usage(quota.as_ref().map(|quota| &quota.0), actor).await;
    Ok(private(
        Json(V2Response::ok(json!({
            "ai_quota": ai_quota,
            "media": { "bytes": row_number(row, "BYTES"), "files": row_number(row, "FILES") },
            "ai_history": { "conversations": row_number(row, "CONVERSATIONS") }
        })))
        .into_response(),
    ))
}

/// 导出的单条收藏（或帖子基础元信息）记录。
#[derive(Serialize)]
struct Bookmark {
    post_id: i64,
    created_at: String,
}

/// 导出的单条帖子记录，通过 `serde(flatten)` 复用 `post_id` 与 `created_at` 字段。
#[derive(Serialize)]
struct Post {
    #[serde(flatten)]
    bookmark: Bookmark,
    content: Option<String>,
}

/// 账号数据导出负载，包含用户发布的帖子及收藏的帖子索引。
#[derive(Serialize)]
struct AccountExport {
    posts: Vec<Post>,
    bookmarks: Vec<Bookmark>,
}

impl AccountExport {
    /// 将导出的帖子与收藏渲染为可读的 Markdown 文档。
    fn markdown(&self) -> String {
        let mut out = "# NekoTribe account export\n\n## Posts\n\n".to_owned();
        for post in &self.posts {
            let _ = write!(
                out,
                "### Post {}\n\n{}\n\n",
                post.bookmark.post_id, post.bookmark.created_at
            );
            if let Some(content) = post
                .content
                .as_deref()
                .filter(|content| !content.is_empty())
            {
                // 规范化换行并按 4 空格缩进为代码块输出，防止帖子正文中的 Markdown 标记破坏外层标题结构
                for line in content
                    .replace("\r\n", "\n")
                    .replace('\r', "\n")
                    .split('\n')
                {
                    let _ = writeln!(out, "    {line}");
                }
                out.push('\n');
            }
        }
        out.push_str("## Bookmarks\n\n");
        for bookmark in &self.bookmarks {
            let _ = writeln!(out, "- Post {} · {}", bookmark.post_id, bookmark.created_at);
        }
        out
    }
}

/// 导出接口查询参数，支持通过 `format` 指定 `json` 或 `markdown`。
#[derive(Deserialize, Default)]
struct ExportQuery {
    format: Option<String>,
}

/// 导出当前登录用户的帖子与收藏数据，并以文件下载附件形式返回。
///
/// 未指定 `format` 时默认导出 JSON；非法格式参数直接返回 400。
pub(crate) async fn export(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let actor = interaction_actor(&state, &headers).await?;
    let query = axum::extract::Query::<ExportQuery>::try_from_uri(&uri)
        .map_err(|_| ApiError::bad_request("format 参数错误"))?
        .0;
    let format = query.format.as_deref().unwrap_or("json");
    if !matches!(format, "json" | "markdown") {
        return Err(ApiError::bad_request("format 参数错误"));
    }
    // 分别拉取当前用户可见的帖子与收藏列表（可见性由契约 SQL 内的 fn_can_view_post 兜底）
    let posts = state
        .repository
        .account_resources(actor, ResourceQuery::Posts)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    let bookmarks = state
        .repository
        .account_resources(actor, ResourceQuery::Bookmarks)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    let bookmark = |row: &crate::db::row::DbRow| Bookmark {
        post_id: row_number(row, "POST_ID"),
        created_at: row_text(row, "CREATED_AT"),
    };
    let data = AccountExport {
        posts: posts
            .iter()
            .map(|row| Post {
                bookmark: bookmark(row),
                content: nullable_text(row, "CONTENT"),
            })
            .collect(),
        bookmarks: bookmarks.iter().map(bookmark).collect(),
    };
    // 根据导出格式选择响应体类型与下载文件名
    let (response, filename) = if format == "markdown" {
        let response = (
            [(header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
            data.markdown(),
        )
            .into_response();
        (response, "attachment; filename=\"nekotribe-account.md\"")
    } else {
        (
            Json(data).into_response(),
            "attachment; filename=\"nekotribe-account.json\"",
        )
    };
    let mut response = private(response);
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static(filename),
    );
    Ok(response)
}
