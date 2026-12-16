// 负责用户审核队列的筛选、排序与分页查询，同时支持 user_actions 处置后按 user_id 精确回读单用户视图。
// 底层查询由 contracts/requirements/moderation-user-queue.json 驱动，聚合用户直接被举报与帖子被举报的总次数，
// 并关联当前生效中的最新一条封禁/禁言限制及到期时间。
use crate::{
    ai::conversation_http::ModerationSettings,
    auth::{
        login::js_trim,
        session_list::{session_pagination, SessionPage},
        session_repository::{nullable_text, row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        value::DbValue,
    },
    direct_history::query,
    moderation::appeals::{authorized, private, server_error},
};
use axum::{
    extract::{OriginalUri, State},
    http::HeaderMap,
    response::Response,
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;

/// 用户审核队列契约结构，映射 `contracts/requirements/moderation-user-queue.json`。
#[derive(Deserialize)]
struct Contract {
    /// 允许的排序方式白名单（如 `newest`、`oldest`、`reports`）。
    sorts: Vec<String>,
    /// 聚合举报计数、分页与生效限制的主查询 SQL。
    sql: String,
}

/// 懒加载并缓存编译期嵌入的用户审核队列契约。
fn contract() -> &'static Contract {
    static SPEC: OnceLock<Contract> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/moderation-user-queue.json"
        ))
        .expect("valid moderation user queue contract")
    })
}

/// 用户审核队列查询参数。
pub struct Filters {
    /// 可选账号状态过滤条件（为 `None` 时不过滤）。
    pub status: Option<String>,
    /// 可选关键词搜索（按用户名、昵称或邮箱子串不区分大小写匹配）。
    pub search: Option<String>,
    /// 排序规则，需匹配契约 `sorts` 白名单。
    pub sort: String,
    /// 分页窗口参数。
    pub page: SessionPage,
    /// 头像等媒体资源 URL 规范化策略。
    pub storage: StorageUrlPolicy,
}

/// 执行用户审核队列全量分页查询，返回当前页用户列表与匹配总数。
pub(crate) fn execute(conn: &oracle::Connection, f: Filters) -> Result<(Vec<Value>, i64), DbError> {
    read(conn, None, f)
}

/// 读取用户审核视图；传入 `user_id` 时用于精准回读单用户最新状态，否则按筛选条件分页返回。
pub(super) fn read(
    conn: &oracle::Connection,
    user_id: Option<i64>,
    f: Filters,
) -> Result<(Vec<Value>, i64), DbError> {
    let rows = query(
        conn,
        &contract().sql,
        BindMap::from([
            (
                "user_id".into(),
                user_id.map(DbValue::I64).unwrap_or(DbValue::Null),
            ),
            ("status".into(), DbValue::from_option_string(f.status)),
            ("q".into(), DbValue::from_option_string(f.search)),
            ("sort".into(), DbValue::String(f.sort)),
            ("start_row".into(), DbValue::F64(f.page.start)),
            ("end_row".into(), DbValue::F64(f.page.end)),
        ]),
    )?;
    // SQL 通过 LEFT JOIN 将筛选总数 TOTAL 附在每行中；即使当前页无数据，首行仍携带总条数
    let total = rows
        .first()
        .map(|row| row_number(row, "TOTAL"))
        .unwrap_or(0);
    // 跳过空页场景下 LEFT JOIN 产生的占位行（USER_ID 为空或 <= 0），并规范化头像链接
    let items=rows.iter().filter(|row| row_number(row,"USER_ID")>0).map(|row| {
        let avatar=f.storage.normalize_avatar(&row_text(row,"AVATAR_URL")).map_err(|_| DbError::SchemaNotReady)?;
        Ok(json!({
            "user_id":row_number(row,"USER_ID"),"username":row_text(row,"USERNAME"),
            "display_name":row_text(row,"DISPLAY_NAME"),"avatar_url":avatar,"email":row_text(row,"EMAIL"),
            "status":row_text(row,"STATUS"),"is_active":row_number(row,"IS_ACTIVE"),"is_verified":row_number(row,"IS_VERIFIED"),
            "followers_count":row_number(row,"FOLLOWERS_COUNT"),"posts_count":row_number(row,"POSTS_COUNT"),
            "likes_count":row_number(row,"LIKES_COUNT"),"report_count":row_number(row,"REPORT_COUNT"),
            "active_restriction":nullable_text(row,"ACTIVE_RESTRICTION"),"restriction_until":nullable_text(row,"RESTRICTION_UNTIL"),
            "created_at":row_text(row,"CREATED_AT"),"updated_at":row_text(row,"UPDATED_AT")
        }))
    }).collect::<Result<_,DbError>>()?;
    Ok((items, total))
}

/// HTTP 接口处理函数：分页列出用户审核队列，要求审核权限并禁止缓存响应。
pub(crate) async fn list(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    settings: Option<Extension<ModerationSettings>>,
    headers: HeaderMap,
) -> Response {
    private(async {
        authorized(&state,&headers,settings).await?;
        let raw=uri.query().unwrap_or_default();
        let url=reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
        // 仅接受唯一出现的查询参数；重复传参视为无效并忽略，避免歧义筛选
        let value=|name:&str|{
            let mut values=url.query_pairs().filter(|(k,_)| k==name).map(|(_,v)| v);
            values.next().filter(|_| values.next().is_none()).map(|v| v.into_owned())
        };
        let page=session_pagination(raw);
        let filters=Filters{
            // status 为空或 "all" 时视为不按状态筛选
            status:value("status").filter(|s| !s.is_empty() && s!="all"),
            search:value("q").map(|s| js_trim(&s).to_owned()).filter(|q| !q.is_empty()),
            // 排序值不在白名单内时统一回落为默认最新排序
            sort:value("sort").filter(|s| contract().sorts.contains(s)).unwrap_or_else(|| "newest".into()),
            page,
            storage:state.storage_urls.clone(),
        };
        let (data,total)=state.repository.moderation_users(filters).await.map_err(|_| server_error())?;
        Ok(Json(json!({"code":200,"message":"moderation users listed","data":data,
            "meta":{"page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64}})))
    }.await)
}
