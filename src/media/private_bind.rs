// 私有媒体绑定校验模块：依据内嵌 SQL 契约（`contracts/requirements/media-private-bind.json`），
// 校验私有作用域媒体（`private/chat/`、`private/post/`）能否合法附加到聊天消息或受限帖子，
// 并在帖子可见性变更前检测帖子是否仍关联私有媒体以防越权公开泄露。
use crate::{
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::Transaction,
        value::DbValue,
    },
    storage::local_policy::normalize_local_key,
};
use serde::Deserialize;
use std::sync::OnceLock;

/// 私有媒体绑定与滞留检查 SQL 契约，对应 `media-private-bind.json` 的三条查询语句。
#[derive(Deserialize)]
struct BindContract {
    chat: String,
    post: String,
    retained: String,
}

/// 惰性反序列化并全局缓存私有媒体绑定契约。
fn contract() -> &'static BindContract {
    static CONTRACT: OnceLock<BindContract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/media-private-bind.json"
        ))
        .expect("valid private media binding contract")
    })
}

/// 媒体待附加的业务目标类型：聊天消息、指定 ID 的受限可见性帖子或公开帖子。
#[derive(Clone, Copy)]
pub(crate) enum Target {
    Chat,
    RestrictedPost(i64),
    PublicPost,
}

impl Target {
    /// 按帖子可见性归类绑定目标：`private`/`followers`/`mentioned` 为受限帖子，其余均视为公开帖子。
    pub(crate) fn post(post_id: i64, visibility: &str) -> Self {
        if matches!(visibility, "private" | "followers" | "mentioned") {
            Self::RestrictedPost(post_id)
        } else {
            Self::PublicPost
        }
    }
}

/// Call after verifying ownership and locking the selected asset row.
/// 校验已确认归属并加行锁的媒体资产是否允许绑定到指定 `target`。
/// 公开存储键直接放行；私有存储键必须匹配目标对应的前缀（禁止绑定至公开帖子）、未被直传扩展占用，且通过契约 SQL 检查。
pub(crate) fn can_attach(
    tx: &impl Transaction,
    row: &DbRow,
    media_id: DbValue,
    target: Target,
) -> Result<bool, DbError> {
    let key = row
        .get("STORAGE_KEY")
        .and_then(DbValue::as_str)
        .unwrap_or_default();
    // 仅当首路径段为 "private"（不区分大小写）时触发私有绑定隔离规则；公开媒体直接允许附加。
    if !key
        .split(['/', '\\'])
        .next()
        .is_some_and(|part| part.eq_ignore_ascii_case("private"))
    {
        return Ok(true);
    }
    let mut binds = BindMap::from([("media_id".into(), media_id.clone())]);
    // 聊天与受限帖子各自只能挂载对应私有子目录；公开帖子严禁绑定任何私有媒体。
    let (prefix, sql) = match target {
        Target::Chat => ("private/chat/", &contract().chat),
        Target::RestrictedPost(post_id) => {
            binds.insert("post_id".into(), DbValue::I64(post_id));
            ("private/post/", &contract().post)
        }
        Target::PublicPost => return Ok(false),
    };
    if !normalize_local_key(key).is_ok_and(|key| key.starts_with(prefix)) {
        return Ok(false);
    }
    // 已被直传扩展关联的私有资产不可再重复绑定到普通消息或帖子。
    if crate::direct_extras::linked_asset(tx, media_id)? {
        return Ok(false);
    }
    match tx.query(sql, binds) {
        Ok(rows) => Ok(!rows.is_empty()),
        // 私有作用域相关表结构尚未迁移完成时保守拒绝绑定，避免绕过隔离约束。
        Err(error) if super::private_read::missing_schema(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

/// Call while holding the target post row lock.
/// 在持有目标帖子行锁的前提下，检测该帖子是否仍绑定有私有媒体附件（用于阻断非法公开可见性切换）。
pub(crate) fn retains_private(tx: &impl Transaction, post_id: i64) -> Result<bool, DbError> {
    let rows = tx.query(
        &contract().retained,
        BindMap::from([("post_id".into(), DbValue::I64(post_id))]),
    )?;
    Ok(!rows.is_empty())
}
