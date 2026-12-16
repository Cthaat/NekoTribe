//! B2.1 owner-scoped bookmark collections. Enabled only for the draft rollout.
// B2.1 用户私有收藏夹（Bookmark Collections）CRUD 模块及收藏夹子系统公共原语。
// 提供 `/api/v2/users/me/bookmark-collections` 与 `/{id}` 的查询、创建、更新、删除路由，
// 并向 `bookmark_filter`、`bookmark_membership` 共享所有者行锁、原子事务封装、连接池错误映射与响应构造。
// 关键不变量：所有写操作均先对 `n_users` 行加 `FOR UPDATE` 锁串行化同用户并发写；单用户上限 50 个且名称唯一。
use axum::{
    body::{to_bytes, Body},
    extract::{Extension, OriginalUri, Path, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, patch},
    Json, Router,
};
use serde_json::{json, Value};

use crate::{
    auth::{readiness, sessions::NativeState},
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::{errors::ApiError, response::V2Response},
    posts::bookmark::{interaction_actor, interaction_identity},
};

/// JS 安全正整数上限（`Number.MAX_SAFE_INTEGER`），约束收藏夹与帖子 ID 合法范围。
const MAX_ID: u64 = 9_007_199_254_740_991;
/// 收藏夹自定义排序权重下限。
const MIN_SORT_ORDER: i64 = -100_000;
/// 收藏夹自定义排序权重上限。
const MAX_SORT_ORDER: i64 = 100_000;
/// 允许使用的收藏夹图标标识白名单。
const ICONS: [&str; 6] = ["bookmark", "sparkles", "code", "book", "heart", "folder"];
/// 单个用户允许创建的收藏夹数量上限。
const MAX_COLLECTIONS: i64 = 50;

/// 检查 B2.1 收藏夹特性开关（默认开启，仅当 `NEKOTRIBE_B21_BOOKMARK_COLLECTIONS == "0"` 时关闭）。
pub(crate) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B21_BOOKMARK_COLLECTIONS").as_deref() != Ok("0")
}
/// 经校验后的创建收藏夹输入参数。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateInput {
    pub name: String,
    pub description: Option<String>,
    pub icon_key: String,
    pub sort_order: i64,
}

/// 经校验后的部分更新收藏夹输入；`description` 采用双层 `Option` 区分“未修改”与“显式置空”。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UpdateInput {
    pub name: Option<String>,
    pub description: Option<Option<String>>,
    pub icon_key: Option<String>,
    pub sort_order: Option<i64>,
}

fn num(key: &str, value: u64) -> (String, DbValue) {
    (key.to_owned(), DbValue::I64(value as i64))
}

fn signed(key: &str, value: i64) -> (String, DbValue) {
    (key.to_owned(), DbValue::I64(value))
}

fn text_bind(key: &str, value: &str) -> (String, DbValue) {
    (key.to_owned(), DbValue::String(value.to_owned()))
}

fn nullable_text_bind(key: &str, value: Option<&str>) -> (String, DbValue) {
    (
        key.to_owned(),
        value.map_or(DbValue::Null, |v| DbValue::String(v.to_owned())),
    )
}

/// 构造与 JS `String.prototype.trim()` 对齐的去空白逻辑（保留 `\u{0085}`、裁剪 BOM `\u{feff}`）。
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}

/// 检查字符串是否包含 ASCII 控制字符（如换行、NUL 等）。
fn has_control(value: &str) -> bool {
    value.bytes().any(|b| b.is_ascii_control())
}

/// 严格解析规范正整数 ID：拒绝空串、前导零、非数字及超过 `MAX_ID` 的值。
pub(super) fn parse_canonical_id(raw: &str, error_message: &'static str) -> Result<u64, ApiError> {
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::bad_request(error_message));
    }
    raw.parse::<u64>()
        .ok()
        .filter(|id| (1..=MAX_ID).contains(id))
        .ok_or_else(|| ApiError::bad_request(error_message))
}

/// 从查询串提取可选的 `post_id` 参数；若重复传参或非规范正整数则拒绝并返回 400。
fn parse_query_post_id(raw: &str) -> Result<Option<u64>, ApiError> {
    let url = reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
    let values: Vec<_> = url.query_pairs().filter(|(k, _)| k == "post_id").collect();
    if values.is_empty() {
        return Ok(None);
    }
    if values.len() > 1 {
        return Err(ApiError::bad_request("post_id 参数错误"));
    }
    Ok(Some(parse_canonical_id(
        values[0].1.as_ref(),
        "post_id 参数错误",
    )?))
}

