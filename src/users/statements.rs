// 账号处置陈述与用户申诉（Account Statements）模块。
// 提供当前用户分页查询自身违规处置陈述、确认/更新陈述状态（`PATCH`）及提交申诉（`POST`）的接口与 Oracle 事务实现；
// 动作-状态映射、申诉正文长度上限与命名 SQL 均由 `contracts/requirements/account-statements.json` 契约驱动。

use crate::{
    auth::{
        login::{js_trim, request_body},
        session_list::{session_pagination, SessionPage},
        session_repository::{row_number, row_text},
        sessions::NativeState,
    },
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::OracleTx,
        value::DbValue,
    },
    httpx::errors::ApiError,
    posts::bookmark::interaction_actor,
};
use axum::{
    body::{to_bytes, Body},
    extract::{OriginalUri, Path, State},
    http::{header, HeaderMap, HeaderValue, Method, Request},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::OnceLock};

/// 账号陈述模块契约配置：申诉文本字节上限、允许动作到目标状态的映射及命名 SQL 模板。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    max_appeal_bytes: usize,
    actions: HashMap<String, String>,
    sql: HashMap<String, String>,
}

/// 懒加载并缓存 `account-statements.json` 契约定义。
fn contract() -> &'static Contract {
    static VALUE: OnceLock<Contract> = OnceLock::new();
    VALUE.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/account-statements.json"
        ))
        .expect("valid account statements contract")
    })
}

/// 账号陈述分页查询条件。
pub struct StatementQuery {
    pub page: SessionPage,
    pub status: Option<String>,
    pub kind: Option<String>,
}

impl StatementQuery {
    /// 解析查询串中的分页与可选单值筛选条件（`status` / `type`），重复键名或 `all` 视作不筛选。
    fn from_query(raw: &str) -> Self {
        let url = reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
        let filter = |name: &str| {
            let mut pairs = url.query_pairs().filter(|(key, _)| key == name);
            let first = pairs.next()?.1;
            (pairs.next().is_none() && !first.is_empty() && first != "all")
                .then(|| first.into_owned())
        };
        Self {
            page: session_pagination(raw),
            status: filter("status"),
            kind: filter("type"),
        }
    }

    /// 构造列表查询 SQL 及对应绑定参数（始终限定 `user_id` 为当前登录用户）。
    pub(crate) fn bind(self, actor: u64) -> (&'static str, BindMap) {
        (
            &contract().sql["list"],
            BindMap::from([
                ("user_id".into(), DbValue::I64(actor as i64)),
                ("status".into(), DbValue::from_option_string(self.status)),
                (
                    "statement_type".into(),
                    DbValue::from_option_string(self.kind),
                ),
                ("start_row".into(), DbValue::F64(self.page.start)),
                ("end_row".into(), DbValue::F64(self.page.end)),
            ]),
        )
    }
}

/// 将账号陈述查询行批量映射为对外 JSON 列表，并从首行提取分页总数 `TOTAL`。
pub(crate) fn map_rows(rows: &[DbRow]) -> (Vec<Value>, i64) {
    let total = rows.first().map_or(0, |row| row_number(row, "TOTAL"));
    let items =
        rows.iter()
            .filter_map(|row| {
                let id = row_number(row, "STATEMENT_ID");
                (id > 0).then(|| json!({
            "statement_id":id,"type":row_text(row,"STATEMENT_TYPE"),
            "title":row_text(row,"TITLE"),"message":row_text(row,"MESSAGE"),
            "policy_code":row_text(row,"POLICY_CODE"),"status":row_text(row,"STATUS"),
            "created_at":row_text(row,"CREATED_AT"),"updated_at":row_text(row,"UPDATED_AT")
        }))
            })
            .collect();
    (items, total)
}

/// 陈述写操作命令枚举：区分状态变更与提交申诉两条路径。
pub enum StatementWrite {
    /// 按契约动作映射将陈述更新为指定目标状态。
    Status(String),
    /// 针对该陈述发起一条用户申诉。
    Appeal(String),
}

/// 陈述写事务结果枚举。
pub enum WriteOutcome {
    /// 目标处置陈述不存在或不属于当前用户。
    Missing,
    /// 该陈述已存在内容不同的待审核申诉，拒绝重复提交。
    Pending,
    /// 状态更新或申诉提交（含同文幂等重放）已完成。
    Applied(Value),
}

