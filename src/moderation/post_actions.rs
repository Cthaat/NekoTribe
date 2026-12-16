// 帖子审核处置（Moderation Post Actions）模块。
// 统一承接单帖与批量帖子审核动作（如标记、通过、驳回、移除、认领、释放），
// 在单一 Oracle 事务内完成系统开关校验、帖子存在性全检、审核案件懒创建、认领归属校验、
// 帖子软删标志与关联举报联动更新及审计记录写入，并在成功后触发审核员未读事件广播。

use crate::{
    ai::conversation_http::ModerationSettings,
    auth::{
        login::{js_trim, request_body},
        session_list::SessionPage,
        session_repository::{row_number, row_text},
        sessions::NativeState,
        storage_urls::StorageUrlPolicy,
    },
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
    httpx::errors::ApiError,
    moderation::{
        appeals::{authorized, private, server_error},
        content_queue,
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::Request,
    response::Response,
    Extension, Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap},
    sync::OnceLock,
};

/// 单类帖子审核动作的契约映射：目标案件状态、关联举报目标状态以及可选的帖子删除标记值。
#[derive(Deserialize)]
struct Action {
    status: String,
    report: String,
    deleted: Option<i64>,
}

/// 帖子审核动作契约配置：批量上限、备注/原因字节上限、动作状态映射表及命名 SQL 模板。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    max_posts: usize,
    max_note_bytes: usize,
    max_reason_bytes: usize,
    actions: HashMap<String, Action>,
    sql: HashMap<String, String>,
}

/// 懒加载并缓存帖子审核动作契约 JSON。
fn contract() -> &'static Contract {
    static SPEC: OnceLock<Contract> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/moderation-post-actions.json"
        ))
        .expect("valid moderation post actions contract")
    })
}

/// 已校验的帖子审核处置输入参数。
/// `posts` 使用 `BTreeSet` 自动去重并确保批处理按确定顺序执行，降低多行锁顺序死锁风险。
pub struct Input {
    pub posts: BTreeSet<i64>,
    pub bulk: bool,
    pub action: String,
    pub note: String,
    pub reason: String,
}

/// 帖子审核处置执行结果枚举。
pub enum Outcome {
    /// 处置已生效（单帖返回更新后的案件详情，批量返回 `processed_count`）。
    Applied(Value),
    /// 至少有一个目标帖子不存在。
    Missing,
    /// 系统开启“驳回/移除必填备注”策略但请求未提供备注。
    NoteRequired,
    /// 系统关闭了审核员案件认领/释放功能。
    ClaimDisabled,
    /// 目标案件已被其他审核员认领，当前操作者无权覆盖或释放。
    Claimed,
}

/// 校验并解析 JSON 中的正整数实体 ID（供帖子与用户审核处置模块共用）。
/// 兼容无前导零的纯数字字符串与无小数部分的数字，限定在 JS 安全整数范围 `1..=2^53-1`。
pub(super) fn id(value: &Value) -> Option<i64> {
    let id = match value {
        Value::String(raw) if raw.bytes().all(|b| b.is_ascii_digit()) && !raw.starts_with('0') => {
            raw.parse().ok()?
        }
        Value::Number(number) => {
            let n = number.as_f64()?;
            if n.fract() != 0.0 {
                return None;
            }
            n as i64
        }
        _ => return None,
    };
    (1..=9_007_199_254_740_991).contains(&id).then_some(id)
}

/// 解析单帖（`raw = Some(post_id)`）或批量（`raw = None`）审核请求体。
/// 未提供 `action` 时默认为 `flag`；批量模式明确禁止 `claim`/`release` 动作；
/// 校验 `note`、`reason` 字节上限与空字节，并对去重后的目标帖子 ID 集合做范围校验。
fn parse(body: &Value, raw: Option<String>) -> Result<Input, ApiError> {
    let spec = contract();
    let bulk = raw.is_none();
    let action = match body.get("action") {
        None => "flag",
        Some(value) => js_trim(value.as_str().unwrap_or_default()),
    };
    if !spec.actions.contains_key(action) || bulk && matches!(action, "claim" | "release") {
        return Err(ApiError::bad_request("action 参数错误"));
    }
    let text = |key: &str, max| {
        let value = &body[key];
        if value.is_null() {
            return Ok(String::new());
        }
        value
            .as_str()
            .map(js_trim)
            .filter(|v| v.len() <= max && !v.contains('\0'))
            .map(str::to_owned)
            .ok_or_else(|| ApiError::bad_request(format!("{key} 参数错误")))
    };
    let note = text("note", spec.max_note_bytes)?;
    let reason = text("reason", spec.max_reason_bytes)?;
    let values = match raw {
        Some(raw) => vec![Value::String(raw)],
        None => body["post_ids"]
            .as_array()
            .filter(|ids| !ids.is_empty() && ids.len() <= spec.max_posts)
            .cloned()
            .ok_or_else(|| ApiError::bad_request("post_ids 参数错误"))?,
    };
    let posts = values
        .iter()
        .map(|value| id(value).ok_or_else(|| ApiError::bad_request("post_id 参数错误")))
        .collect::<Result<_, _>>()?;
    Ok(Input {
        posts,
        bulk,
        action: action.to_owned(),
        note,
        reason,
    })
}

