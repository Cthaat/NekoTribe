// 负责审核后台仪表盘的核心指标统计查询，以及全局审核配置项（n_moderation_settings）的读取与批量更新。
// 配置白名单、类型约束、数值上限及 SQL 语句由 contracts/requirements/moderation-dashboard.json 驱动；
// 所有 HTTP 入口均受审核员权限保护并强制返回私有防缓存响应。
use crate::{
    ai::conversation_http::ModerationSettings,
    auth::{
        login::{js_trim, request_body},
        session_repository::{row_number, row_text},
        sessions::NativeState,
    },
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    httpx::errors::ApiError,
    moderation::appeals::{authorized, private, server_error},
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{HeaderMap, Request},
    response::Response,
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::OnceLock,
};

/// 审核仪表盘契约结构，映射 `contracts/requirements/moderation-dashboard.json`。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    /// 允许更新的配置键白名单及其值类型（`boolean` 或 `number`）。
    settings: HashMap<String, String>,
    /// 数值型配置项允许的最大整数值（对齐 JS 安全整数上限）。
    max_number: i64,
    /// 统计查询、配置列表与单项更新的命名 SQL。
    sql: HashMap<String, String>,
}

/// 懒加载并缓存编译期嵌入的审核仪表盘契约。
fn contract() -> &'static Contract {
    static VALUE: OnceLock<Contract> = OnceLock::new();
    VALUE.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/moderation-dashboard.json"
        ))
        .expect("valid moderation dashboard contract")
    })
}

/// 单条通过白名单与类型校验后的审核配置变更项。
pub struct SettingChange {
    /// 归一化为标准字符串表示的配置值（如 `"true"`、`"false"` 或十进制整数串）。
    pub value: String,
    /// 契约声明的值类型，写入时参与 `WHERE value_type = :value_type` 防御校验。
    pub kind: String,
}

/// 审核仪表盘仓储层可执行的操作类型。
pub enum Operation {
    /// 聚合案件状态计数、今日处理量、平均处理耗时、待处理举报与申诉通过率。
    Stats,
    /// 查询全部全局审核配置项。
    Settings,
    /// 按有序映射批量更新全局审核配置并返回更新后的完整列表。
    Update(BTreeMap<String, SettingChange>),
}

/// 按配置项声明的类型校验并规范化输入值，不合法时返回 `None`。
fn normalize(value: &Value, kind: &str) -> Option<String> {
    let text = value.as_str().map(js_trim);
    if kind == "boolean" {
        // 布尔配置兼容原生 JSON bool 及裁剪后的 "true"/"false"/"1"/"0"
        return match (value.as_bool(), text) {
            (Some(true), _) | (_, Some("true" | "1")) => Some("true".into()),
            (Some(false), _) | (_, Some("false" | "0")) => Some("false".into()),
            _ => None,
        };
    }
    // 数值配置仅接受纯非负十进制整数串（允许前导零并剥离）或无小数部分的 JSON 数值
    let number = match text {
        Some(text) if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) => {
            let digits = text.trim_start_matches('0');
            if digits.is_empty() {
                0
            } else {
                digits.parse().ok()?
            }
        }
        Some(_) => return None,
        None => {
            let numeric = value.as_f64()?;
            if numeric.fract() != 0.0 {
                return None;
            }
            numeric as i64
        }
    };
    (0..=contract().max_number)
        .contains(&number)
        .then(|| number.to_string())
}

/// 解析批量更新请求中的 `settings` 数组，校验白名单、值合法性与键唯一性。
/// 使用 `BTreeMap` 按 key 升序落盘，确保多行更新加锁顺序确定以规避死锁。
fn changes(body: &Value) -> Option<BTreeMap<String, SettingChange>> {
    let items = body["settings"].as_array()?;
    let registry = &contract().settings;
    // 数组长度超过已注册配置总数时必然存在非法键或重复键，直接快速拒绝
    if items.len() > registry.len() {
        return None;
    }
    let mut batch = BTreeMap::new();
    for item in items {
        let key = item["key"].as_str()?;
        let kind = registry.get(key)?;
        let value = normalize(&item["value"], kind)?;
        // 拒绝同一请求中对同一配置键重复赋值
        if batch
            .insert(
                key.to_owned(),
                SettingChange {
                    value,
                    kind: kind.clone(),
                },
            )
            .is_some()
        {
            return None;
        }
    }
    Some(batch)
}

