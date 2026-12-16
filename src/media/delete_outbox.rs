// 媒体异步删除 Outbox 模块：管理 `n_media_delete_outbox` 的入队预留、提交丢失确认与后台租约回收。
// 上游由 `media::delete` 在删除资产事务内调用 `enqueue` 和 `confirmed`；后台常驻任务通过 `sweep`
// 轮询到期记录，经 CAS 递增 `lease_epoch` 后调用 `delete_authority::remove` 完成受围栏保护的物理删除。
// 关键不变量：入队与回收两次复核对象未被其他记录或历史 URL 别名共享，任何不确定状态均转 `held` 保留物理文件。
use super::{
    delete::MediaDelete,
    delete_authority::{self, Disposition, Identity, Object},
};
use crate::{
    auth::storage_urls::StorageUrlPolicy,
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
    storage::{local_http::LocalStorageConfig, local_policy::normalize_local_key},
};
use std::time::Duration;

/// 删除 Outbox 执行上下文，封装存储配置与托管 URL 解析策略。
pub(super) struct Context {
    pub config: LocalStorageConfig,
    pub policy: StorageUrlPolicy,
}
impl Context {
    /// 解析当前存储后端类型（`s3`/`local`）及持久化存储实例 ID，校验不通过时返回 `SchemaNotReady`。
    fn binding(&self) -> Result<(&'static str, String), DbError> {
        if self.config.unsupported {
            return Err(DbError::SchemaNotReady);
        }
        if self.config.s3.is_some() {
            return Ok((
                "s3",
                super::direct_upload::binding().map_err(|_| DbError::SchemaNotReady)?,
            ));
        }
        let id = std::env::var("STORAGE_LOCAL_STORE_ID").map_err(|_| DbError::SchemaNotReady)?;
        if id.is_empty()
            || id.len() > 64
            || !id.as_bytes()[0].is_ascii_alphanumeric()
            || !id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
        {
            return Err(DbError::SchemaNotReady);
        }
        Ok(("local", id))
    }
}
/// 将字符串切片包装为 Oracle 绑定文本值。
fn text(v: &str) -> DbValue {
    DbValue::String(v.to_owned())
}
/// 校验普通 Outbox 删除对象键：长度不超限、已规范化、排除 B1.3 直传键与 `temp/` 临时路径。
fn allowed_key(key: &str) -> bool {
    key.len() <= 500
        && normalize_local_key(key).is_ok_and(|k| k == key)
        && !super::reconcile::direct_key(key)
        && !key
            .split('/')
            .next()
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("temp"))
}
/// 从媒体删除记录中解析出的单个待清理对象候选，记录其角色及可能的历史外部 URL。
struct Candidate {
    role: &'static str,
    key: String,
    historical_url: Option<String>,
}

/// 从 `MediaDelete` 展开待删除对象候选（`original`/`thumb`/`medium`）。
/// 校验显式 key 与 URL 反解结果的一致性，忽略私有规范内容接口 URL，并在存在中图时核对变体命名规范。
fn candidates(ctx: &Context, media: i64, r: &MediaDelete) -> Result<Vec<Candidate>, DbError> {
    let parse = |url: Option<&str>| {
        ctx.policy
            .delete_reference(url.unwrap_or(""))
            .map_err(|_| DbError::SchemaNotReady)
    };
    let public_url = r.public_url.as_deref();
    let private_key = r
        .key
        .as_deref()
        .is_some_and(crate::storage::local_policy::is_private_storage_key);
    // 私有资产的 public_url 若指向规范内容读取路由 `/api/v2/media/{id}/content`，并非物理对象 URL，跳过解析。
    let (public, source) =
        if private_key && public_url == super::private_read::content_url(media).as_deref() {
            (None, None)
        } else {
            parse(public_url)?
        };
    // 显式 storage_key 与从 public_url 解析出的 key 出现分歧时拒绝继续，防止误删错位对象。
    if matches!((&r.key, &public), (Some(a), Some(b)) if a != b) {
        return Err(DbError::SchemaNotReady);
    }
    let original = r.key.clone().or(public);
    let (thumb, thumb_source) = parse(r.thumbnail_url.as_deref())?;
    if let Some(medium) = &r.medium_key {
        let expected =
            super::preview::variant_keys(original.as_deref().ok_or(DbError::SchemaNotReady)?);
        if thumb.as_ref() != Some(&expected.0) || medium != &expected.1 {
            return Err(DbError::SchemaNotReady);
        }
    }
    let objects = [
        ("original", original, source),
        ("thumb", thumb, thumb_source),
        ("medium", r.medium_key.clone(), None),
    ];
    Ok(objects
        .into_iter()
        .filter_map(|(role, key, historical_url)| {
            Some(Candidate {
                role,
                key: key?,
                historical_url,
            })
        })
        .collect())
}