/// 校验收藏夹名称：裁剪后长度 1..=40 字符且不含 ASCII 控制字符。
fn validate_name(value: &Value) -> Result<String, ApiError> {
    let raw = value
        .as_str()
        .ok_or_else(|| ApiError::bad_request("name 必须是字符串"))?;
    let trimmed = js_trim(raw);
    let len = trimmed.chars().count();
    if len == 0 || len > 40 || has_control(trimmed) {
        return Err(ApiError::bad_request(
            "name 长度需在 1 至 40 个字符之间且不能包含控制字符",
        ));
    }
    Ok(trimmed.to_owned())
}

/// 校验收藏夹描述：`null` 或裁剪后为空白均规范化为 `None`，非空时长度上限 160 字符。
fn validate_description(value: &Value) -> Result<Option<String>, ApiError> {
    if value.is_null() {
        return Ok(None);
    }
    let raw = value
        .as_str()
        .ok_or_else(|| ApiError::bad_request("description 必须是字符串"))?;
    let trimmed = js_trim(raw);
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > 160 {
        return Err(ApiError::bad_request("description 长度不能超过 160 个字符"));
    }
    Ok(Some(trimmed.to_owned()))
}

/// 校验图标键必须落在 `ICONS` 允许白名单内。
fn validate_icon(value: &Value) -> Result<String, ApiError> {
    let raw = value
        .as_str()
        .ok_or_else(|| ApiError::bad_request("icon_key 参数错误"))?;
    if !ICONS.contains(&raw) {
        return Err(ApiError::bad_request("icon_key 参数错误"));
    }
    Ok(raw.to_owned())
}

/// 校验排序权重为 `[MIN_SORT_ORDER, MAX_SORT_ORDER]` 内的整数（兼容无小数部分的 JSON 浮点数）。
fn validate_sort_order(value: &Value) -> Result<i64, ApiError> {
    if let Some(n) = value.as_i64() {
        if (MIN_SORT_ORDER..=MAX_SORT_ORDER).contains(&n) {
            return Ok(n);
        }
        return Err(ApiError::bad_request("sort_order 必须是有效整数"));
    }
    if let Some(f) = value.as_f64() {
        if f.is_finite()
            && f.fract() == 0.0
            && f >= MIN_SORT_ORDER as f64
            && f <= MAX_SORT_ORDER as f64
        {
            return Ok(f as i64);
        }
    }
    Err(ApiError::bad_request("sort_order 必须是有效整数"))
}

/// 解析并严格校验创建收藏夹 JSON 请求体，拒绝任何未声明字段并填充默认图标与排序值。
fn parse_create_body(raw: &[u8]) -> Result<CreateInput, ApiError> {
    let value: Value =
        serde_json::from_slice(raw).map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    if obj.keys().any(|key| {
        !matches!(
            key.as_str(),
            "name" | "description" | "icon_key" | "sort_order"
        )
    }) {
        return Err(ApiError::bad_request("收藏夹参数错误"));
    }
    let name = validate_name(
        obj.get("name")
            .ok_or_else(|| ApiError::bad_request("name 不能为空"))?,
    )?;
    let description = match obj.get("description") {
        None => None,
        Some(v) => validate_description(v)?,
    };
    let icon_key = match obj.get("icon_key") {
        None => "bookmark".to_owned(),
        Some(v) => validate_icon(v)?,
    };
    let sort_order = match obj.get("sort_order") {
        None => 0,
        Some(v) => validate_sort_order(v)?,
    };
    Ok(CreateInput {
        name,
        description,
        icon_key,
        sort_order,
    })
}

