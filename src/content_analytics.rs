// 内容分析统计只读接口模块。
//
// 职责：提供三类统计查询——单帖互动分析（`Post`）、用户维度汇总统计（`Summary`）与用户按日趋势（`Daily`）。
// 核心流程：根据请求路径区分查询类型并执行权限前置拦截 -> 从 `contracts/requirements/content-analytics.json`
// 懒加载契约 SQL 与绑定参数 -> 将 Oracle 查询结果映射为 `AnalyticsOutcome` -> 统一附带 `private, no-store` 返回。

use crate::{
    auth::{
        session_list::number,
        session_repository::{row_float, row_number, row_text},
        sessions::NativeState,
    },
    db::{oracle::BindMap, row::DbRow, value::DbValue},
    httpx::errors::ApiError,
    posts::bookmark::interaction_identity,
};
use axum::{
    extract::{OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use std::sync::OnceLock;

/// 内容分析的三种查询模式。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum AnalyticsKind {
    /// 单个帖子的浏览/点赞/评论/转发/互动率分析（仅帖子作者可看）。
    Post,
    /// 用户层面的发文量、获赞量、互动分及本人点赞/评论行为汇总（受资料可见性与拉黑限制）。
    Summary,
    /// 用户本人近 `days` 天（范围 7..=90，默认 14）的逐日发文与互动趋势。
    Daily { days: i64 },
}

/// 内容分析查询映射结果，区分目标不可见、越权访问与正常数据。
pub enum AnalyticsOutcome {
    /// 目标帖子/用户不存在、不可见，或帖子统计记录缺失。
    Missing,
    /// 帖子对查看者可见但查看者非帖子作者，禁止查看作者专属统计。
    NotOwner,
    /// 查询成功，携带格式化后的统计 JSON。
    Data(Value),
}

impl AnalyticsKind {
    /// 按统计类型获取契约中对应的 Oracle SQL 与命名参数绑定（含 `:viewer_id`、`:target_id`，每日趋势附加 `:days`）。
    pub(crate) fn oracle_query(self, viewer: u64, id: u64) -> (&'static str, BindMap) {
        #[derive(serde::Deserialize)]
        struct Statements {
            post: String,
            summary: String,
            daily: String,
        }
        static SQL: OnceLock<Statements> = OnceLock::new();
        let sql = SQL.get_or_init(|| {
            serde_json::from_str(include_str!(
                "../contracts/requirements/content-analytics.json"
            ))
            .expect("valid content analytics SQL")
        });
        let mut binds = BindMap::from([
            ("viewer_id".into(), DbValue::I64(viewer as i64)),
            ("target_id".into(), DbValue::I64(id as i64)),
        ]);
        let statement = match self {
            Self::Post => &sql.post,
            Self::Summary => &sql.summary,
            Self::Daily { days } => {
                binds.insert("days".into(), DbValue::I64(days));
                &sql.daily
            }
        };
        (statement, binds)
    }

    /// 将数据库查询行映射为 `AnalyticsOutcome`，并在单帖场景中依据 `IS_OWNER` 与 `STATS_POST_ID` 完成所有权与数据完整性校验。
    pub(crate) fn map_rows(self, rows: &[DbRow]) -> AnalyticsOutcome {
        let Some(row) = rows.first() else {
            return AnalyticsOutcome::Missing;
        };
        let value = match self {
            Self::Post => {
                // 帖子可见但非作者本人时返回 `NotOwner`（HTTP 422），与帖子不存在（404）区分开。
                if row_number(row, "IS_OWNER") != 1 {
                    return AnalyticsOutcome::NotOwner;
                }
                // 契约 SQL 通过 LEFT JOIN 关联 `n_post_stats`，统计行不存在时视为数据缺失。
                if row_number(row, "STATS_POST_ID") <= 0 {
                    return AnalyticsOutcome::Missing;
                }
                json!({
                    "post_id": row_number(row, "POST_ID"),
                    "views_count": row_number(row, "VIEWS_COUNT"),
                    "likes_count": row_number(row, "LIKES_COUNT"),
                    "comments_count": row_number(row, "COMMENTS_COUNT"),
                    "replies_count": row_number(row, "REPLIES_COUNT"),
                    "retweets_count": row_number(row, "RETWEETS_COUNT"),
                    "engagement_score": row_float(row, "ENGAGEMENT_SCORE"),
                    "like_rate": row_float(row, "LIKE_RATE")
                })
            }
            Self::Summary => json!({
                "user_id": row_number(row, "USER_ID"),
                "total_posts": row_number(row, "TOTAL_POSTS"),
                "posts_this_week": row_number(row, "POSTS_THIS_WEEK"),
                "posts_this_month": row_number(row, "POSTS_THIS_MONTH"),
                "total_likes_received": row_number(row, "TOTAL_LIKES_RECEIVED"),
                "avg_likes_per_post": row_float(row, "AVG_LIKES_PER_POST"),
                "total_likes_given": row_number(row, "TOTAL_LIKES_GIVEN"),
                "total_comments_made": row_number(row, "TOTAL_COMMENTS_MADE"),
                "engagement_score": row_float(row, "ENGAGEMENT_SCORE")
            }),
            // 每日趋势按天生成连续行数组（由 SQL 的 `CONNECT BY LEVEL <= :days` 补齐无数据日期）。
            Self::Daily { .. } => Value::Array(
                rows.iter()
                    .map(|row| {
                        json!({
                            "day": row_text(row, "DAY"),
                            "posts_count": row_number(row, "POSTS_COUNT"),
                            "likes_received": row_number(row, "LIKES_RECEIVED"),
                            "comments_received": row_number(row, "COMMENTS_RECEIVED"),
                            "retweets_received": row_number(row, "RETWEETS_RECEIVED"),
                            "likes_given": row_number(row, "LIKES_GIVEN"),
                            "comments_made": row_number(row, "COMMENTS_MADE"),
                            "engagement_score": row_number(row, "ENGAGEMENT_SCORE")
                        })
                    })
                    .collect(),
            ),
        };
        AnalyticsOutcome::Data(value)
    }
}

/// 解析查询串中的 `days` 参数：重复传参或非法数值均回退为默认值 14，并将结果钳制到 `[7, 90]` 天。
fn daily_days(query: &str) -> i64 {
    let url = reqwest::Url::parse(&format!("http://localhost/?{query}")).expect("fixed URL");
    let mut values = url.query_pairs().filter(|(key, _)| key == "days");
    let first = values.next().and_then(|(_, value)| number(&value));
    // 出现多个 `days` 参数时拒绝歧义并回退默认值。
    let days = if values.next().is_some() { None } else { first };
    days.unwrap_or(14.0).clamp(7.0, 90.0) as i64
}

/// Axum HTTP 处理器：按请求路径路由至帖子分析、用户汇总或用户按日分析接口，并强制禁止缓存。
pub(crate) async fn read(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result: Result<Json<Value>, ApiError> = async {
        // 解析登录查看者与路径目标 ID（`post_id` 或 `user_id`）。
        let (viewer, id) = interaction_identity(&state, &raw, &headers).await?;
        let kind = if uri.path().ends_with("/daily") {
            // 按日明细仅允许本人查看；非本人请求直接返回 404，避免暴露他人账号存在性。
            if viewer != id {
                return Err(ApiError::not_found("用户不存在"));
            }
            AnalyticsKind::Daily {
                days: daily_days(uri.query().unwrap_or_default()),
            }
        } else if uri.path().starts_with("/api/v2/posts/") {
            AnalyticsKind::Post
        } else {
            AnalyticsKind::Summary
        };
        let outcome = state
            .repository
            .read_content_analytics(viewer, id, kind)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        match outcome {
            AnalyticsOutcome::Missing => Err(ApiError::not_found(if kind == AnalyticsKind::Post {
                "帖子不存在"
            } else {
                "用户不存在"
            })),
            AnalyticsOutcome::NotOwner => Err(ApiError::unprocessable("只能查看自己帖子的统计")),
            AnalyticsOutcome::Data(data) => {
                // 保持与历史接口契约一致的响应 message 文案。
                let message = if matches!(kind, AnalyticsKind::Daily { .. }) {
                    "user daily analytics"
                } else {
                    "success"
                };
                Ok(Json(
                    json!({"code": 200, "message": message, "data": data, "meta": null}),
                ))
            }
        }
    }
    .await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}
