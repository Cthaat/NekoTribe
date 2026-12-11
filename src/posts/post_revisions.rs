//! B2.1 edit history for ordinary posts.
use axum::{
    extract::{Extension, OriginalUri, Path, State},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::get,
    Router,
};
use serde_json::{json, Value};
use std::io::Read;

use super::{
    bookmark::interaction_identity,
    bookmark_collections::{parse_canonical_id, respond, use_pool, StoreResult},
};
use crate::{
    ai::{conversation_http::ModerationSettings, conversation_store::ModerationPolicy},
    auth::{login::js_trim, readiness, sessions::NativeState},
    db::{
        oracle::{bind_refs, bind_values, BindMap, DbError},
        pool::OraclePool,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::errors::ApiError,
};
use ::oracle::{sql_type::Clob, Connection, Row};

pub(crate) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B21_POST_REVISIONS").as_deref() != Ok("0")
}

pub(crate) fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "编辑历史暂不可用")
}

pub(crate) fn router() -> Router<NativeState> {
    if !enabled() {
        return Router::new();
    }
    Router::new().route("/api/v2/posts/{id}/revisions", get(read))
}

#[derive(Debug, PartialEq, Eq)]
struct Page {
    limit: usize,
    before: Option<u64>,
}

fn parse_page(raw: &str) -> Result<Page, ApiError> {
    let url = reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
    let invalid = || ApiError::bad_request("历史分页参数错误");
    let mut limit = None;
    let mut before = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "limit" if limit.is_none() => {
                let count = parse_canonical_id(&value, "limit 参数错误")?;
                if !(1..=50).contains(&count) {
                    return Err(invalid());
                }
                limit = Some(count as usize);
            }
            "before_revision_no" if before.is_none() => {
                before = Some(parse_canonical_id(&value, "before_revision_no 参数错误")?);
            }
            _ => return Err(invalid()),
        }
    }
    Ok(Page {
        limit: limit.unwrap_or(20),
        before,
    })
}

fn accounts(raw: &str) -> impl Iterator<Item = String> + '_ {
    raw.split(',')
        .map(js_trim)
        .filter(|name| !name.is_empty())
        .map(str::to_lowercase)
}

// The explicit platform list is the ceiling. The same live file used by the
// unread-summary rollout permits revocation between pages on every instance.
async fn reviewers(settings: Option<ModerationSettings>) -> ModerationPolicy {
    use tokio::io::AsyncReadExt;
    let listed = settings.map(|s| s.accounts).unwrap_or_default();
    let current = tokio::time::timeout(std::time::Duration::from_secs(1), async {
        let path = std::env::var_os("NEKOTRIBE_B12_MODERATION_ACCOUNTS_FILE")?;
        if !tokio::fs::metadata(&path).await.ok()?.is_file() {
            return None;
        }
        let file = tokio::fs::File::open(path).await.ok()?;
        let mut text = String::new();
        file.take(65537).read_to_string(&mut text).await.ok()?;
        (text.len() <= 65536 && !text.contains('\0')).then_some(text)
    })
    .await
    .ok()
    .flatten();
    let ceiling: std::collections::HashSet<_> = accounts(&listed).collect();
    let live: Vec<_> = current.as_deref().into_iter().flat_map(accounts).collect();
    let allowed = if live.iter().all(|item| ceiling.contains(item)) {
        live.join(",")
    } else {
        String::new()
    };
    ModerationPolicy::new("", &allowed)
}

pub(super) fn lob(row: &Row, index: usize) -> Result<Option<String>, DbError> {
    let Some(mut value) = row.get::<_, Option<Clob>>(index)? else {
        return Ok(None);
    };
    let mut text = String::new();
    value
        .read_to_string(&mut text)
        .map_err(|_| DbError::SchemaNotReady)?;
    Ok(Some(text))
}

const ACL: &str = "SELECT v.author_id,
  TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP),'YYYYMMDDHH24MISSFF6') AS snapshot_utc
  FROM v_post_feed_item v
  JOIN n_posts p ON p.post_id=v.post_id AND p.is_deleted=0
  WHERE v.post_id=:post_id AND p.post_type='post' AND fn_can_view_post(:viewer_id,v.post_id)=1";
const REVIEW_SCOPE: &str = "SELECT 1 FROM n_moderation_cases
  WHERE target_type='post' AND target_id=:post_id AND assigned_to=:viewer_id
  AND status IN ('pending','flagged') FETCH FIRST 1 ROW ONLY";
