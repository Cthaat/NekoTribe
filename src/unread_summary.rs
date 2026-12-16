// 未读摘要权威同步端点（GET /api/v2/sync/unread-summary）与单快照查询模块。
// 职责：控制 B12 未读摘要特性开关、实时读取外部原子替换的审核员名单文件，并通过单条 Oracle SQL
// （`unread_summary.sql`）在一致 SCN 下汇总通知、私信、群聊频道、提及、群邀请及审核待办六项计数。
// 关键不变量：无服务端结果缓存、不回退旧环境变量；任何审核员名单越出实例上限策略（ceiling）即拒绝服务（503）；
// 端点严格拒绝查询参数与非空请求体，并显式对 HEAD 返回 405。

use crate::{
    ai::{conversation_http::ModerationSettings, conversation_store::ModerationPolicy},
    auth::{
        session_repository::SessionExecutor,
        sessions::{access_token, NativeState, SessionStoreError},
        TokenKind,
    },
    db::{oracle::BindMap, value::DbValue},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use serde_json::{json, Value};

/// 未读摘要同步接口固定路径。
pub(crate) const PATH: &str = "/api/v2/sync/unread-summary";

/// 检查未读摘要特性是否启用；仅当环境变量 `NEKOTRIBE_B12_UNREAD_SUMMARY` 明确为 `"0"` 时关闭。
pub(crate) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B12_UNREAD_SUMMARY").as_deref() != Ok("0")
}

/// 按特性开关挂载未读摘要路由，显式拦截 `HEAD` 返回 405 Method Not Allowed。
pub(crate) fn router() -> Router<NativeState> {
    if enabled() {
        Router::new().route(
            PATH,
            get(read).head(|| async { StatusCode::METHOD_NOT_ALLOWED }),
        )
    } else {
        Router::new()
    }
}

// Each enabled instance opens the same atomically replaced platform policy file on every read.
// A successfully read empty list revokes all moderator counts. No stale environment fallback.
/// 实时读取平台审核员名单文件并受实例上限策略 `ceiling` 约束，返回可传入 Oracle `JSON_TABLE` 的 JSON 数组字符串。
/// 每次调用均重新打开常规文件（限 1 秒超时、最大 64 KiB、禁含 `\0`）；空文件合法并意味着撤销全部审核待办计数。
pub(crate) async fn current_admins(
    ceiling: &ModerationPolicy,
) -> Result<String, SessionStoreError> {
    let path =
        std::env::var_os("NEKOTRIBE_B12_MODERATION_ACCOUNTS_FILE").ok_or(SessionStoreError)?;
    let read = async {
        use tokio::io::AsyncReadExt;
        const MAX: u64 = 64 * 1024;
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|_| SessionStoreError)?;
        // 仅允许读取常规文件，防止误指目录、命名管道或设备节点阻塞读操作。
        if !file
            .metadata()
            .await
            .map_err(|_| SessionStoreError)?
            .is_file()
        {
            return Err(SessionStoreError);
        }
        let mut list = String::new();
        // 最多读取 MAX + 1 字节以检测超限文件，避免一次性将超大文件读入内存。
        file.take(MAX + 1)
            .read_to_string(&mut list)
            .await
            .map_err(|_| SessionStoreError)?;
        if list.len() > MAX as usize || list.contains('\0') {
            return Err(SessionStoreError);
        }
        admin_list(&list, ceiling)
    };
    tokio::time::timeout(std::time::Duration::from_secs(1), read)
        .await
        .map_err(|_| SessionStoreError)?
}

/// 规范化逗号分隔的审核员账号文本并校验每个账号均处于 `ceiling` 允许范围内，最终编码为 JSON 数组字符串。
fn admin_list(accounts: &str, ceiling: &ModerationPolicy) -> Result<String, SessionStoreError> {
    let names: Vec<_> = accounts
        .split(',')
        .map(crate::auth::login::js_trim)
        .filter(|name| !name.is_empty())
        .map(str::to_lowercase)
        .collect();
    // 防止策略文件越权提权：若出现任何不在实例策略上限内的账号，整份名单均视为不可信并报错。
    if names.iter().any(|name| !ceiling.explicitly_lists(name)) {
        return Err(SessionStoreError);
    }
    Ok(json!(names).to_string())
}