/// 为全部候选对象请求代际预留证明，并在多个角色指向同一对象键时校验代际完全一致后合并去重。
fn prove_candidates(
    candidates: Vec<Candidate>,
    kind: &str,
    store: &str,
    owner: i64,
    media: i64,
    mut reserve: impl FnMut(&Object, Option<&str>) -> Option<Identity>,
) -> Result<Vec<(Object, Identity)>, DbError> {
    let mut proven: Vec<(Object, Identity)> = Vec::new();
    for item in candidates {
        let tuple = Object {
            store_kind: kind.into(),
            store_id: store.into(),
            object_key: item.key,
            owner_id: owner,
            media_id: media,
            object_role: item.role.into(),
        };
        let identity =
            reserve(&tuple, item.historical_url.as_deref()).ok_or(DbError::SchemaNotReady)?;
        // The authority echoed the exact namespace for each role. Two proofs
        // for the same key must identify the same generation to coalesce.
        match proven
            .iter()
            .find(|(other, _)| other.object_key == tuple.object_key)
        {
            Some((_, existing)) if *existing == identity => {}
            Some(_) => return Err(DbError::SchemaNotReady),
            None => proven.push((tuple, identity)),
        }
    }
    Ok(proven)
}

// Detect shared keys and historical URL aliases even under a previous public base.
// Bind the exact key. A conservative suffix match can retain bytes, never authorize removal.
const SHARED: &str = r#"SELECT 1 FROM dual WHERE
 EXISTS (SELECT 1 FROM n_media_assets a WHERE a.media_id<>:media AND
 (a.storage_key=:key OR a.medium_storage_key=:key OR
 SUBSTR(REGEXP_REPLACE(TRIM(a.public_url),'[?#].*$',''),-LENGTH(:suffix))=:suffix OR
 SUBSTR(REGEXP_REPLACE(TRIM(a.thumbnail_url),'[?#].*$',''),-LENGTH(:suffix))=:suffix))
 OR EXISTS (SELECT 1 FROM n_groups g WHERE
 SUBSTR(REGEXP_REPLACE(TRIM(g.avatar_url),'[?#].*$',''),-LENGTH(:suffix))=:suffix OR
 SUBSTR(REGEXP_REPLACE(TRIM(g.cover_url),'[?#].*$',''),-LENGTH(:suffix))=:suffix)
 OR EXISTS (SELECT 1 FROM n_group_posts p WHERE INSTR(
 REGEXP_REPLACE(REGEXP_REPLACE(p.media_urls||',','[?#][^,]*',''),'[[:space:]]*,',','),
 :suffix||',')>0)"#;
/// 检查给定对象键或 `/{key}` 尾路径是否仍被其他媒体、群组头像/封面或群组帖子引用。
fn shared<T: Transaction>(tx: &T, media: i64, key: &str) -> Result<bool, DbError> {
    let binds = BindMap::from([
        ("media".into(), DbValue::I64(media)),
        ("key".into(), text(key)),
        ("suffix".into(), text(&format!("/{key}"))),
    ]);
    Ok(!tx.query(SHARED, binds)?.is_empty())
}

const INSERT:&str="INSERT INTO n_media_delete_outbox(media_id,object_role,owner_id,store_kind,store_id,object_key,identity_kind,identity_value,state,lease_epoch,next_attempt_at,lease_until)
 VALUES(:media,:role,:owner,:kind,:store,:key,:identity,:value,'pending',0,SYS_EXTRACT_UTC(SYSTIMESTAMP),NULL)";