/// 解析并校验部分更新收藏夹 JSON 请求体：禁止空对象或未知字段。
fn parse_update_body(raw: &[u8]) -> Result<UpdateInput, ApiError> {
    let value: Value =
        serde_json::from_slice(raw).map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    if obj.is_empty() {
        return Err(ApiError::bad_request("至少需要提供一个更新字段"));
    }
    let mut input = UpdateInput::default();
    for (key, val) in obj {
        match key.as_str() {
            "name" => input.name = Some(validate_name(val)?),
            "description" => input.description = Some(validate_description(val)?),
            "icon_key" => input.icon_key = Some(validate_icon(val)?),
            "sort_order" => input.sort_order = Some(validate_sort_order(val)?),
            _ => return Err(ApiError::bad_request("收藏夹参数错误")),
        }
    }
    Ok(input)
}

fn row_i64(row: &DbRow, key: &str) -> Result<i64, DbError> {
    row.get(key)
        .and_then(DbValue::as_i64)
        .ok_or_else(|| DbError::ExpectedNumber(key.to_owned()))
}

fn row_text(row: &DbRow, key: &str) -> Option<String> {
    row.get(key)
        .and_then(DbValue::as_str)
        .map(ToOwned::to_owned)
}

/// 将数据库收藏夹查询行映射为接口 DTO，并按 `include_contains` 决定是否输出 `contains_post` 布尔字段。
fn map_collection(row: &DbRow, include_contains: bool) -> Result<Value, DbError> {
    let collection_id = row_i64(row, "COLLECTION_ID")?;
    if !(1..=MAX_ID as i64).contains(&collection_id) {
        return Err(DbError::SchemaNotReady);
    }
    let name = row_text(row, "NAME").ok_or(DbError::SchemaNotReady)?;
    let description = row_text(row, "DESCRIPTION").filter(|s| !s.is_empty());
    let icon_key = row_text(row, "ICON_KEY").unwrap_or_else(|| "bookmark".to_owned());
    let sort_order = row.get("SORT_ORDER").and_then(DbValue::as_i64).unwrap_or(0);
    let item_count = row.get("ITEM_COUNT").and_then(DbValue::as_i64).unwrap_or(0);
    let created_at = row_text(row, "CREATED_AT")
        .map(|s| crate::auth::session_repository::profile_date(&s))
        .unwrap_or_default();
    let updated_at = row_text(row, "UPDATED_AT")
        .map(|s| crate::auth::session_repository::profile_date(&s))
        .unwrap_or_else(|| created_at.clone());
    let mut dto = json!({
        "collection_id": collection_id,
        "name": name,
        "description": description,
        "icon_key": icon_key,
        "sort_order": sort_order,
        "item_count": item_count,
        "created_at": created_at,
        "updated_at": updated_at,
    });
    if include_contains {
        let contains = row
            .get("CONTAINS_POST")
            .and_then(DbValue::as_i64)
            .unwrap_or(0)
            != 0;
        dto.as_object_mut()
            .unwrap()
            .insert("contains_post".into(), Value::Bool(contains));
    }
    Ok(dto)
}

/// 所有者账号行锁 SQL：所有收藏夹与成员写事务先锁 `n_users` 行，串行化同一用户的并发变更。
pub(super) const OWNER: &str =
    "SELECT user_id FROM n_users WHERE user_id=:user_id AND is_active=1 FOR UPDATE";
/// 收藏夹行锁 SQL：在修改收藏夹或增删成员前锁定目标收藏夹并确认归属。
pub(super) const LOCK_COLLECTION: &str =
    "SELECT collection_id,name,description,icon_key,sort_order FROM n_bookmark_collections
     WHERE owner_id=:user_id AND collection_id=:collection_id FOR UPDATE";

