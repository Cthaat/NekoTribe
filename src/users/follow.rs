// 用户关注关系（User Follow）模块。
// 提供粉丝/关注/互关分页列表查询以及关注/取消关注的事务性写接口；
// 写事务复用 `visibility::lock_user_pair` 按序加锁防并发死锁，校验目标活跃度与双向屏蔽关系，
// 并在真正新增关注时异步尽力派发关注通知（通知失败降级不影响关注落库）。

use crate::{
    auth::{session_list::session_pagination, sessions::NativeState},
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
    httpx::errors::ApiError,
    users::visibility::{lock_user_pair, statement, success, viewer},
};
use axum::{
    body::Body,
    extract::{Path, State},
    http::{Method, Request},
    response::Response,
};
use serde_json::{json, Map, Value};

/// 关注/取关事务的执行结果枚举。
pub enum FollowOutcome {
    /// 目标用户不存在或处于非活跃状态（仅关注分支返回）。
    Missing,
    /// 双方存在屏蔽关系，禁止建立关注。
    Blocked,
    /// 操作已应用：`count` 为目标用户最新粉丝总数，`inserted` 表示本次是否真实新增了关注行（用于通知去重）。
    Applied { count: i64, inserted: bool },
}

/// 在单一 Oracle 事务中执行关注或取消关注操作。
/// 先按用户 ID 升序锁定双方行（避免并发互关/屏蔽死锁）：
/// - 若任一方行不存在：取消关注按幂等成功返回 `count=0`，关注返回 `Missing`；
/// - 关注分支额外校验目标账号活跃且双方无拉黑；
/// - 执行 DML 后查询目标最新粉丝数并仅在 `Applied` 时提交（提交失败兜底回滚）。
pub(crate) fn write_transaction(
    connection: &oracle::Connection,
    actor: u64,
    target: u64,
    remove: bool,
) -> Result<FollowOutcome, DbError> {
    let (actor, target) = (actor as i64, target as i64);
    let tx = OracleTx::new(connection);
    let result = (|| {
        // 按固定顺序加锁双方用户行，防止并发关注与拉黑交叉操作引发死锁
        if !lock_user_pair(connection, actor, target)? {
            return Ok(if remove {
                FollowOutcome::Applied {
                    count: 0,
                    inserted: false,
                }
            } else {
                FollowOutcome::Missing
            });
        }
        let target_bind: [(&str, &dyn oracle::sql_type::ToSql); 1] = [("target_id", &target)];
        // 仅新建关注需要校验目标处于活跃状态且双方不存在屏蔽关系；取关允许清理历史关系
        if !remove {
            if connection
                .query_named(statement("activeTarget"), &target_bind)?
                .next()
                .transpose()?
                .is_none()
            {
                return Ok(FollowOutcome::Missing);
            }
            let blocked = connection.query_row_as_named::<i64>(
                statement("blocked"),
                &[("actor_id", &actor), ("target_id", &target)],
            )?;
            if blocked > 0 {
                return Ok(FollowOutcome::Blocked);
            }
        }
        let count = tx
            .execute(
                statement(if remove { "unfollow" } else { "follow" }),
                BindMap::from([
                    ("actor_id".into(), DbValue::I64(actor)),
                    ("target_id".into(), DbValue::I64(target)),
                ]),
            )?
            .rows_affected;
        // 关系表存在唯一约束，受影响行数只可能为 0（幂等重放）或 1
        if count > 1 {
            return Err(DbError::SchemaNotReady);
        }
        let followers = connection
            .query_named(statement("followCount"), &target_bind)?
            .next()
            .transpose()?
            .map(|row| row.get::<_, Option<i64>>(0))
            .transpose()?
            .flatten()
            .unwrap_or_default();
        Ok(FollowOutcome::Applied {
            count: followers,
            inserted: !remove && count == 1,
        })
    })();
    if matches!(result, Ok(FollowOutcome::Applied { .. })) {
        if let Err(error) = tx.commit() {
            let _ = tx.rollback();
            return Err(error);
        }
    } else {
        tx.rollback()?;
    }
    result
}

