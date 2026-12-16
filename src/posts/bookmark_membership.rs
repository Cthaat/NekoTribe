// B2.1 帖子与收藏夹成员关系模块：注册 `PUT/DELETE /api/v2/posts/{id}/bookmark-collections/{collection_id}`，
// 并接管开启 B2.1 时的普通收藏/取消收藏（`ordinary`）以确保与收藏夹映射一致。
// 关键不变量：全部写操作均受所有者行锁保护；加入收藏夹自动幂等确保主收藏存在并在提交前二次校验可见性；
// 取消收藏时若收藏夹表已部署则级联清理所有映射，若迁移状态异常则报错拒绝降级。
use axum::{
    extract::{Extension, OriginalUri, Path, State},
    http::{HeaderMap, Uri},
    response::Response,
    routing::put,
    Router,
};
use serde_json::{json, Value};

use super::{
    bookmark::interaction_identity,
    bookmark_collections::{
        edit_collection, enabled, keys, lock_owner, missing_collection, parse_canonical_id,
        respond, use_pool, write_atomic, StoreResult, LOCK_COLLECTION,
    },
};
use crate::{
    auth::{readiness, sessions::NativeState},
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    httpx::{errors::ApiError, response::V2Response},
};

// 校验帖子未删除且当前用户可见的基础查询。
const VISIBLE: &str = "SELECT p.post_id FROM n_posts p
    WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:user_id,p.post_id)=1";
// 幂等补建主收藏记录：仅当帖子仍对用户可见且尚未收藏时插入。
const ENSURE: &str = "INSERT INTO n_post_bookmarks (post_id,user_id)
    SELECT :post_id,:user_id FROM dual WHERE fn_can_view_post(:user_id,:post_id)=1
    AND NOT EXISTS (SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id)";
// 删除主收藏表记录。
const UNBOOKMARK: &str = "DELETE FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id";
// 取消收藏时清理该用户对该帖子在所有收藏夹中的归属映射。
const REMOVE_MAPPINGS: &str =
    "DELETE FROM n_bookmark_collection_items WHERE post_id=:post_id AND owner_id=:user_id";

/// 构造帖子交互事务通用的 `user_id` + `post_id` 绑定参数集。
pub(super) fn post_binds(actor: u64, post: u64) -> BindMap {
    BindMap::from([
        ("user_id".into(), DbValue::I64(actor as i64)),
        ("post_id".into(), DbValue::I64(post as i64)),
    ])
}

/// 校验帖子存在且当前用户可见；`lock == true` 时对 `n_posts.post_id` 加 `FOR UPDATE` 行锁，不可见返回 404。
fn require_visible(tx: &impl Transaction, binds: &BindMap, lock: bool) -> StoreResult<()> {
    let locked;
    let sql = if lock {
        locked = format!("{VISIBLE} FOR UPDATE OF p.post_id");
        &locked
    } else {
        VISIBLE
    };
    if tx.query(sql, binds.clone())?.is_empty() {
        return Err(ApiError::not_found("帖子不存在").into());
    }
    Ok(())
}