/// 查询当前全部审核配置项，并将未知类型兜底映射为 `string`。
fn list(conn: &oracle::Connection) -> Result<Value, DbError> {
    let rows = query(conn, &contract().sql["list"], BindMap::new())?;
    Ok(Value::Array(rows.iter().map(|row| {
        let kind = row_text(row,"VALUE_TYPE");
        json!({
            "key":row_text(row,"SETTING_KEY"), "value":row_text(row,"SETTING_VALUE"),
            "value_type":match kind.as_str() { "number" | "boolean" => kind.as_str(), _ => "string" },
            "label":row_text(row,"LABEL"),"description":row_text(row,"DESCRIPTION"),"updated_at":row_text(row,"UPDATED_AT"),
        })
    }).collect()))
}

/// 在 Oracle 同步连接上执行仪表盘统计查询、配置读取或事务化配置批量更新。
pub(crate) fn execute(
    conn: &oracle::Connection,
    actor: u64,
    operation: Operation,
) -> Result<Value, DbError> {
    match operation {
        Operation::Stats => {
            // 响应字段名与 stats SQL 中各标量子查询的大写列别名一一对应
            let names = [
                "pending",
                "approved",
                "rejected",
                "flagged",
                "today_processed",
                "avg_process_minutes",
                "open_reports",
                "appeal_success_rate",
            ];
            let rows = query(conn, &contract().sql["stats"], BindMap::new())?;
            let row = rows.first().ok_or(DbError::SchemaNotReady)?;
            Ok(Value::Object(
                names
                    .into_iter()
                    .map(|name| {
                        (
                            name.into(),
                            json!(row_number(row, &name.to_ascii_uppercase())),
                        )
                    })
                    .collect(),
            ))
        }
        Operation::Settings => list(conn),
        Operation::Update(batch) => {
            // 空更新批次不开启写事务，直接回读当前配置保持幂等
            if batch.is_empty() {
                return list(conn);
            }
            let tx = OracleTx::new(conn);
            let write = (|| {
                for (key, entry) in batch {
                    // 同时按 setting_key 与 value_type 匹配，确保不会误改与契约类型不符的存量配置
                    let rows = tx.execute(
                        &contract().sql["update"],
                        BindMap::from([
                            ("setting_key".into(), DbValue::String(key)),
                            ("setting_value".into(), DbValue::String(entry.value)),
                            ("value_type".into(), DbValue::String(entry.kind)),
                            ("updated_by".into(), DbValue::I64(actor as i64)),
                        ]),
                    )?;
                    if rows.rows_affected != 1 {
                        return Err(DbError::SchemaNotReady);
                    }
                }
                list(conn)
            })();
            if write.is_ok() {
                tx.commit()?;
            } else {
                tx.rollback()?;
            }
            write
        }
    }
}

/// 统一调用仓储层执行仪表盘操作，并将结果包装为标准 API JSON 响应。
async fn response(
    state: &NativeState,
    actor: u64,
    operation: Operation,
) -> Result<Json<Value>, ApiError> {
    let data = state
        .repository
        .moderation_dashboard(actor, operation)
        .await
        .map_err(|_| server_error())?;
    Ok(Json(
        json!({"code":200,"message":"success","data":data,"meta":null}),
    ))
}

/// HTTP 接口处理函数：获取审核仪表盘统计概览数据。
pub(crate) async fn stats(
    State(state): State<NativeState>,
    settings: Option<Extension<ModerationSettings>>,
    headers: HeaderMap,
) -> Response {
    private(
        async {
            let actor = authorized(&state, &headers, settings).await?;
            response(&state, actor, Operation::Stats).await
        }
        .await,
    )
}

/// HTTP 接口处理函数：获取全部全局审核配置项。
pub(crate) async fn settings(
    State(state): State<NativeState>,
    policy: Option<Extension<ModerationSettings>>,
    headers: HeaderMap,
) -> Response {
    private(
        async {
            let actor = authorized(&state, &headers, policy).await?;
            response(&state, actor, Operation::Settings).await
        }
        .await,
    )
}

/// HTTP 接口处理函数：批量更新全局审核配置项并返回更新后的完整列表。
pub(crate) async fn update(
    State(state): State<NativeState>,
    policy: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    private(
        async {
            let (parts, body) = request.into_parts();
            let actor = authorized(&state, &parts.headers, policy).await?;
            // 限制请求体最大 1 MiB，解析 JSON 后校验所有配置项的键与值类型
            let bytes = to_bytes(body, 1 << 20)
                .await
                .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
            let input = request_body(&parts.headers, &bytes)?;
            let batch =
                changes(&input).ok_or_else(|| ApiError::bad_request("settings 参数错误"))?;
            response(&state, actor, Operation::Update(batch)).await
        }
        .await,
    )
}