/// 在资产删除事务内登记所有候选对象的 Outbox 待删记录。
/// 若发现任一候选键仍被其他记录共享则返回 `Ok(false)` 阻断删除；全部通过后预留代际并插入 `pending` 行。
pub(super) fn enqueue<T: Transaction>(
    tx: &T,
    ctx: &Context,
    owner: i64,
    media: i64,
    record: &MediaDelete,
) -> Result<bool, DbError> {
    let candidates = candidates(ctx, media, record)?;
    for item in &candidates {
        if !allowed_key(&item.key) {
            return Err(DbError::SchemaNotReady);
        }
        if shared(tx, media, &item.key)? {
            return Ok(false);
        }
    }
    if candidates.is_empty() {
        return Ok(true);
    }
    let (kind, store) = ctx.binding()?;
    for (tuple, identity) in prove_candidates(
        candidates,
        kind,
        &store,
        owner,
        media,
        delete_authority::reserve,
    )? {
        let binds = BindMap::from([
            ("media".into(), DbValue::I64(media)),
            ("role".into(), text(&tuple.object_role)),
            ("owner".into(), DbValue::I64(owner)),
            ("kind".into(), text(kind)),
            ("store".into(), text(&store)),
            ("key".into(), text(&tuple.object_key)),
            ("identity".into(), text(&identity.identity_kind)),
            ("value".into(), text(&identity.identity_value)),
        ]);
        if tx.execute(INSERT, binds)? != 1 {
            return Err(DbError::SchemaNotReady);
        }
    }
    Ok(true)
}

// 到期可认领条件：已到重试时间的 pending 记录，或租约已过期的 claimed 记录。
const DUE:&str="((state='pending' AND next_attempt_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)) OR (state='claimed' AND lease_until<=SYS_EXTRACT_UTC(SYSTIMESTAMP)))";
// 有效租约围栏条件：确保仅当前持有未过期 lease_epoch 的执行者能读写或确认任务状态。
const LIVE:&str="media_id=:media AND object_role=:role AND state='claimed' AND lease_epoch=:epoch AND lease_until>SYS_EXTRACT_UTC(SYSTIMESTAMP)";
/// 从查询结果行提取必填文本字段，缺失或类型不符时返回 `SchemaNotReady`。
fn string(row: &DbRow, name: &str) -> Result<String, DbError> {
    row.get(name)
        .and_then(DbValue::as_str)
        .map(str::to_owned)
        .ok_or(DbError::SchemaNotReady)
}
/// 从查询结果行提取必填整数列，缺失或类型不符时返回 `SchemaNotReady`。
fn number(row: &DbRow, name: &str) -> Result<i64, DbError> {
    row.get(name)
        .and_then(DbValue::as_i64)
        .ok_or(DbError::SchemaNotReady)
}