/// 在单一 Oracle 事务内执行陈述状态更新或申诉提交：
/// - `Status`：按 `(user_id, statement_id)` 更新并回读核验 ID 一致性；
/// - `Appeal`：行锁陈述记录后检查是否存在 `pending` 申诉（同正文幂等返回，异正文返回 `Pending` 冲突），
///   新建时预取序列号落库申诉并联动将陈述状态置为 `appealed`；仅 `Applied` 提交事务。
pub(crate) fn execute(
    connection: &oracle::Connection,
    actor: u64,
    target: u64,
    write: StatementWrite,
) -> Result<WriteOutcome, DbError> {
    let sql = &contract().sql;
    let (actor, target) = (actor as i64, target as i64);
    let tx = OracleTx::new(connection);
    let names: [(&str, &dyn oracle::sql_type::ToSql); 2] =
        [("user_id", &actor), ("statement_id", &target)];
    let scope = BindMap::from([
        ("user_id".into(), DbValue::I64(actor)),
        ("statement_id".into(), DbValue::I64(target)),
    ]);
    // 复用按 `(user_id, statement_id)` 更新陈述状态的辅助闭包，确保不会越权修改他人陈述
    let update = |status: String| {
        let mut binds = scope.clone();
        binds.insert("status".into(), DbValue::String(status));
        match tx.execute(&sql["update"], binds)?.rows_affected {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(DbError::SchemaNotReady),
        }
    };
    let result = (|| match write {
        StatementWrite::Status(status) => {
            if !update(status)? {
                return Ok(WriteOutcome::Missing);
            }
            let mut rows = connection.query_named(&sql["readStatus"], &names)?;
            let row = rows.next().transpose()?.ok_or(DbError::SchemaNotReady)?;
            let id: i64 = row.get(0)?;
            let status: String = row.get(1)?;
            let updated: String = row.get(2)?;
            if id != target {
                return Err(DbError::SchemaNotReady);
            }
            Ok(WriteOutcome::Applied(
                json!({"statement_id":id, "status":status, "updated_at":updated}),
            ))
        }
        StatementWrite::Appeal(message) => {
            // 先行锁当前用户归属的处置记录，防止并发提交产生多条待审核申诉
            let mut rows = connection.query_named(&sql["lock"], &names)?;
            let Some(row) = rows.next().transpose()? else {
                return Ok(WriteOutcome::Missing);
            };
            let status: String = row.get(0)?;
            drop(rows);
            // 查已有待审申诉：内容完全一致走幂等返回，内容不同返回 409 冲突
            let mut rows = connection.query_named(&sql["pending"], &names)?;
            if let Some(row) = rows.next().transpose()? {
                let id: i64 = row.get(0)?;
                if !(1..=9_007_199_254_740_991).contains(&id) {
                    return Err(DbError::SchemaNotReady);
                }
                let existing: String = row.get(1)?;
                return Ok(if existing == message {
                    WriteOutcome::Applied(appeal_json(target, id, &status))
                } else {
                    WriteOutcome::Pending
                });
            }
            drop(rows);
            // 预取申诉主键写入申诉表，并同步将对应处置陈述流转为 `appealed`
            let id = connection.query_row_as::<i64>(&sql["next"], &[])?;
            if !(1..=9_007_199_254_740_991).contains(&id) {
                return Err(DbError::SchemaNotReady);
            }
            let mut binds = scope.clone();
            binds.insert("appeal_id".into(), DbValue::I64(id));
            binds.insert("appeal_message".into(), DbValue::String(message));
            if tx.execute(&sql["insert"], binds)?.rows_affected != 1 || !update("appealed".into())?
            {
                return Err(DbError::SchemaNotReady);
            }
            Ok(WriteOutcome::Applied(appeal_json(target, id, "appealed")))
        }
    })();
    if matches!(result, Ok(WriteOutcome::Applied(_))) {
        tx.commit()?;
    } else {
        tx.rollback()?;
    }
    result
}

/// 组装申诉提交成功响应的数据体。
fn appeal_json(target: i64, id: i64, status: &str) -> Value {
    json!({"statement_id":target, "status":status, "appeal_id":id, "appeal_status":"pending"})
}

/// 为陈述接口响应统一附加 `Cache-Control: private, no-store`。
fn private(result: Result<Json<Value>, ApiError>) -> Response {
    let mut response = result.into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

/// 当前用户处置陈述分页列表处理器（`GET /api/v2/users/me/statements`）。
pub(crate) async fn list(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let owner = interaction_actor(&state, &headers).await?;
        let query = StatementQuery::from_query(uri.query().unwrap_or_default());
        let page = query.page;
        let (items,total) = state.repository.account_statements(owner,query).await.map_err(|_| ApiError::server_error("服务器内部错误"))?;
        Ok(Json(json!({"code":200,"message":"success","data":items,"meta":{
            "page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64
        }})))
    }.await;
    private(result)
}

/// 处置陈述状态更新（`PATCH`）与提交申诉（`POST`）统一写处理器。
/// 校验安全正整数路径 ID 后按 HTTP 方法分流解析 `action` 或 `appeal_message`，再交由仓储事务执行。
pub(crate) async fn write(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    request: Request<Body>,
) -> Response {
    let result = async {
        let (parts, body) = request.into_parts();
        let actor = interaction_actor(&state, &parts.headers).await?;
        let target = raw
            .parse::<u64>()
            .ok()
            .filter(|id| {
                (1..=9_007_199_254_740_991).contains(id)
                    && !raw.starts_with('0')
                    && raw.bytes().all(|b| b.is_ascii_digit())
            })
            .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
        let data = to_bytes(body, 1 << 20)
            .await
            .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
        let payload = request_body(&parts.headers, &data)?;
        let command = if parts.method == Method::PATCH {
            let action = js_trim(payload["action"].as_str().unwrap_or_default());
            let status = contract()
                .actions
                .get(action)
                .ok_or_else(|| ApiError::bad_request("action 参数错误"))?;
            StatementWrite::Status(status.clone())
        } else {
            let message = js_trim(payload["appeal_message"].as_str().unwrap_or_default());
            if message.is_empty() {
                return Err(ApiError::bad_request("appeal_message 不能为空"));
            }
            if message.len() > contract().max_appeal_bytes || message.contains('\0') {
                return Err(ApiError::bad_request("appeal_message 参数错误"));
            }
            StatementWrite::Appeal(message.to_owned())
        };
        match state
            .repository
            .write_account_statement(actor, target, command)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            WriteOutcome::Missing => Err(ApiError::not_found("处置记录不存在")),
            WriteOutcome::Pending => Err(ApiError::conflict("已有待处理申诉")),
            WriteOutcome::Applied(data) => Ok(Json(
                json!({"code":200,"message":"success","data":data,"meta":null}),
            )),
        }
    }
    .await;
    private(result)
}
