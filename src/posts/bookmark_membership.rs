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

const VISIBLE: &str = "SELECT p.post_id FROM n_posts p
    WHERE p.post_id=:post_id AND p.is_deleted=0 AND fn_can_view_post(:user_id,p.post_id)=1";
const ENSURE: &str = "INSERT INTO n_post_bookmarks (post_id,user_id)
    SELECT :post_id,:user_id FROM dual WHERE fn_can_view_post(:user_id,:post_id)=1
    AND NOT EXISTS (SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id)";
const UNBOOKMARK: &str = "DELETE FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id";
const REMOVE_MAPPINGS: &str =
    "DELETE FROM n_bookmark_collection_items WHERE post_id=:post_id AND owner_id=:user_id";

pub(super) fn post_binds(actor: u64, post: u64) -> BindMap {
    BindMap::from([
        ("user_id".into(), DbValue::I64(actor as i64)),
        ("post_id".into(), DbValue::I64(post as i64)),
    ])
}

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
        require_visible(tx, &post_keys, false)?;
        Ok(
            json!({"post_id":post,"collection_id":collection,"in_collection":true,"is_bookmarked":true}),
        )
    } else {
        Ok(json!({"post_id":post,"collection_id":collection,"in_collection":false}))
    }
}

pub(crate) fn router() -> Router<NativeState> {
    if !enabled() {
        return Router::new();
    }
    Router::new().route(
        "/api/v2/posts/{id}/bookmark-collections/{collection_id}",
        put(add).delete(remove),
    )
}

async fn add(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    OriginalUri(uri): OriginalUri,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    mutate(state, pool, uri, ids, headers, true).await
}

async fn remove(
    State(state): State<NativeState>,
    Extension(pool): Extension<OraclePool>,
    OriginalUri(uri): OriginalUri,
    Path(ids): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    mutate(state, pool, uri, ids, headers, false).await
}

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
        if !ledger_only {
            readiness::check_bookmark_collections(db)?;
            return Ok(true);
        }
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