const PAGE_SQL: &str = r#"SELECT revision_no,content,markdown,
    TO_CHAR(archived_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS archived_at FROM (
      SELECT revision_no,content,markdown,archived_at FROM n_post_revisions
      WHERE post_id=:post_id AND (:before IS NULL OR revision_no<:before)
        AND archived_at > TO_TIMESTAMP(:snapshot_utc,'YYYYMMDDHH24MISSFF6')-INTERVAL '90' DAY
      ORDER BY revision_no DESC
    ) WHERE ROWNUM<=:cap ORDER BY revision_no DESC"#;

fn snapshot(
    db: &Connection,
    actor: u64,
    post: u64,
    page: Page,
    policy: ModerationPolicy,
) -> StoreResult<Value> {
    // This must be the first statement on the fresh Oracle connection.
    db.execute("SET TRANSACTION READ ONLY", &[])
        .map_err(DbError::from)?;
    let tx = OracleTx::new(db);
    let result: StoreResult<Value> = (|| {
        let access_binds = BindMap::from([
            ("post_id".into(), DbValue::I64(post as i64)),
            ("viewer_id".into(), DbValue::I64(actor as i64)),
        ]);
        let rows = tx.query(ACL, access_binds.clone())?;
        let missing = || ApiError::not_found("帖子不存在");
        let row = rows.first().ok_or_else(missing)?;
        let author = row
            .get("AUTHOR_ID")
            .and_then(DbValue::as_i64)
            .ok_or(DbError::SchemaNotReady)?;
        let snapshot = row
            .get("SNAPSHOT_UTC")
            .and_then(DbValue::as_str)
            .ok_or(DbError::SchemaNotReady)?;
        if author != actor as i64 {
            if !policy.allows(db, actor as i64).map_err(DbError::from)? {
                return Err(missing().into());
            }
            let scoped = match tx.query(REVIEW_SCOPE, access_binds) {
                Ok(rows) => !rows.is_empty(),
                Err(DbError::Oracle(ref error))
                    if error
                        .db_error()
                        .is_some_and(|e| matches!(e.code(), 942 | 904)) =>
                {
                    false
                }
                Err(error) => return Err(error.into()),
            };
            if !scoped {
                return Err(missing().into());
            }
        }
        readiness::check_post_revisions(db).map_err(|_| unavailable())?;
        let binds = bind_values(BindMap::from([
            ("post_id".into(), DbValue::I64(post as i64)),
            (
                "before".into(),
                page.before
                    .map_or(DbValue::Null, |v| DbValue::I64(v as i64)),
            ),
            ("cap".into(), DbValue::I64((page.limit + 1) as i64)),
            ("snapshot_utc".into(), DbValue::String(snapshot.to_owned())),
        ]));
        let refs = bind_refs(&binds);
        let mut statement = db
            .statement(PAGE_SQL)
            .lob_locator()
            .build()
            .map_err(DbError::from)?;
        let raw = statement.query_named(&refs).map_err(DbError::from)?;
        let mut data = Vec::new();
        for row in raw {
            let row = row.map_err(DbError::from)?;
            let revision = row.get::<_, i64>(0).map_err(DbError::from)?;
            if !(1..=9_007_199_254_740_991).contains(&revision) {
                return Err(unavailable().into());
            }
            data.push(
                json!({"revision_no":revision,"content":lob(&row,1)?,"markdown":lob(&row,2)?,
                "archived_at":row.get::<_,String>(3).map_err(DbError::from)?}),
            );
        }
        let has_next = data.len() > page.limit;
        data.truncate(page.limit);
        let before = if has_next {
            data.last().and_then(|item| item["revision_no"].as_i64())
        } else {
            None
        };
        Ok(json!({"code":200,"message":"success","data":data,
            "meta":{"has_next":has_next,"next_before_revision_no":before}}))
    })();
    let rollback = tx.rollback();
    let response = result?;
    rollback?;
    Ok(response)
}

async fn read(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    settings: Option<Extension<ModerationSettings>>,
    OriginalUri(uri): OriginalUri,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let (actor, post) = interaction_identity(&state, &raw, &headers).await?;
        let page = parse_page(uri.query().unwrap_or_default())?;
        let policy = reviewers(settings.map(|ext| ext.0)).await;
        use_pool(pool, move |db| snapshot(db, actor, post, page, policy)).await
    }
    .await;
    respond(&uri, result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_single_bounded_ascii_cursor_and_limit() {
        assert_eq!(
            parse_page("").unwrap(),
            Page {
                limit: 20,
                before: None
            }
        );
        assert_eq!(
            parse_page("limit=50&before_revision_no=9007199254740991")
                .unwrap()
                .limit,
            50
        );
        for value in [
            "limit=51",
            "limit=01",
            "before_revision_no=1&before_revision_no=2",
            "before_revision_no=9007199254740992",
            "page=2",
        ] {
            assert!(parse_page(value).is_err());
        }
    }
}
