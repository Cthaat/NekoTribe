//! B2.1 edit history for ordinary posts.
// B2.1 普通帖编辑历史查询接口（`GET /api/v2/posts/{id}/revisions`）与只读快照访问控制模块。
// 核心流程：校验特性开关与登录身份 -> 严格解析游标分页参数 `limit`/`before_revision_no` -> 结合平台审核账号上限与实时撤销文件构造审核策略 -> 在全新 Oracle 连接首句开启 `SET TRANSACTION READ ONLY` 一致性快照事务，依次校验帖子可见性、作者/指派审核员权限及 90 天保留窗口内的修订快照 -> 读取完整 CLOB 并回滚只读事务后返回分页 JSON。
// 关键不变量：非作者且无对应待审工单的请求一律返回 404 避免信息泄露；实时审核账号文件须为平台配置子集且不超过 64 KiB、不含空字节；`SET TRANSACTION READ ONLY` 必须作为连接首条语句执行。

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

/// 检查 B2.1 普通帖编辑历史特性开关；默认开启，仅当 `NEKOTRIBE_B21_POST_REVISIONS=0` 时关闭。
pub(crate) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B21_POST_REVISIONS").as_deref() != Ok("0")
}

/// 构造编辑历史表结构未就绪或数据异常时的 50301 服务暂不可用错误。
pub(crate) fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "编辑历史暂不可用")
}

/// 按特性开关条件装配普通帖编辑历史查询路由。
pub(crate) fn router() -> Router<NativeState> {
    if !enabled() {
        return Router::new();
    }
    Router::new().route("/api/v2/posts/{id}/revisions", get(read))
}

/// 编辑历史游标分页参数：页大小上限 `limit` 与向前翻页游标 `before`（对应 `before_revision_no`）。
#[derive(Debug, PartialEq, Eq)]
struct Page {
    limit: usize,
    before: Option<u64>,
}

/// 严格解析历史分页查询参数：仅接受至多出现一次的 `limit`（1..=50，默认 20）与规范正整数 `before_revision_no`，拒绝一切未知或重复参数。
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

/// 解析逗号分隔的审核账号列表，执行 JS 空白裁剪、去空项并统一转为小写。
fn accounts(raw: &str) -> impl Iterator<Item = String> + '_ {
    raw.split(',')
        .map(js_trim)
        .filter(|name| !name.is_empty())
        .map(str::to_lowercase)
}

// The explicit platform list is the ceiling. The same live file used by the
// unread-summary rollout permits revocation between pages on every instance.
/// 构造当前请求生效的审核员访问策略：
/// 以平台静态配置 `ModerationSettings.accounts` 为最大权限上限，带 1 秒超时读取实时账号文件 `NEKOTRIBE_B12_MODERATION_ACCOUNTS_FILE`（限 64 KiB、禁 `\0`），仅当实时列表全部落于上限集合内时才放行，支持多实例在翻页间即时吊销权限。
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
        // 最多读取 65537 字节以精确检测是否超过 64 KiB 限制，避免读入超大文件。
        file.take(65537).read_to_string(&mut text).await.ok()?;
        (text.len() <= 65536 && !text.contains('\0')).then_some(text)
    })
    .await
    .ok()
    .flatten();
    let ceiling: std::collections::HashSet<_> = accounts(&listed).collect();
    let live: Vec<_> = current.as_deref().into_iter().flat_map(accounts).collect();
    // 若实时文件包含超出平台上限的账号则整体拒绝（fail-closed），确保运行时文件无法提权。
    let allowed = if live.iter().all(|item| ceiling.contains(item)) {
        live.join(",")
    } else {
        String::new()
    };
    ModerationPolicy::new("", &allowed)
}

/// 从启用了 `lob_locator()` 的 Oracle 行按列索引流式读取完整可选 `CLOB` 文本。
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

/// 校验普通帖未删除、在信息流中可见且当前用户拥有可见权限，同时采集只读快照基准 UTC 时间戳。
const ACL: &str = "SELECT v.author_id,
  TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP),'YYYYMMDDHH24MISSFF6') AS snapshot_utc
  FROM v_post_feed_item v
  JOIN n_posts p ON p.post_id=v.post_id AND p.is_deleted=0
  WHERE v.post_id=:post_id AND p.post_type='post' AND fn_can_view_post(:viewer_id,v.post_id)=1";
/// 校验审核员是否确实被指派了该帖子处于 `pending`/`flagged` 状态的活跃审核工单。
const REVIEW_SCOPE: &str = "SELECT 1 FROM n_moderation_cases
  WHERE target_type='post' AND target_id=:post_id AND assigned_to=:viewer_id
  AND status IN ('pending','flagged') FETCH FIRST 1 ROW ONLY";
/// 按 `revision_no DESC` 游标分页查询 90 天保留窗口内的历史修订（多取 1 行以判定 `has_next`）。
const PAGE_SQL: &str = r#"SELECT revision_no,content,markdown,
    TO_CHAR(archived_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') AS archived_at FROM (
      SELECT revision_no,content,markdown,archived_at FROM n_post_revisions
      WHERE post_id=:post_id AND (:before IS NULL OR revision_no<:before)
        AND archived_at > TO_TIMESTAMP(:snapshot_utc,'YYYYMMDDHH24MISSFF6')-INTERVAL '90' DAY
      ORDER BY revision_no DESC
    ) WHERE ROWNUM<=:cap ORDER BY revision_no DESC"#;

/// 在 `SET TRANSACTION READ ONLY` 一致性只读快照中执行权限校验与历史修订分页查询。
/// 无论成功或失败均会在函数返回前显式回滚事务，确保归还连接池时连接不残留只读事务状态。
fn snapshot(
    db: &Connection,
    actor: u64,
    post: u64,
    page: Page,
    policy: ModerationPolicy,
) -> StoreResult<Value> {
    // This must be the first statement on the fresh Oracle connection.
    // 在连接首句开启只读事务，确保 ACL 校验与后续分页读取基于同一时间点一致性视图。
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
        // 非作者访问时必须同时满足：在实时审核员名单中，且存在指派给本人的活跃帖子审核工单；不满足统一伪装返回 404。
        if author != actor as i64 {
            if !policy.allows(db, actor as i64).map_err(DbError::from)? {
                return Err(missing().into());
            }
            let scoped = match tx.query(REVIEW_SCOPE, access_binds) {
                Ok(rows) => !rows.is_empty(),
                // 审核工单表/列尚未部署（ORA-00942/ORA-00904）时视作无审核作用域，保守拒绝。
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
        // 在确认访问权限后再校验修订表就绪，避免向未授权用户暴露 50301 内部部署状态。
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
        // 启用 `lob_locator()` 以完整读取超过 4000 字节的历史正文与 Markdown CLOB。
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
        // 通过多取的 1 行判断是否还有更早修订，并截断至请求的 `limit` 大小。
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

/// 普通帖编辑历史分页查询 HTTP 处理器，编排鉴权、分页解析、实时审核策略加载与只读快照查询。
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
