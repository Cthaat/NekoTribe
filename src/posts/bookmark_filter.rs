// B2.1 我的收藏按收藏夹筛选模块，服务于 `GET /api/v2/users/me/bookmarks?collection_id=...`。
// 支持按具体收藏夹 ID 或 `unassigned`（未归入任何收藏夹）筛选帖子列表，通过单条 Oracle CTE 查询
// 在同一语句快照内原子完成收藏夹归属检验、总数统计、可见性过滤与分页窗口截取。
use crate::{
    auth::{
        readiness,
        session_repository::{append_post_list_conditions, post_json, row_number, POST_DETAIL_SQL},
    },
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::errors::ApiError,
};
use serde_json::Value;

use super::{
    bookmark_collections::{enabled, missing_collection, parse_canonical_id, use_pool},
    list::PostListQuery,
};

/// 收藏列表的收藏夹筛选条件：未归入任何收藏夹，或归属于指定收藏夹 ID。
#[derive(Clone, Copy)]
pub(super) enum Filter {
    Unassigned,
    Collection(u64),
}

/// 提取查询串中全部 `collection_id` 参数值，供检测是否存在筛选以及防止重复传参。
fn parameters(raw: &str) -> Vec<String> {
    reqwest::Url::parse(&format!("http://localhost/?{raw}"))
        .expect("fixed URL")
        .query_pairs()
        .filter(|(key, _)| key == "collection_id")
        .map(|(_, value)| value.into_owned())
        .collect()
}

/// 判断当前请求是否命中“我的收藏 + 收藏夹筛选”分流条件（需开启 B2.1 且携带 `collection_id`）。
pub(super) fn requested(uri: &axum::http::Uri) -> bool {
    enabled()
        && uri.path() == "/api/v2/users/me/bookmarks"
        && !parameters(uri.query().unwrap_or_default()).is_empty()
}

/// 解析查询串中的单个 `collection_id`：仅接受 `"unassigned"` 或规范正整数，重复或非法值返回 400。
pub(super) fn parse(raw: &str) -> Result<Filter, ApiError> {
    let invalid = "collection_id 参数错误";
    match parameters(raw).as_slice() {
        [value] if value == "unassigned" => Ok(Filter::Unassigned),
        [value] => parse_canonical_id(value, invalid).map(Filter::Collection),
        _ => Err(ApiError::bad_request(invalid)),
    }
}

