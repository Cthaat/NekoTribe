// 审核申诉（Moderation Appeals）管理模块。
// 提供审核员权限校验、申诉列表分页检索与申诉裁决（批准/驳回）的 HTTP 处理器及 Oracle 事务执行逻辑；
// 校验规则与 SQL 模板均由 `contracts/requirements/moderation-appeals.json` 契约驱动，
// 同时导出 `authorized`、`private`、`server_error` 供其余 moderation 子模块复用。

use crate::{
    ai::{conversation_http::ModerationSettings, conversation_store::ModerationPolicy},
    auth::{
        login::{js_trim, request_body},
        session_list::{session_pagination, SessionPage},
        session_repository::{public_profile_json, row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{bind_refs, bind_values, BindMap, DbError},
        row::{oracle_row_to_db_row, DbRow},
        tx::OracleTx,
        value::DbValue,
    },
    httpx::errors::ApiError,
    posts::bookmark::interaction_actor,
};
use axum::{
    body::{to_bytes, Body},
    extract::{OriginalUri, Path, State},
    http::{header, HeaderMap, HeaderValue, Request},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::OnceLock};

/// 申诉模块契约配置：约束管理员回复最大字节数、合法查询/裁决状态集及命名 SQL 模板。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    max_response_bytes: usize,
    statuses: Vec<String>,
    decisions: Vec<String>,
    sql: HashMap<String, String>,
}

/// 懒加载并缓存编译期嵌入的申诉契约 JSON，确保所有校验与 SQL 与契约文档单一来源保持一致。
fn contract() -> &'static Contract {
    static VALUE: OnceLock<Contract> = OnceLock::new();
    VALUE.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/moderation-appeals.json"
        ))
        .expect("valid moderation appeals contract")
    })
}

/// 申诉仓储操作枚举，用于解耦 HTTP 异步层与 Oracle 同步连接执行层。
pub enum Operation {
    /// 校验操作者是否满足当前 `ModerationPolicy` 审核员资格。
    Authorize(ModerationPolicy),
    /// 按可选状态与分页参数查询申诉队列。
    List {
        status: Option<String>,
        page: SessionPage,
        storage: StorageUrlPolicy,
    },
    /// 对指定申诉执行审批裁决并记录审核审计日志。
    Decide {
        id: u64,
        status: String,
        reply: String,
        storage: StorageUrlPolicy,
    },
}

/// 申诉仓储操作结果枚举，供 HTTP 层映射为对应状态码与响应体。
pub enum Outcome {
    /// 审核权限判定结果。
    Access(bool),
    /// 分页申诉条目与总记录数。
    Listed(Vec<Value>, i64),
    /// 裁决完成（或同参幂等重放）后的最新申诉详情。
    Decided(Value),
    /// 目标申诉不存在。
    Missing,
    /// 目标申诉已终结且与当前提交的裁决结果或回复内容冲突。
    Conflict,
}

/// 将单条申诉查询行映射为对外 JSON 对象。
/// 要求关联用户 ID 与陈述 ID 均为正数，头像地址经 `StorageUrlPolicy` 规范化，
/// 未知状态统一归一化为 `pending`。
fn map(row: &DbRow, storage: &StorageUrlPolicy) -> Result<Value, DbError> {
    if row_number(row, "USER_ID") <= 0 || row_number(row, "STATEMENT_ID") <= 0 {
        return Err(DbError::SchemaNotReady);
    }
    let mut user = public_profile_json(row);
    user["avatar_url"] = json!(storage
        .normalize_avatar(&row_text(row, "AVATAR_URL"))
        .map_err(|_| DbError::SchemaNotReady)?);
    let status = row_text(row, "APPEAL_STATUS");
    Ok(json!({
        "appeal_id":row_number(row,"APPEAL_ID"),"statement_id":row_number(row,"STATEMENT_ID"),
        "user": user,"appeal_message":row_text(row,"APPEAL_MESSAGE"),
        "appeal_status": match status.as_str() { "approved" | "rejected" => status.as_str(), _ => "pending" },
        "admin_response":row_text(row,"ADMIN_RESPONSE"),
        "created_at":row_text(row,"CREATED_AT"),"updated_at":row_text(row,"UPDATED_AT")
    }))
}