/// 通过原子 CAS 认领一条到期 Outbox 任务，递增 `lease_epoch` 并授予 30 秒租约，成功后提交并返回新纪元。
fn claim<T: Transaction>(
    tx: &T,
    media: i64,
    role: &str,
    kind: &str,
    store: &str,
) -> Result<Option<i64>, DbError> {
    let pk = BindMap::from([
        ("media".into(), DbValue::I64(media)),
        ("role".into(), text(role)),
    ]);
    let mut binds = pk.clone();
    binds.insert("kind".into(), text(kind));
    binds.insert("store".into(), text(store));
    let cas=format!("UPDATE n_media_delete_outbox SET state='claimed',lease_epoch=lease_epoch+1,next_attempt_at=SYS_EXTRACT_UTC(SYSTIMESTAMP),lease_until=SYS_EXTRACT_UTC(SYSTIMESTAMP)+INTERVAL '30' SECOND
        WHERE media_id=:media AND object_role=:role AND store_kind=:kind AND store_id=:store AND {DUE}");
    if tx.execute(&cas, binds)? == 0 {
        tx.rollback()?;
        return Ok(None);
    }
    let rows = tx.query(
        "SELECT lease_epoch FROM n_media_delete_outbox WHERE media_id=:media AND object_role=:role",
        pk,
    )?;
    let epoch = number(rows.first().ok_or(DbError::SchemaNotReady)?, "LEASE_EPOCH")?;
    tx.commit()?;
    Ok(Some(epoch))
}

/// 在持有有效租约纪元的前提下执行单条 Outbox 回收：复核数据库无存活引用后调用仲裁器物理删除并回写终态。
fn recover<T: Transaction>(
    tx: &T,
    media: i64,
    role: &str,
    epoch: i64,
    kind: &str,
    store: &str,
) -> Result<(), DbError> {
    let binds = BindMap::from([
        ("media".into(), DbValue::I64(media)),
        ("role".into(), text(role)),
        ("epoch".into(), DbValue::I64(epoch)),
    ]);
    let rows=tx.query(&format!("SELECT owner_id,store_kind,store_id,object_key,identity_kind,identity_value FROM n_media_delete_outbox WHERE {LIVE}"),binds.clone())?;
    let Some(row) = rows.first() else {
        return tx.rollback();
    };
    let tuple = Object {
        media_id: media,
        owner_id: number(row, "OWNER_ID")?,
        object_role: role.into(),
        store_kind: string(row, "STORE_KIND")?,
        store_id: string(row, "STORE_ID")?,
        object_key: string(row, "OBJECT_KEY")?,
    };
    let identity = Identity {
        identity_kind: string(row, "IDENTITY_KIND")?,
        identity_value: string(row, "IDENTITY_VALUE")?,
    };
    // 物理删除前再次核查该 media_id 是否仍存活于核心业务表，避免历史异常数据导致误删。
    let pk = BindMap::from([("media".into(), DbValue::I64(media))]);
    let live = !tx
        .query(
            "SELECT 1 FROM dual WHERE
        EXISTS (SELECT 1 FROM n_media_assets WHERE media_id=:media) OR
        EXISTS (SELECT 1 FROM n_post_media WHERE media_id=:media) OR
        EXISTS (SELECT 1 FROM n_chat_message_media WHERE media_id=:media) OR
        EXISTS (SELECT 1 FROM n_users WHERE avatar_media_id=:media)",
            pk,
        )?
        .is_empty();
    // 任一安全不变量被破坏（仍被引用、存储绑定漂移、非法键、存在共享别名）时直接转入 Held 保留物理对象。
    let result = if live
        || tuple.store_kind != kind
        || tuple.store_id != store
        || !allowed_key(&tuple.object_key)
        || crate::direct_extras::linked_asset(tx, DbValue::I64(media))?
        || shared(tx, media, &tuple.object_key)?
    {
        Disposition::Held
    } else {
        delete_authority::remove(&tuple, epoch, &identity)
    };
    let (state, next) = match result {
        Disposition::Done => ("done", "next_attempt_at"),
        Disposition::Held => ("held", "next_attempt_at"),
        Disposition::Retry => (
            "pending",
            "SYS_EXTRACT_UTC(SYSTIMESTAMP)+INTERVAL '60' SECOND",
        ),
    };
    // 仅当租约纪元仍处于有效期内才确认状态迁移，若租约已被其他 worker 接管则回滚放弃写入。
    let mut ack = binds;
    ack.insert("state".into(), text(state));
    let sql=format!("UPDATE n_media_delete_outbox SET state=:state,lease_until=NULL,next_attempt_at={next} WHERE {LIVE}");
    if tx.execute(&sql, ack)? == 1 {
        tx.commit()
    } else {
        tx.rollback()
    }
}

/// 用于删除事务提交回执丢失后的补偿确认：当且仅当该用户的 Outbox 已落盘且媒体资产行已不存在时返回 `true`。
pub(super) async fn confirmed(pool: &OraclePool, user: u64, id: f64) -> Result<bool, DbError> {
    let owner = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    pool.run_blocking(move |db| {
        crate::auth::readiness::check_multipart(db)?;
        let rows = OracleTx::new(db).query(
            "SELECT 1 FROM dual WHERE EXISTS (SELECT 1 FROM n_media_delete_outbox
             WHERE media_id=:media AND owner_id=:owner) AND NOT EXISTS
             (SELECT 1 FROM n_media_assets WHERE media_id=:media)",
            BindMap::from([
                ("media".into(), DbValue::F64(id)),
                ("owner".into(), DbValue::I64(owner)),
            ]),
        )?;
        Ok(!rows.is_empty())
    })
    .await
}