// 收藏夹基础投影：`item_count` 仅统计仍存在于主收藏表、帖子未删且当前所有者仍可见的条目数。
const PROJECTION: &str = r#"SELECT c.collection_id,c.name,c.description,c.icon_key,c.sort_order,
    (SELECT COUNT(*) FROM n_bookmark_collection_items i
      JOIN n_post_bookmarks b ON b.post_id=i.post_id AND b.user_id=i.owner_id
      JOIN n_posts p ON p.post_id=i.post_id AND p.is_deleted=0
      WHERE i.collection_id=c.collection_id AND i.owner_id=c.owner_id
        AND fn_can_view_post(c.owner_id,p.post_id)=1) AS item_count,
    TO_CHAR(c.created_at,'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS created_at,
    TO_CHAR(c.updated_at,'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS updated_at"#;
// 按需附加的子查询列：判断指定 `post_id` 是否已在该收藏夹内且帖子仍对所有者可见。
const CONTAINS: &str = ", CASE WHEN EXISTS (
    SELECT 1 FROM n_bookmark_collection_items i
      JOIN n_post_bookmarks b ON b.post_id=i.post_id AND b.user_id=i.owner_id
      JOIN n_posts p ON p.post_id=i.post_id AND p.is_deleted=0
      WHERE i.collection_id=c.collection_id AND i.owner_id=c.owner_id AND p.post_id=:post_id
        AND fn_can_view_post(c.owner_id,p.post_id)=1) THEN 1 ELSE 0 END AS contains_post";

pub(super) fn keys(actor: u64, collection: u64) -> BindMap {
    BindMap::from([num("user_id", actor), num("collection_id", collection)])
}

/// 查询当前用户的单个收藏夹（`collection.is_some()`）或按 `sort_order, collection_id` 排序的完整收藏夹列表。
fn find(
    tx: &impl Transaction,
    actor: u64,
    collection: Option<u64>,
    post: Option<u64>,
) -> StoreResult<Value> {
    let mut binds = BindMap::from([num("user_id", actor)]);
    let mut sql = String::from(PROJECTION);
    if let Some(post) = post {
        sql.push_str(CONTAINS);
        binds.extend([num("post_id", post)]);
    }
    sql.push_str(" FROM n_bookmark_collections c WHERE c.owner_id=:user_id");
    if let Some(collection) = collection {
        sql.push_str(" AND c.collection_id=:collection_id");
        binds.extend([num("collection_id", collection)]);
    } else {
        sql.push_str(" ORDER BY c.sort_order,c.collection_id");
    }
    let rows = tx.query(&sql, binds)?;
    if collection.is_some() {
        return Ok(map_collection(
            rows.first().ok_or(DbError::SchemaNotReady)?,
            false,
        )?);
    }
    Ok(Value::Array(
        rows.iter()
            .map(|row| map_collection(row, post.is_some()))
            .collect::<Result<Vec<_>, _>>()?,
    ))
}

/// 收藏夹存储层统一错误：区分底层 Oracle 错误与可直接返回给客户端的业务 `ApiError`。
pub(super) enum StoreError {
    Oracle(DbError),
    Http(ApiError),
}
pub(super) type StoreResult<T> = Result<T, StoreError>;
impl From<DbError> for StoreError {
    fn from(error: DbError) -> Self {
        Self::Oracle(error)
    }
}
impl From<ApiError> for StoreError {
    fn from(error: ApiError) -> Self {
        Self::Http(error)
    }
}

pub(super) fn missing_collection() -> ApiError {
    ApiError::not_found("收藏夹不存在")
}
pub(super) fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "收藏夹服务暂不可用")
}

/// 锁定当前操作者账号行，若用户不存在或已被停用则返回 404。
pub(super) fn lock_owner(tx: &impl Transaction, actor: u64) -> StoreResult<()> {
    if tx
        .query(OWNER, BindMap::from([num("user_id", actor)]))?
        .is_empty()
    {
        return Err(ApiError::not_found("账号不存在").into());
    }
    Ok(())
}

/// 原子写事务包装器：闭包成功时执行 `commit`，业务逻辑错误或提交失败时统一尝试 `rollback`。
pub(super) fn write_atomic<T>(
    tx: &impl Transaction,
    work: impl FnOnce() -> StoreResult<T>,
) -> StoreResult<T> {
    let result = work().and_then(|value| {
        tx.commit()?;
        Ok(value)
    });
    if result.is_err() {
        let _ = tx.rollback();
    }
    result
}

/// 在 Oracle 阻塞线程池中执行闭包，并将 `DbError::SchemaNotReady` 统一映射为 50301 服务暂不可用。
pub(super) async fn use_pool<T: Send + 'static>(
    pool: OraclePool,
    work: impl FnOnce(&::oracle::Connection) -> StoreResult<T> + Send + 'static,
) -> Result<T, ApiError> {
    let result = pool.run_blocking(move |db| Ok(work(db))).await;
    match result {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(StoreError::Http(error))) => Err(error),
        Ok(Err(StoreError::Oracle(DbError::SchemaNotReady))) => Err(unavailable()),
        _ => Err(ApiError::server_error("服务器内部错误")),
    }
}