/// 在单一 Oracle 事务中执行帖子审核处置。
/// 流程：读取系统配置开关 -> 校验认领开关与必填备注 -> 全量检查目标帖子存在性 ->
/// 逐帖懒创建案件并校验认领归属 -> 联动更新帖子删除态、案件、关联举报及审计日志 ->
/// 单帖复用 `content_queue::read` 回读完整案件视图，批量返回处理数量；仅 `Applied` 提交事务。
pub(crate) fn execute(
    conn: &oracle::Connection,
    viewer: u64,
    input: Input,
    storage: StorageUrlPolicy,
) -> Result<Outcome, DbError> {
    let spec = contract();
    let tx = OracleTx::new(conn);
    let apply = (|| {
        // 读取动态审核配置表（未配置某开关时默认开启 `true`）
        let settings = query(conn, &spec.sql["settings"], BindMap::new())?;
        let enabled = |key| {
            settings
                .iter()
                .find(|r| row_text(r, "SETTING_KEY") == key)
                .map(|row| {
                    let val = row_text(row, "SETTING_VALUE");
                    !matches!(js_trim(&val).to_lowercase().as_str(), "0" | "false")
                })
                .unwrap_or(true)
        };
        let claiming = matches!(input.action.as_str(), "claim" | "release");
        if claiming && !enabled("allow_moderator_claim") {
            return Ok(Outcome::ClaimDisabled);
        }
        if matches!(input.action.as_str(), "reject" | "remove")
            && input.note.is_empty()
            && enabled("require_note_on_reject")
        {
            return Ok(Outcome::NoteRequired);
        }
        // 批量处置采用全有或全无语义：先校验全部目标帖子存在，避免写到一半再回滚
        let post = |post_id| BindMap::from([("post_id".into(), DbValue::I64(post_id))]);
        for post_id in &input.posts {
            if query(conn, &spec.sql["post"], post(*post_id))?.is_empty() {
                return Ok(Outcome::Missing);
            }
        }
        let actor = DbValue::I64(viewer as i64);
        let action = &spec.actions[&input.action];
        // 严格要求单条 DML 精准影响 1 行，防止表结构缺失或并发漂移导致静默丢写
        let execute_one = |name: &str, binds: BindMap| {
            if tx.execute(&spec.sql[name], binds)?.rows_affected != 1 {
                return Err(DbError::SchemaNotReady);
            }
            Ok(())
        };
        for post_id in &input.posts {
            // 若该帖尚未生成审核案件，先懒创建再回查案件主键与当前认领人
            let mut rows = query(conn, &spec.sql["case"], post(*post_id))?;
            if rows.is_empty() {
                execute_one("create", post(*post_id))?;
                rows = query(conn, &spec.sql["case"], post(*post_id))?;
            }
            let row = rows.first().ok_or(DbError::SchemaNotReady)?;
            let case_id = row_number(row, "CASE_ID");
            if case_id <= 0 {
                return Err(DbError::SchemaNotReady);
            }
            // 认领/释放仅允许操作无人认领或当前审核员本人已认领的案件
            let assigned = row_number(row, "ASSIGNED_TO");
            if claiming && assigned > 0 && assigned != viewer as i64 {
                return Ok(Outcome::Claimed);
            }
            // 仅当动作契约声明了帖子删除标记变更（如 remove/approve 恢复）时才更新帖子表
            if let Some(deleted) = action.deleted {
                let mut binds = post(*post_id);
                binds.insert("deleted".into(), DbValue::I64(deleted));
                execute_one("updatePost", binds)?;
            }
            let key = DbValue::I64(case_id);
            let verb = DbValue::String(input.action.clone());
            execute_one(
                "updateCase",
                BindMap::from([
                    ("case_id".into(), key.clone()),
                    ("action".into(), verb.clone()),
                    ("viewer_id".into(), actor.clone()),
                    ("status".into(), DbValue::String(action.status.clone())),
                ]),
            )?;
            // 联动更新指向该帖的关联举报状态（允许 0 行：帖子可能由主动巡查而非举报进入队列）
            tx.execute(
                &spec.sql["updateReports"],
                BindMap::from([
                    ("post_id".into(), DbValue::I64(*post_id)),
                    ("viewer_id".into(), actor.clone()),
                    ("status".into(), DbValue::String(action.report.clone())),
                ]),
            )?;
            execute_one(
                "audit",
                BindMap::from([
                    ("case_id".into(), key),
                    ("action".into(), verb),
                    ("viewer_id".into(), actor.clone()),
                    ("post_id".into(), DbValue::I64(*post_id)),
                    (
                        "reason".into(),
                        DbValue::from_option_string(
                            (!input.reason.is_empty()).then(|| input.reason.clone()),
                        ),
                    ),
                    (
                        "note".into(),
                        DbValue::from_option_string(
                            (!input.note.is_empty()).then(|| input.note.clone()),
                        ),
                    ),
                ]),
            )?;
        }
        if input.bulk {
            return Ok(Outcome::Applied(
                json!({"processed_count":input.posts.len()}),
            ));
        }
        // 单帖处置后在同事务内回读完整队列项视图，保证返回数据与队列列表结构一致
        let post_id = *input.posts.first().ok_or(DbError::SchemaNotReady)?;
        let (items, _) = content_queue::read(
            conn,
            viewer,
            Some(post_id),
            content_queue::Filters {
                status: None,
                priority: None,
                reason: None,
                search: None,
                date: "all".into(),
                sort: "newest".into(),
                page: SessionPage {
                    page: 1.,
                    page_size: 1.,
                    start: 1.,
                    end: 1.,
                },
                storage,
            },
        )?;
        Ok(Outcome::Applied(
            items.into_iter().next().ok_or(DbError::SchemaNotReady)?,
        ))
    })();
    if matches!(apply, Ok(Outcome::Applied(_))) {
        tx.commit()?;
    } else {
        tx.rollback()?;
    }
    apply
}

