// 内容发布前的账号权限与限制校验模块，供发帖、评论与群组内容等写入路径复用。
// 核心并发不变量：发布写入事务与审核处罚事务均对同一 n_users 行加 FOR UPDATE 行锁，
// 将“封禁/禁言生效”与“资格校验后发布”串行化，防止处罚生效瞬间产生并发漏放。
use crate::{
    auth::session_repository::row_number,
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        value::DbValue,
    },
};
use serde::Deserialize;
use std::{collections::HashMap, sync::OnceLock};

/// 发布策略契约结构，映射 `contracts/requirements/moderation-publish-policy.json`。
#[derive(Deserialize)]
struct Policy {
    /// 账号不允许发布时返回给客户端的统一错误提示。
    message: String,
    /// 包含 `lock`（账号行锁）与 `allowed`（活跃态及禁言限制判定）两条 SQL。
    sql: HashMap<String, String>,
}

/// 懒加载并缓存编译期嵌入的发布策略契约。
fn policy() -> &'static Policy {
    static SPEC: OnceLock<Policy> = OnceLock::new();
    SPEC.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/moderation-publish-policy.json"
        ))
        .expect("valid moderation publishing policy")
    })
}

/// 返回账号被限制发布时的统一错误提示文案。
pub(crate) fn message() -> &'static str {
    &policy().message
}

/// The moderation transaction and publishing writers lock the same account row.
/// 在调用方事务内校验指定用户当前是否允许发布内容：
/// 先对 `n_users` 目标行加 `FOR UPDATE` 锁，再检查账号为 `active`/`is_active = 1` 且无生效中的 `mute` 限制。
pub fn allowed(
    user: i64,
    mut query: impl FnMut(&str, BindMap) -> Result<Vec<DbRow>, DbError>,
) -> Result<bool, DbError> {
    let sql = &policy().sql;
    let binds = BindMap::from([("user_id".into(), DbValue::I64(user))]);
    // 账号行不存在或无法锁定时直接拒绝发布，避免继续写入孤儿内容
    if query(&sql["lock"], binds.clone())?.is_empty() {
        return Ok(false);
    }
    // 校验账号处于激活状态且不存在当前生效期内的禁言限制（starts_at <= now 且永久或 ends_at > now）
    Ok(query(&sql["allowed"], binds)?
        .first()
        .is_some_and(|row| row_number(row, "ALLOWED") == 1))
}

/// 暴露底层账号行锁 SQL 与发布资格判定 SQL，供跨模块或测试复用。
pub fn queries() -> (&'static str, &'static str) {
    (&policy().sql["lock"], &policy().sql["allowed"])
}