// A single Oracle statement has one consistent SCN for all sources, including authorization.
// No result cache or read-through write: the next request observes each independently committed row.
/// 执行 `unread_summary.sql` 在单一 Oracle SCN 快照下聚合全部未读指标与审核待办。
/// 返回 `Ok(None)` 表示查看者账号不存在或已被限制；返回多行或字段类型异常视为仓储错误。
pub(crate) async fn snapshot<E: SessionExecutor>(
    executor: &E,
    viewer: u64,
    accounts: String,
) -> Result<Option<Value>, SessionStoreError> {
    let binds = BindMap::from([
        (
            "viewer".into(),
            DbValue::I64(i64::try_from(viewer).map_err(|_| SessionStoreError)?),
        ),
        ("admins".into(), DbValue::String(accounts)),
    ]);
    let rows = executor
        .query(include_str!("unread_summary.sql"), binds)
        .await?;
    let row = match rows.as_slice() {
        [] => return Ok(None),
        [row] => row,
        _ => return Err(SessionStoreError),
    };
    let mut data = serde_json::Map::new();
    for key in [
        "notifications_unread",
        "dm_unread",
        "channel_unread",
        "mentions_unread",
        "group_invites_pending",
        "moderation_pending",
    ] {
        // Oracle 默认以大写列名返回结果，校验每项计数均为合法非负整数。
        let value = row
            .get(&key.to_ascii_uppercase())
            .and_then(DbValue::as_i64)
            .and_then(|n| u64::try_from(n).ok())
            .ok_or(SessionStoreError)?;
        data.insert(key.into(), value.into());
    }
    let timestamp = row
        .get("UPDATED_AT")
        .and_then(DbValue::as_str)
        .ok_or(SessionStoreError)?;
    data.insert("updated_at".into(), timestamp.into());
    Ok(Some(Value::Object(data)))
}

/// 构造未读摘要服务的标准 503 降级错误（业务码 50301）。
fn unavailable() -> ApiError {
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, 50301, "摘要暂不可用")
}

/// 未读摘要 GET 处理器：校验令牌与会话、拒绝任何查询参数或非空请求体、实时加载审核员名单并拉取快照。
/// 错误分支按前端/Nuxt 约定包装为包含 `error/url/statusCode/statusMessage/data` 的错误对象。
async fn read(
    State(state): State<NativeState>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    let (parts, body) = request.into_parts();
    let result = async {
        let token = access_token(&parts.headers);
        let claims = state
            .codec
            .verify(&token, TokenKind::Access, (state.clock)())
            .map_err(|_| ApiError::unauthorized("请先登录"))?;
        if state
            .repository
            .touch(&claims)
            .await
            .map_err(|_| unavailable())?
            != 1
        {
            return Err(ApiError::unauthorized("会话无效"));
        }
        // 使用最大字节数 0 读取请求体，任何非空请求体或非空查询串均拒绝返回 400。
        if parts.uri.query().is_some_and(|q| !q.is_empty()) || to_bytes(body, 0).await.is_err() {
            return Err(ApiError::bad_request("不接受查询参数或请求体"));
        }
        let ceiling = settings.ok_or_else(unavailable)?.0.policy();
        let accounts = current_admins(&ceiling).await.map_err(|_| unavailable())?;
        state
            .repository
            .unread_summary(claims.user_id, accounts)
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(|| ApiError::forbidden("账号已被限制"))
    }
    .await;
    match result {
        Ok(data) => Json(V2Response::ok(data)).into_response(),
        Err(error) => {
            let status = error.status();
            let message = error.to_string();
            (
                status,
                Json(json!({"error":true,"url":PATH,"statusCode":status.as_u16(),
                "statusMessage":message,"message":message,"data":error.body()})),
            )
                .into_response()
        }
    }
}