/// 构造统一的 500 内部服务错误。
fn server_error() -> ApiError {
    ApiError::server_error("服务器内部错误")
}

/// 关注模块统一 HTTP 处理器，按方法与路径后缀分发：
/// - `GET`：根据末尾路径段分流 `following` / `mutual-following` / `followers` 分页列表并归一化头像；
/// - `POST` / `DELETE`：禁止关注自身（422），执行写事务，首次新增关注时尽力投递实时通知。
pub(crate) async fn handle(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, _) = request.into_parts();
    let actor = viewer(&state, &parts.headers).await?;
    let target = raw
        .parse::<u64>()
        .ok()
        .filter(|id| {
            !raw.starts_with('0')
                && raw.bytes().all(|b| b.is_ascii_digit())
                && *id <= 9_007_199_254_740_991
        })
        .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
    if parts.method == Method::GET {
        let kind = match parts.uri.path().rsplit('/').next() {
            Some("following") => "following",
            Some("mutual-following") => "mutual-following",
            _ => "followers",
        };
        let page = session_pagination(parts.uri.query().unwrap_or_default());
        let (mut items, total) = state
            .repository
            .list_user_follows(actor, target, kind, page)
            .await
            .map_err(|_| server_error())?;
        for user in &mut items {
            user["avatar_url"] = state
                .storage_urls
                .normalize_avatar(user["avatar_url"].as_str().unwrap_or_default())
                .map_err(|_| server_error())?
                .into();
        }
        return Ok(success(
            json!({"code":200,"message":"success","data":items,"meta":{
                "page":page.page,"page_size":page.page_size,"total":total,"has_next":page.end < total as f64
            }}),
        ));
    }
    let remove = parts.method == Method::DELETE;
    if !remove && actor == target {
        return Err(ApiError::unprocessable("不能关注自己"));
    }
    let outcome = state
        .repository
        .write_user_follow(actor, target, remove)
        .await
        .map_err(|_| server_error())?;
    let (count, inserted) = match outcome {
        FollowOutcome::Blocked => return Err(ApiError::forbidden("无法关注该用户")),
        FollowOutcome::Missing => return Err(ApiError::not_found("用户不存在")),
        FollowOutcome::Applied { count, inserted } => (count, inserted),
    };
    // 仅在本次真正写入新关注关系时推送通知；通知通道异常只降级打印告警，不失败返回
    if inserted
        && deliver_follow_notification(&state, actor, target)
            .await
            .is_err()
    {
        eprintln!("follow notification unavailable");
    }
    Ok(success(json!({"code":200,"message":"success","data":{
        "target_user_id":target,"relationship":if remove { "none" } else { "following" },"followers_count":count
    },"meta":null})))
}

/// 持久化并推送关注通知：落库通知记录 -> 回读并水合（头像/关联对象）-> 通过实时发布器推送 `notification_created` 事件。
async fn deliver_follow_notification(
    state: &NativeState,
    actor: u64,
    target: u64,
) -> Result<(), ApiError> {
    let stored = state
        .repository
        .prepare_follow_notification(actor, target)
        .await
        .map_err(|_| server_error())?;
    let Some(id) = stored else { return Ok(()) };
    let Some(publisher) = &state.notification_publisher else {
        return Ok(());
    };
    let Some(mut item) = state
        .repository
        .read_notification(target, id)
        .await
        .map_err(|_| server_error())?
    else {
        return Ok(());
    };
    crate::notifications::hydrate_notification(state, target, &mut item).await?;
    publisher
        .publish(
            target,
            "notification_created",
            &Map::from_iter([
                ("notification".into(), item),
                ("notification_type".into(), Value::String("follow".into())),
            ]),
        )
        .await
        .map_err(|_| server_error())
}