/// 批量拉取最多 16 条当前存储实例的到期 Outbox 任务，并在各自独立事务中逐条认领与回收。
async fn batch(pool: &OraclePool, ctx: &Context) -> Result<(), DbError> {
    let (kind, store) = ctx.binding()?;
    let selected = store.clone();
    let ids=pool.run_blocking(move|db|{
        crate::auth::readiness::check_multipart(db)?;
        let sql=format!("SELECT media_id,object_role FROM n_media_delete_outbox WHERE store_kind=:kind AND store_id=:store AND {DUE} ORDER BY next_attempt_at,media_id,object_role FETCH FIRST 16 ROWS ONLY");
        OracleTx::new(db).query(&sql,BindMap::from([("kind".into(),text(kind)),("store".into(),text(&selected))]))
    }).await?;
    for row in ids {
        let media = number(&row, "MEDIA_ID")?;
        let role = string(&row, "OBJECT_ROLE")?;
        let store = store.clone();
        // On a lost claim/ack or a database failure an already-committed lease remains
        // reclaimable. Each object owns its transaction and cannot suppress a sibling.
        let _ = pool
            .run_blocking(move |db| {
                let tx = OracleTx::new(db);
                if let Some(epoch) = claim(&tx, media, &role, kind, &store)? {
                    recover(&tx, media, &role, epoch, kind, &store)?
                }
                Ok(())
            })
            .await;
    }
    Ok(())
}
/// 后台常驻清扫循环：每 30 秒触发一次 `batch` 驱动到期 Outbox 对象的物理回收。
pub(crate) async fn sweep(pool: OraclePool, config: LocalStorageConfig, policy: StorageUrlPolicy) {
    let ctx = Context { config, policy };
    loop {
        let _ = batch(&pool, &ctx).await;
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> Context {
        Context {
            config: LocalStorageConfig::from_lookup(|_| None),
            policy: StorageUrlPolicy::from_lookup(|key| {
                (key == "BASE_URL").then(|| "https://media.example".into())
            }),
        }
    }

    fn record() -> MediaDelete {
        MediaDelete {
            key: Some("posts/demo.jpg".into()),
            public_url: Some("/uploads/posts/demo.jpg".into()),
            thumbnail_url: Some(
                "https://old-cdn.example/uploads/posts/legacy.jpg?size=1#flag".into(),
            ),
            medium_key: None,
        }
    }

    struct HistoricalAlias;
    impl Transaction for HistoricalAlias {
        fn query(&self, sql: &str, binds: BindMap) -> Result<Vec<DbRow>, DbError> {
            assert_eq!(sql, SHARED);
            let in_use = binds["suffix"].as_str() == Some("/posts/legacy.jpg");
            Ok(if in_use {
                vec![DbRow::new()]
            } else {
                Vec::new()
            })
        }

        fn execute(&self, _: &str, _: BindMap) -> Result<u64, DbError> {
            panic!("reference conflict must precede any write");
        }

        fn commit(&self) -> Result<(), DbError> {
            panic!("unexpected commit")
        }

        fn rollback(&self) -> Result<(), DbError> {
            panic!("caller owns rollback")
        }
    }

    #[test]
    fn old_cdn_remains_a_candidate_and_checks_shared_aliases() {
        let row = record();
        let items = candidates(&ctx(), 20, &row).unwrap();
        assert_eq!(
            items[1].historical_url.as_deref(),
            Some("https://old-cdn.example/uploads/posts/legacy.jpg")
        );
        assert!(!enqueue(&HistoricalAlias, &ctx(), 42, 20, &row).unwrap());
    }

    #[test]
    fn identical_keys_require_both_proofs_before_coalescing() {
        let mut row = record();
        row.thumbnail_url = Some("https://old-cdn.example/upload/posts/demo.jpg".into());
        for (historical_version, expected) in
            [(None, None), (Some("v2"), None), (Some("v1"), Some(1))]
        {
            let mut roles = Vec::new();
            let items = candidates(&ctx(), 20, &row).unwrap();
            let result = prove_candidates(items, "s3", "bucket", 42, 20, |tuple, source| {
                roles.push(tuple.object_role.clone());
                let version = if source.is_some() {
                    historical_version?
                } else {
                    "v1"
                };
                Some(Identity {
                    identity_kind: "s3-version".into(),
                    identity_value: version.into(),
                })
            });
            assert_eq!(roles, ["original", "thumb"]);
            assert_eq!(result.ok().map(|items| items.len()), expected);
        }
    }
}