/// 单帖与批量审核处置的共享 HTTP 执行管线：鉴权、解析输入、执行事务并在成功后广播审核员未读变更事件。
async fn handle(
    state: NativeState,
    policy: Option<Extension<ModerationSettings>>,
    raw: Option<String>,
    request: Request<Body>,
) -> Response {
    private(
        async {
            let (parts, body) = request.into_parts();
            let viewer = authorized(&state, &parts.headers, policy.clone()).await?;
            let bytes = to_bytes(body, 1 << 20)
                .await
                .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
            let input = parse(&request_body(&parts.headers, &bytes)?, raw)?;
            let message = if input.bulk {
                "bulk moderation action applied"
            } else {
                "moderation action applied"
            };
            match state
                .repository
                .moderate_posts(viewer, input, state.storage_urls.clone())
                .await
                .map_err(|_| server_error())?
            {
                Outcome::Applied(data) => {
                    // 案件与举报待办计数可能发生变化，通知审核员刷新未读汇总
                    crate::unread_events::moderators_changed(policy.as_ref().map(|p| &p.0));
                    Ok(Json(
                        json!({"code":200,"message":message,"data":data,"meta":null}),
                    ))
                }
                Outcome::Missing => Err(ApiError::not_found("帖子不存在")),
                Outcome::NoteRequired => Err(ApiError::bad_request("请填写审核备注")),
                Outcome::ClaimDisabled => Err(ApiError::forbidden("审核领取已关闭")),
                Outcome::Claimed => Err(ApiError::conflict("案件由其他审核员领取")),
            }
        }
        .await,
    )
}

/// 单帖审核处置入口（`POST /api/v2/moderation/content/{post_id}/action`）。
pub(crate) async fn single(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    policy: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    handle(state, policy, Some(raw), request).await
}

/// 批量帖子审核处置入口（`POST /api/v2/moderation/content/bulk-action`）。
pub(crate) async fn bulk(
    State(state): State<NativeState>,
    policy: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    handle(state, policy, None, request).await
}