/// 在持有所有者锁的事务内执行收藏夹成员增删：锁定收藏夹、维护主收藏与映射表、按需刷新 `updated_at` 并复核可见性。
fn change(
    tx: &impl Transaction,
    actor: u64,
    post: u64,
    collection: u64,
    add: bool,
) -> StoreResult<Value> {
    let owned = keys(actor, collection);
    if tx.query(LOCK_COLLECTION, owned.clone())?.is_empty() {
        return Err(missing_collection().into());
    }
    let post_keys = post_binds(actor, post);
    let mut item = owned.clone();
    item.insert("post_id".into(), DbValue::I64(post as i64));
    let changed = if add {
        require_visible(tx, &post_keys, true)?;
        tx.execute(ENSURE, post_keys.clone())?;
        // The owner lock excludes concurrent bookmark mutations. Check the
        // parent explicitly before adding a mapping even if the insert was a no-op.
        if tx
            .query(
                "SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id",
                post_keys.clone(),
            )?
            .is_empty()
        {
            return Err(ApiError::not_found("帖子不存在").into());
        }
        tx.execute(
            "INSERT INTO n_bookmark_collection_items (collection_id,post_id,owner_id,added_at)
            SELECT :collection_id,:post_id,:user_id,SYS_EXTRACT_UTC(SYSTIMESTAMP) FROM dual
            WHERE NOT EXISTS (SELECT 1 FROM n_bookmark_collection_items
             WHERE collection_id=:collection_id AND post_id=:post_id AND owner_id=:user_id)",
            item,
        )?
    } else {
        // Detaching one's mapping is independent of post visibility or existence.
        tx.execute(
            "DELETE FROM n_bookmark_collection_items
            WHERE collection_id=:collection_id AND post_id=:post_id AND owner_id=:user_id",
            item,
        )?
    };
    if changed > 0 {
        tx.execute(
            "UPDATE n_bookmark_collections SET updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)
            WHERE collection_id=:collection_id AND owner_id=:user_id",
            owned,
        )?;
    }
    if add {
        // 提交前再次核验帖子可见性，防止加锁至写入期间关注关系/可见性策略变化导致越权落库。
        require_visible(tx, &post_keys, false)?;
        Ok(
            json!({"post_id":post,"collection_id":collection,"in_collection":true,"is_bookmarked":true}),
        )
    } else {
        Ok(json!({"post_id":post,"collection_id":collection,"in_collection":false}))
    }
}

/// 装配帖子加入/移出收藏夹路由；B2.1 开关关闭时返回空路由。
pub(crate) fn router() -> Router<NativeState> {
    if !enabled() {
        return Router::new();
    }
    Router::new().route(
        "/api/v2/posts/{id}/bookmark-collections/{collection_id}",
        put(add).delete(remove),
    )
}

/// HTTP 处理器：将帖子加入指定收藏夹（同时确保帖子已收藏）。
async fn add(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    OriginalUri(uri): OriginalUri,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    mutate(state, pool, uri, ids, headers, true).await
}

/// HTTP 处理器：将帖子从指定收藏夹移出（不取消帖子主收藏状态）。
async fn remove(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    OriginalUri(uri): OriginalUri,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    mutate(state, pool, uri, ids, headers, false).await
}

/// 收藏夹成员增删公共处理器：解析 `post_id` 与 `collection_id`，在 `edit_collection` 事务中执行变更并格式化响应。
async fn mutate(
    state: NativeState,
    pool: OraclePool,
    uri: Uri,
    ids: (String, String),
    headers: HeaderMap,
    add: bool,
) -> Response {
    let result = async {
        let (actor, post) = interaction_identity(&state, &ids.0, &headers).await?;
        let collection = parse_canonical_id(&ids.1, "collection_id 参数错误")?;
        let item = edit_collection(pool, actor, move |tx| {
            change(tx, actor, post, collection, add)
        })
        .await?;
        let message = if add {
            "post added to bookmark collection"
        } else {
            "post removed from bookmark collection"
        };
        Ok(V2Response::ok_with_message(item, message))
    }
    .await;
    respond(&uri, result)
}

/// 开启 B2.1 后的普通收藏/取消收藏入口（由 `posts::bookmark` 分流调用）。
/// 在所有者锁与帖子行锁内执行，取消收藏时若收藏夹表已部署则同步删除该帖子的所有收藏夹映射。
pub(super) async fn ordinary(
    state: NativeState,
    pool: Option<OraclePool>,
    uri: Uri,
    raw: String,
    headers: HeaderMap,
    save: bool,
) -> Response {
    let result = async {
        let (actor, post) = interaction_identity(&state, &raw, &headers).await?;
        let pool = pool.ok_or_else(super::bookmark_collections::unavailable)?;
        use_pool(pool, move |db| {
            let tx = OracleTx::new(db);
            write_atomic(&tx, || {
                lock_owner(&tx, actor)?;
                let binds = post_binds(actor, post);
                require_visible(&tx, &binds, true)?;
                if save {
                    tx.execute(ENSURE, binds.clone())?;
                } else {
                    if has_schema(db, &tx)? {
                        tx.execute(REMOVE_MAPPINGS, binds.clone())?;
                    }
                    tx.execute(UNBOOKMARK, binds.clone())?;
                }
                require_visible(&tx, &binds, false)
            })
        })
        .await?;
        Ok(V2Response::ok(json!({"post_id":post,"is_bookmarked":save})))
    }
    .await;
    respond(&uri, result)
}