/// 在 Oracle 连接上执行申诉权限检查、分页列表查询或带行锁事务的审批裁决。
pub(crate) fn execute(
    connection: &oracle::Connection,
    viewer: u64,
    operation: Operation,
) -> Result<Outcome, DbError> {
    let viewer = viewer as i64;
    let sql = &contract().sql;
    match operation {
        Operation::Authorize(policy) => Ok(Outcome::Access(policy.allows(connection, viewer)?)),
        Operation::List {
            status,
            page,
            storage,
        } => {
            let binds = bind_values(BindMap::from([
                ("viewer_id".into(), DbValue::I64(viewer)),
                ("status".into(), DbValue::from_option_string(status)),
                ("start_row".into(), DbValue::F64(page.start)),
                ("end_row".into(), DbValue::F64(page.end)),
            ]));
            let mut total = 0;
            let mut items = Vec::new();
            for row in connection.query_named(&sql["list"], &bind_refs(&binds))? {
                let row = oracle_row_to_db_row(&row?)?;
                total = row_number(&row, "TOTAL");
                // 过滤仅携带总数的空占位行，仅映射真实申诉记录
                if row_number(&row, "APPEAL_ID") > 0 {
                    items.push(map(&row, &storage)?);
                }
            }
            Ok(Outcome::Listed(items, total))
        }
        Operation::Decide {
            id,
            status,
            reply,
            storage,
        } => {
            let id = id as i64;
            let tx = OracleTx::new(connection);
            let write = (|| {
                // 锁定目标申诉行，避免多名审核员并发覆盖同一申诉的裁决状态
                let mut rows = connection.query_named(&sql["lock"], &[("appeal_id", &id)])?;
                let Some(row) = rows.next().transpose()? else {
                    return Ok(Outcome::Missing);
                };
                let target: i64 = row.get(0)?;
                let existing: String = row.get(1)?;
                let previous: Option<String> = row.get(2)?;
                drop(rows);
                if existing == "pending" {
                    // 空回复按 NULL 落库，保持与历史空值语义一致
                    let response =
                        DbValue::from_option_string((!reply.is_empty()).then_some(reply));
                    let update = tx.execute(
                        &sql["update"],
                        BindMap::from([
                            ("appeal_id".into(), DbValue::I64(id)),
                            ("status".into(), DbValue::String(status.clone())),
                            ("response".into(), response.clone()),
                        ]),
                    )?;
                    if update.rows_affected != 1 {
                        return Err(DbError::SchemaNotReady);
                    }
                    // 同步写入审核审计记录，将操作类型记为 `appeal_approved` / `appeal_rejected`
                    let audit = tx.execute(
                        &sql["audit"],
                        BindMap::from([
                            ("target_id".into(), DbValue::I64(target)),
                            ("viewer_id".into(), DbValue::I64(viewer)),
                            ("action".into(), DbValue::String(format!("appeal_{status}"))),
                            ("reason".into(), DbValue::String(format!("appeal:{id}"))),
                            ("response".into(), response),
                        ]),
                    )?;
                    if audit.rows_affected != 1 {
                        return Err(DbError::SchemaNotReady);
                    }
                } else if existing != status || previous.as_deref().unwrap_or_default() != reply {
                    // 非 pending 且状态或管理员回复与已存记录不一致视为并发冲突；完全一致则走幂等回读
                    return Ok(Outcome::Conflict);
                }
                // 回读最新联表视图（含更新后的时间戳与规范化用户信息）作为接口响应数据
                let mut rows = connection
                    .query_named(&sql["read"], &[("viewer_id", &viewer), ("appeal_id", &id)])?;
                let row = rows.next().transpose()?.ok_or(DbError::SchemaNotReady)?;
                let row = oracle_row_to_db_row(&row)?;
                if row_number(&row, "APPEAL_ID") != id {
                    return Err(DbError::SchemaNotReady);
                }
                Ok(Outcome::Decided(map(&row, &storage)?))
            })();
            // 仅在裁决成功或幂等命中时提交事务，其余缺失/冲突/错误分支显式回滚释放行锁
            if matches!(write, Ok(Outcome::Decided(_))) {
                tx.commit()?;
            } else {
                tx.rollback()?;
            }
            write
        }
    }
}

/// 构造统一的 500 内部服务错误，供 moderation 子模块复用。
pub(crate) fn server_error() -> ApiError {
    ApiError::server_error("服务器内部错误")
}