fn write_binds(actor: u64, id: u64, input: &CreateInput) -> BindMap {
    let mut binds = keys(actor, id);
    binds.extend([
        text_bind("name", &input.name),
        nullable_text_bind("description", input.description.as_deref()),
        text_bind("icon_key", &input.icon_key),
        signed("sort_order", input.sort_order),
    ]);
    binds
}
/// 校验收藏夹名称在当前所有者名下未重复，冲突时返回 409。
fn unique_name(tx: &impl Transaction, actor: u64, name: &str) -> StoreResult<()> {
    let rows = tx.query(
        "SELECT collection_id FROM n_bookmark_collections WHERE owner_id=:user_id AND name=:name",
        BindMap::from([num("user_id", actor), text_bind("name", name)]),
    )?;
    if !rows.is_empty() {
        return Err(ApiError::conflict("收藏夹名称已存在").into());
    }
    Ok(())
}
/// 在持有所有者锁的事务内创建收藏夹：校验 50 个数量上限与名称唯一性，取序列生成 ID 落库并回读完整 DTO。
fn insert(tx: &impl Transaction, actor: u64, item: CreateInput) -> StoreResult<Value> {
    let counts = tx.query(
        "SELECT COUNT(*) AS total FROM n_bookmark_collections WHERE owner_id=:user_id",
        BindMap::from([num("user_id", actor)]),
    )?;
    if row_i64(counts.first().ok_or(DbError::SchemaNotReady)?, "TOTAL")? >= MAX_COLLECTIONS {
        return Err(ApiError::conflict("收藏夹数量已达上限").into());
    }
    unique_name(tx, actor, &item.name)?;
    let rows = tx.query(
        "SELECT seq_bookmark_collection_id.NEXTVAL AS id FROM dual",
        BindMap::new(),
    )?;
    let id = row_i64(rows.first().ok_or(DbError::SchemaNotReady)?, "ID")?;
    if !(1..=MAX_ID as i64).contains(&id) {
        return Err(DbError::SchemaNotReady.into());
    }
    let id = id as u64;
    let sql = "INSERT INTO n_bookmark_collections
        (collection_id,owner_id,name,description,icon_key,sort_order,created_at,updated_at)
        VALUES (:collection_id,:user_id,:name,:description,:icon_key,:sort_order,
                SYS_EXTRACT_UTC(SYSTIMESTAMP),SYS_EXTRACT_UTC(SYSTIMESTAMP))";
    tx.execute(sql, write_binds(actor, id, &item))?;
    find(tx, actor, Some(id), None)
}

/// 在持有所有者锁的事务内更新收藏夹：锁定目标行、改名时复核唯一性、合并未传字段后更新并回读 DTO。
fn modify(tx: &impl Transaction, actor: u64, id: u64, patch: UpdateInput) -> StoreResult<Value> {
    let rows = tx.query(LOCK_COLLECTION, keys(actor, id))?;
    let current = rows.first().ok_or_else(missing_collection)?;
    let name = row_text(current, "NAME").ok_or(DbError::SchemaNotReady)?;
    if let Some(proposed) = patch.name.as_deref().filter(|n| *n != name) {
        unique_name(tx, actor, proposed)?;
    }
    let item = CreateInput {
        name: patch.name.unwrap_or(name),
        description: patch
            .description
            .unwrap_or_else(|| row_text(current, "DESCRIPTION")),
        icon_key: patch
            .icon_key
            .or_else(|| row_text(current, "ICON_KEY"))
            .ok_or(DbError::SchemaNotReady)?,
        sort_order: patch.sort_order.unwrap_or(row_i64(current, "SORT_ORDER")?),
    };
    let sql =
        "UPDATE n_bookmark_collections SET name=:name,description=:description,icon_key=:icon_key,
        sort_order=:sort_order,updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)
        WHERE owner_id=:user_id AND collection_id=:collection_id";
    tx.execute(sql, write_binds(actor, id, &item))?;
    find(tx, actor, Some(id), None)
}

async fn body_bytes(body: Body) -> Result<axum::body::Bytes, ApiError> {
    to_bytes(body, 16_384)
        .await
        .map_err(|_| ApiError::bad_request("收藏夹参数错误"))
}