/// 检查当前用户 Schema 是否已完整部署 B2.1 收藏夹表结构。
/// 若完全未迁移返回 `Ok(false)` 以允许普通取消收藏继续执行；若检测到半迁移、类型冲突或账本与物理表不一致则报错 `SchemaNotReady`。
fn has_schema(db: &::oracle::Connection, tx: &impl Transaction) -> Result<bool, DbError> {
    // Detect incompatible objects as well as tables of the expected type.
    // A t28 ledger claim with no physical objects also requires an administrator.
    let presence = || -> Result<bool, DbError> {
        let ownership = tx.query(
            "SELECT 1 FROM dual WHERE USER=SYS_CONTEXT('USERENV','CURRENT_SCHEMA')",
            BindMap::new(),
        )?;
        if ownership.is_empty() {
            return Err(DbError::SchemaNotReady);
        }
        let objects = tx.query(
            "SELECT object_name,object_type FROM user_objects WHERE object_name IN (
            'N_BOOKMARK_COLLECTIONS','N_BOOKMARK_COLLECTION_ITEMS','SEQ_BOOKMARK_COLLECTION_ID',
            'IDX_BM_COLL_OWNER','IDX_BM_ITEM_OWNER_POST','N_SCHEMA_MIGRATIONS')",
            BindMap::new(),
        )?;
        if objects.iter().any(|row| {
            row.get("OBJECT_NAME").and_then(DbValue::as_str) == Some("N_SCHEMA_MIGRATIONS")
                && row.get("OBJECT_TYPE").and_then(DbValue::as_str) != Some("TABLE")
        }) {
            return Err(DbError::SchemaNotReady);
        }
        let ledger_only = objects.iter().all(|row| {
            row.get("OBJECT_NAME").and_then(DbValue::as_str) == Some("N_SCHEMA_MIGRATIONS")
        });
        // 只要存在任一 B2.1 目标对象（不仅限迁移账本），即要求全部表/序列/索引通过完整就绪校验。
        if !ledger_only {
            readiness::check_bookmark_collections(db)?;
            return Ok(true);
        }
        // 若仅存在迁移账本表但已记录 t28 步骤而物理表缺失，说明库结构异常，拒绝静默跳过映射清理。
        if !objects.is_empty() && !tx.query(
            "SELECT 1 FROM n_schema_migrations WHERE step_id IN ('t28-bookmark-collections','t28-bookmark-collection-items',
                 't28-bookmark-collection-sequence','t28-bm-coll-owner-idx','t28-bm-item-owner-post-idx')
              FETCH FIRST 1 ROW ONLY",
            BindMap::new())?.is_empty() {
            return Err(DbError::SchemaNotReady);
        }
        Ok(false)
    };
    presence().map_err(|_| DbError::SchemaNotReady)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::row::DbRow;
    use std::cell::Cell;

    #[derive(Default)]
    struct Revoked {
        visibility_checks: Cell<u32>,
        committed: Cell<bool>,
        rolled_back: Cell<bool>,
    }
    impl Transaction for Revoked {
        fn query(&self, sql: &str, _: BindMap) -> Result<Vec<DbRow>, DbError> {
            if sql.starts_with(VISIBLE) {
                self.visibility_checks.set(self.visibility_checks.get() + 1);
                if self.visibility_checks.get() == 2 {
                    return Ok(Vec::new());
                }
            }
            Ok(vec![DbRow::new()])
        }
        fn execute(&self, _: &str, _: BindMap) -> Result<u64, DbError> {
            Ok(1)
        }
        fn commit(&self) -> Result<(), DbError> {
            self.committed.set(true);
            Ok(())
        }
        fn rollback(&self) -> Result<(), DbError> {
            self.rolled_back.set(true);
            Ok(())
        }
    }

    #[test]
    fn revocation_before_commit_rolls_back_assignment() {
        use super::super::bookmark_collections::StoreError;
        let tx = Revoked::default();
        let result = write_atomic(&tx, || change(&tx, 42, 7, 3, true));
        assert!(matches!(result, Err(StoreError::Http(e)) if e.status().as_u16()==404));
        assert_eq!(tx.visibility_checks.get(), 2);
        assert!(tx.rolled_back.get());
        assert!(!tx.committed.get());
    }
}