/// 审核接口统一鉴权辅助函数：先校验登录态并提取用户 ID，再按 `ModerationSettings` 核验其审核权限。
/// 无审核权限时返回 403，仓储不可用时返回 500。
pub(crate) async fn authorized(
    state: &NativeState,
    headers: &HeaderMap,
    settings: Option<Extension<ModerationSettings>>,
) -> Result<u64, ApiError> {
    let viewer = interaction_actor(state, headers).await?;
    let policy = settings
        .map(|Extension(settings)| settings)
        .unwrap_or_default()
        .policy();
    match state
        .repository
        .moderation_appeal(viewer, Operation::Authorize(policy))
        .await
        .map_err(|_| server_error())?
    {
        Outcome::Access(true) => Ok(viewer),
        Outcome::Access(false) => Err(ApiError::forbidden("需要审核权限")),
        _ => Err(server_error()),
    }
}

/// 将审核接口结果封装为 HTTP 响应，并强制附带 `Cache-Control: private, no-store` 防止敏感审核数据被缓存。
pub(crate) fn private(result: Result<Json<Value>, ApiError>) -> Response {
    let mut response = result.into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

/// 审核申诉分页列表处理器（`GET /api/v2/moderation/appeals`）。
/// 支持单值 `status` 筛选：`all`、重复传参或缺失时返回全量，未知状态值自动兜底回退为 `pending`。
pub(crate) async fn list(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    settings: Option<Extension<ModerationSettings>>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let viewer = authorized(&state,&headers,settings).await?;
        let raw = uri.query().unwrap_or_default();
        let url = reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
        // 仅接受单一 `status` 参数且排除 `all`，防止重复参数造成筛选歧义
        let mut filters = url.query_pairs().filter(|(key, _)| key == "status").map(|(_,v)| v.into_owned());
        let filter = filters.next().filter(|s| filters.next().is_none() && s != "all");
        let status = filter.map(|s| if contract().statuses.contains(&s) { s } else { "pending".to_owned() });
        let page = session_pagination(raw);
        let outcome = state.repository.moderation_appeal(viewer,Operation::List {
            page,status,storage:state.storage_urls.clone(),
        }).await.map_err(|_| server_error())?;
        let Outcome::Listed(items,total) = outcome else { return Err(server_error()); };
        Ok(Json(json!({"code":200,"message":"moderation appeals listed","data":items,"meta":{
            "page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64
        }})))
    }.await;
    private(result)
}

/// 审核申诉裁决处理器（`PATCH /api/v2/moderation/appeals/{appeal_id}`）。
/// 校验 `appeal_id` 为无前导零的 JS 安全正整数、`appeal_status` 属于合法裁决集合、
/// `admin_response` 不超过字节上限且不含空字节，随后执行事务性裁决并映射缺失/冲突错误码。
pub(crate) async fn decide(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    let result = async {
        let (parts, body) = request.into_parts();
        let viewer = authorized(&state, &parts.headers, settings).await?;
        // 严格限定路径 ID 为无前导零纯数字且处于 JS 安全整数范围（1..=2^53-1）
        let id = raw
            .parse::<u64>()
            .ok()
            .filter(|id| {
                (1..=9_007_199_254_740_991).contains(id)
                    && !raw.starts_with('0')
                    && raw.bytes().all(|b| b.is_ascii_digit())
            })
            .ok_or_else(|| ApiError::bad_request("appeal_id 参数错误"))?;
        let bytes = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
        let input = request_body(&parts.headers, &bytes)?;
        let status = js_trim(input["appeal_status"].as_str().unwrap_or_default()).to_owned();
        if !contract().decisions.contains(&status) {
            return Err(ApiError::bad_request("appeal_status 参数错误"));
        }
        // 可选管理员回复：省略视为空串，显式传入时必须为合法长度且不含 `\0` 的字符串
        let reply = match input.get("admin_response") {
            None => "",
            Some(value) => value
                .as_str()
                .map(js_trim)
                .filter(|s| s.len() <= contract().max_response_bytes && !s.contains('\0'))
                .ok_or_else(|| ApiError::bad_request("admin_response 参数错误"))?,
        };
        let outcome = state
            .repository
            .moderation_appeal(
                viewer,
                Operation::Decide {
                    id,
                    status,
                    reply: reply.to_owned(),
                    storage: state.storage_urls.clone(),
                },
            )
            .await
            .map_err(|_| server_error())?;
        match outcome {
            Outcome::Decided(data) => Ok(Json(
                json!({"code":200,"message":"appeal updated","data":data,"meta":null}),
            )),
            Outcome::Missing => Err(ApiError::not_found("申诉不存在")),
            Outcome::Conflict => Err(ApiError::conflict("申诉已处理")),
            _ => Err(server_error()),
        }
    }
    .await;
    private(result)
}