/// 构造单快照 CTE 分页查询 SQL 与绑定参数：结合可见性、主收藏、收藏夹归属、时间线与搜索过滤条件。
fn statement(query: &PostListQuery, filter: Filter, actor: u64) -> (String, BindMap) {
    let columns = POST_DETAIL_SQL
        .split_once(" FROM v_post_feed_item v WHERE ")
        .expect("fixed SQL")
        .0;
    let mut binds = BindMap::from([
        ("viewer_id".into(), DbValue::I64(actor as i64)),
        ("start_row".into(), DbValue::F64(query.page.start)),
        ("end_row".into(), DbValue::F64(query.page.end)),
    ]);
    let mut condition = String::from(
        " WHERE fn_can_view_post(:viewer_id,v.post_id)=1
          AND EXISTS (SELECT 1 FROM n_post_bookmarks b WHERE b.user_id=:viewer_id AND b.post_id=v.post_id)"
    );
    // `owned` 表达式用于在同一查询内验证目标收藏夹归属当前用户；未归类筛选不依赖具体收藏夹，恒为 1。
    let owned = match filter {
        Filter::Unassigned => {
            // 仅排除归属于当前用户“仍然存在的收藏夹”的帖子，防止残留脏映射误隐未归类帖子。
            condition.push_str(
                " AND NOT EXISTS (
                SELECT 1 FROM n_bookmark_collection_items i JOIN n_bookmark_collections c
                ON c.collection_id=i.collection_id AND c.owner_id=i.owner_id
                WHERE i.owner_id=:viewer_id AND i.post_id=v.post_id)",
            );
            "1"
        }
        Filter::Collection(id) => {
            binds.insert("collection_id".into(), DbValue::I64(id as i64));
            condition.push_str(" AND EXISTS (SELECT 1 FROM n_bookmark_collection_items i
              WHERE i.collection_id=:collection_id AND i.owner_id=:viewer_id AND i.post_id=v.post_id)");
            "CASE WHEN EXISTS (SELECT 1 FROM n_bookmark_collections c
               WHERE c.collection_id=:collection_id AND c.owner_id=:viewer_id) THEN 1 ELSE 0 END"
        }
    };
    let timeline = match query.timeline.as_str() {
        "following" => 1,
        "mentions" => 2,
        _ => 0,
    };
    append_post_list_conditions(&mut condition, timeline, !query.search.is_empty());
    if !query.search.is_empty() {
        binds.insert("q".into(), DbValue::String(format!("%{}%", query.search)));
        binds.insert(
            "tag_q".into(),
            DbValue::String(format!("%{}%", query.tag_search)),
        );
    }
    let order = match query.sort.as_str() {
        "oldest" => "v.created_at ASC",
        "popular" => "v.engagement_score DESC,v.created_at DESC",
        _ => "v.created_at DESC",
    };
    // Keep an aggregate/control row for empty or out-of-range pages. The owner,
    // exact count, visibility and page all use the same Oracle statement snapshot.
    let sql = format!("WITH gate AS (SELECT {owned} AS owned FROM dual),
      matching AS ({columns},ROW_NUMBER() OVER (ORDER BY {order}) AS rn FROM v_post_feed_item v{condition}),
      totals AS (SELECT COUNT(*) AS total FROM matching)
      SELECT m.*,gate.owned,totals.total FROM totals CROSS JOIN gate
      LEFT JOIN matching m ON gate.owned=1 AND m.rn BETWEEN :start_row AND :end_row ORDER BY m.rn");
    (sql, binds)
}

/// 执行收藏夹筛选分页查询：先验表就绪度，再依控制行 `OWNED` 校验归属（无权返回 404），返回当前页帖子与总条数。
pub(super) async fn list(
    pool: OraclePool,
    actor: u64,
    query: PostListQuery,
    filter: Filter,
) -> Result<(Vec<Value>, u64), ApiError> {
    let (sql, binds) = statement(&query, filter, actor);
    use_pool(pool, move |db| {
        readiness::check_bookmark_collections(db)?;
        let rows = OracleTx::new(db).query(&sql, binds)?;
        // 首行必由 totals CROSS JOIN gate 产出：OWNED != 1 表示指定收藏夹不存在或不属于当前用户。
        let first = rows.first().ok_or(DbError::SchemaNotReady)?;
        if row_number(first, "OWNED") != 1 {
            return Err(missing_collection().into());
        }
        let total =
            u64::try_from(row_number(first, "TOTAL")).map_err(|_| DbError::SchemaNotReady)?;
        // 空页或越界页时 LEFT JOIN 会保留一行 POST_ID 为空的占位控制行，通过 POST_ID > 0 过滤掉。
        let posts = rows
            .iter()
            .filter(|r| row_number(r, "POST_ID") > 0)
            .map(|r| post_json(r, Some(actor)))
            .collect();
        Ok((posts, total))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_keeps_fractional_window_and_matches_total_and_page() {
        let query = super::super::list::parse_post_list_query(
            "collection_id=42&page=2.5&page_size=7.5&q=%23moon&sort=oldest&timeline=following",
        );
        let filter = parse("collection_id=42").unwrap();
        let (sql, binds) = statement(&query, filter, 7);
        assert_ne!(query.page.end, query.page.end.trunc());
        assert_eq!(binds["start_row"], DbValue::F64(query.page.start));
        assert_eq!(binds["end_row"], DbValue::F64(query.page.end));
        assert!(sql.contains("COUNT(*) AS total FROM matching"));
        assert!(sql.contains("LEFT JOIN matching"));
        assert!(sql.contains("n_user_follows"));
        assert!(parse("collection_id=42&collection_id=unassigned").is_err());
        assert!(parse("collection_id=0").is_err());
        assert!(parse("collection_id=4.2").is_err());
    }
}