/// 将处理结果封装为 JSON 响应（错误按 Nuxt/V2 兼容错误结构包装），并统一设置 `Cache-Control: private, no-store`。
pub(super) fn respond<T: serde::Serialize>(
    uri: &axum::http::Uri,
    result: Result<T, ApiError>,
) -> Response {
    let mut response = match result {
        Ok(body) => Json(body).into_response(),
        Err(error) => {
            let status = error.status();
            let business = error.body();
            (
                status,
                Json(json!({
                    "error": true, "url": uri.path(), "statusCode": status.as_u16(),
                    "statusMessage": status.canonical_reason().unwrap_or("Error"),
                    "message": &business.message, "data": business,
                })),
            )
                .into_response()
        }
    };
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// 装配 B2.1 收藏夹 CRUD 路由；特性开关关闭时返回空路由不暴露接口。
pub(crate) fn router() -> Router<NativeState> {
    if !enabled() {
        return Router::new();
    }
    Router::new()
        .route(
            "/api/v2/users/me/bookmark-collections",
            get(list).post(create),
        )
        .route(
            "/api/v2/users/me/bookmark-collections/{id}",
            patch(update).delete(remove),
        )
}

/// HTTP 处理器：`GET /api/v2/users/me/bookmark-collections`，支持可选 `?post_id=` 查询各收藏夹是否已收录该帖。
async fn list(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let actor = interaction_actor(&state, &headers).await?;
        let post = parse_query_post_id(uri.query().unwrap_or_default())?;
        let items = use_pool(pool, move |db| {
            readiness::check_bookmark_collections(db)?;
            find(&OracleTx::new(db), actor, None, post)
        })
        .await?;
        Ok(V2Response::ok(items))
    }
    .await;
    respond(&uri, result)
}

/// HTTP 处理器：`POST /api/v2/users/me/bookmark-collections`，创建新收藏夹。
async fn create(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        let actor = interaction_actor(&state, &headers).await?;
        let input = parse_create_body(&body_bytes(body).await?)?;
        let item = edit_collection(pool, actor, move |tx| insert(tx, actor, input)).await?;
        Ok(V2Response::ok_with_message(
            item,
            "bookmark collection created",
        ))
    }
    .await;
    respond(&uri, result)
}

/// HTTP 处理器：`PATCH /api/v2/users/me/bookmark-collections/{id}`，部分更新收藏夹属性。
async fn update(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    OriginalUri(uri): OriginalUri,
    Path(raw): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let result = async {
        let (actor, id) = interaction_identity(&state, &raw, &headers).await?;
        let input = parse_update_body(&body_bytes(body).await?)?;
        let item = edit_collection(pool, actor, move |tx| modify(tx, actor, id, input)).await?;
        Ok(V2Response::ok_with_message(
            item,
            "bookmark collection updated",
        ))
    }
    .await;
    respond(&uri, result)
}

/// HTTP 处理器：`DELETE /api/v2/users/me/bookmark-collections/{id}`，删除收藏夹（外键/级联关系随表约束清理）。
async fn remove(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    OriginalUri(uri): OriginalUri,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let (actor, id) = interaction_identity(&state, &raw, &headers).await?;
        edit_collection(pool, actor, move |tx| {
            let count = tx.execute(
                "DELETE FROM n_bookmark_collections WHERE owner_id=:user_id AND collection_id=:collection_id",
                keys(actor, id),
            )?.rows_affected;
            if count != 1 { return Err(missing_collection().into()); }
            Ok(Value::Null)
        }).await?;
        Ok(V2Response::ok_with_message(Value::Null, "bookmark collection deleted"))
    }.await;
    respond(&uri, result)
}

/// 收藏夹写操作公共执行器：校验 B2.1 表就绪度、开启原子事务并先锁定所有者行，再执行具体写入闭包。
pub(super) async fn edit_collection(
    pool: OraclePool,
    actor: u64,
    work: impl FnOnce(&OracleTx<'_>) -> StoreResult<Value> + Send + 'static,
) -> Result<Value, ApiError> {
    use_pool(pool, move |db| {
        readiness::check_bookmark_collections(db)?;
        let tx = OracleTx::new(db);
        write_atomic(&tx, || {
            lock_owner(&tx, actor)?;
            work(&tx)
        })
    })
    .await
}
