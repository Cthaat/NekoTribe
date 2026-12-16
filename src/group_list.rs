// 群组列表查询与 HTTP 路由模块，支持发现广场（discover）、热门榜单（popular）与我加入的群组（mine）三种模式。
// 复用 `group_detail` 的公共表连接与卡片水合逻辑，按模式动态拼接可见性条件、活跃度加权公式与分页排序规则。
// 响应结果包含当前访问者的成员角色/加入状态，统一附带 `Cache-Control: private, no-store` 禁止共享缓存。

use crate::{
    auth::{
        session_list::{number, session_pagination, SessionPage},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        value::DbValue,
    },
    direct_history::query,
    group_detail::{hydrate, GroupDetail, GROUP_COLUMNS, GROUP_FROM},
    httpx::errors::ApiError,
};
use axum::{
    extract::{OriginalUri, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

/// 群组列表查询模式：发现广场、热门排行、我已加入的群组。
#[derive(Clone, Copy)]
pub enum Mode {
    Discover,
    Popular,
    Mine,
}
/// 群组列表查询请求参数。
/// `Popular` 模式仅使用 `limit`；`Discover`/`Mine` 模式使用 `page` 分页及 `search`/`privacy`/`category` 筛选条件。
pub struct Request {
    pub mode: Mode,
    pub page: SessionPage,
    pub limit: f64,
    pub search: String,
    pub privacy: String,
    pub category: String,
}
/// 群组列表查询结果枚举；若任一目标群组的群主公开资料缺失则返回 `OwnerMissing`。
pub enum Outcome {
    Found(Vec<Value>, u64),
    OwnerMissing,
}

/// 发现与我的群组模式共用的可选筛选子句：支持隐私、分类及对群名称/简介的小写模糊检索。
const FILTER: &str = " AND (:privacy IS NULL OR g.privacy=:privacy)
 AND (:category IS NULL OR g.category=:category)
 AND (:search IS NULL OR LOWER(g.group_name) LIKE :search OR LOWER(g.description) LIKE :search)";
/// 有效群组基础过滤条件：仅查询未软删除且处于活跃状态的群组。
const ACTIVE: &str = " WHERE g.is_deleted=0 AND g.is_active=1";

/// 按 `Mode` 动态拼装群组列表查询 SQL、统计分页总数并逐行水合群组详情卡片。
/// 热门模式固定按 `member_count*0.3 + post_count*0.7` 降序取前 `limit` 条并额外注入 `activity_score` 字段。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    request: Request,
    storage: &StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let viewer = DbValue::I64(i64::try_from(viewer).map_err(|_| DbError::SchemaNotReady)?);
    let mut binds = BindMap::from([("viewer_id".into(), viewer.clone())]);
    let mut from = format!("{GROUP_FROM}{ACTIVE}");
    let mut score = "CAST(NULL AS NUMBER)";
    let mut order = "g.member_count DESC,g.post_count DESC,g.created_at DESC,g.group_id DESC";
    let popular = matches!(request.mode, Mode::Popular);
    if popular {
        // 热门榜仅统计公开群组，按成员数(30%)与发帖数(70%)加权得分降序排列
        from.push_str(" AND g.privacy='public'");
        score = "ROUND(g.member_count*0.3+g.post_count*0.7,2)";
        order =
            "ROUND(g.member_count*0.3+g.post_count*0.7,2) DESC,g.member_count DESC,g.group_id DESC";
    } else {
        from.push_str(FILTER);
        if matches!(request.mode, Mode::Mine) {
            // 我的群组仅返回当前用户为 active 成员的群组，按入群时间倒序展示
            from.push_str(" AND m.status='active'");
            order = "m.joined_at DESC,g.group_id DESC";
        } else {
            // 发现模式展示公开群组以及当前用户已加入的私密群组
            from.push_str(" AND (g.privacy='public' OR m.status='active')");
        }
        let optional = |s: String| {
            if s.is_empty() {
                DbValue::Null
            } else {
                DbValue::String(s)
            }
        };
        let search = if request.search.is_empty() {
            DbValue::Null
        } else {
            DbValue::String(format!("%{}%", request.search))
        };
        binds.extend([
            ("privacy".into(), optional(request.privacy)),
            ("category".into(), optional(request.category)),
            ("search".into(), search),
        ]);
    }
    // 热门榜不返回总页数，跳过额外的 COUNT(*) 查询；其余模式先查总条数供 meta.has_next 使用
    let total = if popular {
        0
    } else {
        query(
            conn,
            &format!("SELECT COUNT(*) AS total {from}"),
            binds.clone(),
        )?
        .first()
        .and_then(|r| r.get("TOTAL"))
        .and_then(DbValue::as_i64)
        .and_then(|n| u64::try_from(n).ok())
        .ok_or(DbError::SchemaNotReady)?
    };
    let (start, end) = if popular {
        (1.0, request.limit)
    } else {
        (request.page.start, request.page.end)
    };
    binds.extend([
        ("start_row".into(), DbValue::F64(start)),
        ("end_row".into(), DbValue::F64(end)),
    ]);
    let rows=query(conn,&format!("SELECT * FROM ({GROUP_COLUMNS},{score} AS activity_score,ROW_NUMBER() OVER (ORDER BY {order}) AS rn {from})
        WHERE rn BETWEEN :start_row AND :end_row ORDER BY rn"),binds)?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut group = match hydrate(conn, viewer.clone(), row, storage)? {
            GroupDetail::Found(group) => group,
            GroupDetail::OwnerMissing => return Ok(Outcome::OwnerMissing),
            GroupDetail::Missing => return Err(DbError::SchemaNotReady),
        };
        // 热门模式向每条群组卡片补充计算出的活跃度得分
        if popular {
            group["activity_score"] = json!(match row.get("ACTIVITY_SCORE") {
                Some(DbValue::F64(n)) => *n,
                Some(DbValue::I64(n)) => *n as f64,
                _ => return Err(DbError::SchemaNotReady),
            });
        }
        items.push(group);
    }
    Ok(Outcome::Found(items, total))
}

/// 三类群组列表端点的公共 HTTP 处理器。
/// 负责用户鉴权、单值查询参数提取、`category` 枚举白名单校验、`limit` 封顶 50，以及按模式组装响应 `meta` 与防缓存头。
async fn route(
    state: NativeState,
    uri: axum::http::Uri,
    headers: HeaderMap,
    mode: Mode,
) -> Response {
    let result=async {
        let viewer=crate::posts::bookmark::interaction_actor(&state,&headers).await?;
        let raw=uri.query().unwrap_or_default();
        let url=reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
        // 同名参数仅接受单值；重复出现时视作未指定（返回空字符串）
        let get=|name:&str| {
            let mut values=url.query_pairs().filter(|(key,_)|key==name);
            match (values.next(),values.next()){(Some((_,v)),None)=>v.into_owned(),_=>String::new()}
        };
        let trim=|s:String|s.trim_matches(|c:char|(c.is_whitespace() && c!='\u{0085}')||c=='\u{feff}').to_owned();
        let popular=matches!(mode,Mode::Popular);
        // 热门模式忽略 q/privacy/category 筛选条件，仅受 limit 控制返回数量
        let (search,privacy,category)=if popular {(String::new(),String::new(),String::new())}else{
            (trim(get("q")).to_lowercase(),get("privacy"),trim(get("category")))
        };
        if !matches!(category.as_str(),""|"tech"|"game"|"music"|"art"|"life"|"study"|"work"|"other"){
            return Err(ApiError::bad_request("category 参数错误"));
        }
        let page=session_pagination(raw);
        // 热门条数默认 10 条，最高限制为 50 条
        let limit=number(&get("limit")).unwrap_or(10.0).min(50.0);
        let request=Request{mode,page,limit,search,privacy,category};
        let (items,total)=match state.repository.list_groups(viewer,request,&state.storage_urls).await
            .map_err(|_|ApiError::server_error("服务器内部错误"))? {
            Outcome::Found(items,total)=>(items,total),
            Outcome::OwnerMissing=>return Err(ApiError::not_found("用户不存在")),
        };
        let meta=if popular{json!({"limit":limit})}else{
            json!({"page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64})
        };
        Ok::<_,ApiError>(Json(json!({"code":200,"message":"success","data":items,"meta":meta})))
    }.await;
    let mut response = result.into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// HTTP 路由：分页发现公开群组及当前用户已加入的群组。
pub(crate) async fn discover(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    route(state, uri, headers, Mode::Discover).await
}
/// HTTP 路由：按活跃度加权得分获取公开热门群组榜单。
pub(crate) async fn popular(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    route(state, uri, headers, Mode::Popular).await
}
/// HTTP 路由：分页获取当前登录用户已加入（`active`）的群组列表。
pub(crate) async fn mine(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    route(state, uri, headers, Mode::Mine).await
}
