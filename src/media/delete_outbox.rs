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
use std::{collections::BTreeSet, time::Duration};

#[derive(Clone)]
pub(super) struct Context {
    pub config: LocalStorageConfig,
    pub policy: StorageUrlPolicy,
}
impl Context {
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
fn text(v: &str) -> DbValue {
    DbValue::String(v.to_owned())
}
fn allowed_key(key: &str) -> bool {
    key.len() <= 500
        && normalize_local_key(key).is_ok_and(|k| k == key)
        && !key
            .split('/')
            .next()
            .unwrap_or("")
            .eq_ignore_ascii_case("temp")
}
fn candidates(ctx: &Context, r: &MediaDelete) -> Result<Vec<(&'static str, String)>, DbError> {
    let key_at = |url: &Option<String>| {
        ctx.policy
            .managed_key(
                url.as_deref()
                    .unwrap_or("")
                    .split(['?', '#'])
                    .next()
                    .unwrap_or(""),
            )
            .map_err(|_| DbError::SchemaNotReady)
    };
    let public = key_at(&r.public_url)?;
    if matches!((&r.key,&public),(Some(a),Some(b)) if a!=b) {
        return Err(DbError::SchemaNotReady);
    }
    let original = r.key.clone().or(public);
    let mut thumb = key_at(&r.thumbnail_url)?;
    if let Some(medium) = &r.medium_key {
        let key = original.as_deref().ok_or(DbError::SchemaNotReady)?;
        let expected = super::preview::variant_keys(key);
        // The caller verified the complete published pair on the locked row, including
        // the historical thumbnail URL. The authority still proves its generation.
        if thumb.is_none() {
            thumb = Some(expected.0.clone());
        }
        if thumb.as_ref() != Some(&expected.0) || medium != &expected.1 {
            return Err(DbError::SchemaNotReady);
        }
    }
    for (key, url) in [(&original, &r.public_url), (&thumb, &r.thumbnail_url)] {
        if key.is_none()
            && url
                .as_deref()
                .is_some_and(|v| !v.is_empty() && !ctx.policy.external_delete_reference(v))
        {
            // An unresolved local/relative reference can be an old managed prefix.
            return Err(DbError::SchemaNotReady);
        }
    }
    let mut keys = BTreeSet::new();
    let mut objects = Vec::new();
    for (role, item) in [
        ("original", original),
        ("thumb", thumb),
        ("medium", r.medium_key.clone()),
    ] {
        if let Some(key) = item {
            if !allowed_key(&key) {
                return Err(DbError::SchemaNotReady);
            }
            if keys.insert(key.clone()) {
                objects.push((role, key))
            }
        }
    }
    Ok(objects)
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
fn shared<T: Transaction>(tx: &T, media: i64, key: &str) -> Result<bool, DbError> {
    Ok(!tx
        .query(
            SHARED,
            BindMap::from([
                ("media".into(), DbValue::I64(media)),
                ("key".into(), text(key)),
                ("suffix".into(), text(&format!("/{key}"))),
            ]),
        )?
        .is_empty())
}

const INSERT:&str="INSERT INTO n_media_delete_outbox(media_id,object_role,owner_id,store_kind,store_id,object_key,identity_kind,identity_value,state,lease_epoch,next_attempt_at,lease_until)
 VALUES(:media,:role,:owner,:kind,:store,:key,:identity,:value,'pending',0,SYS_EXTRACT_UTC(SYSTIMESTAMP),NULL)";

pub(super) fn enqueue<T: Transaction>(
    tx: &T,
    ctx: &Context,
    owner: i64,
    media: i64,
    record: &MediaDelete,
) -> Result<bool, DbError> {
    let candidates = candidates(ctx, record)?;
    for (_, key) in &candidates {
        if shared(tx, media, key)? {
            return Ok(false);
        }
    }
    if candidates.is_empty() {
        return Ok(true);
    }
    let (kind, store) = ctx.binding()?;
    for (role, key) in candidates {
        let tuple = Object {
            store_kind: kind.into(),
            store_id: store.clone(),
            object_key: key,
            owner_id: owner,
            media_id: media,
            object_role: role.into(),
        };
        let identity = delete_authority::reserve(&tuple).ok_or(DbError::SchemaNotReady)?;
        let binds = BindMap::from([
            ("media".into(), DbValue::I64(media)),
            ("role".into(), text(role)),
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

const DUE:&str="((state='pending' AND next_attempt_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)) OR (state='claimed' AND lease_until<=SYS_EXTRACT_UTC(SYSTIMESTAMP)))";
const LIVE:&str="media_id=:media AND object_role=:role AND state='claimed' AND lease_epoch=:epoch AND lease_until>SYS_EXTRACT_UTC(SYSTIMESTAMP)";
fn string(row: &DbRow, name: &str) -> Result<String, DbError> {
    row.get(name)
        .and_then(DbValue::as_str)
        .map(str::to_owned)
        .ok_or(DbError::SchemaNotReady)
}
fn number(row: &DbRow, name: &str) -> Result<i64, DbError> {
    row.get(name)
        .and_then(DbValue::as_i64)
        .ok_or(DbError::SchemaNotReady)
}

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
    let mut ack = binds;
    ack.insert("state".into(), text(state));
    let sql=format!("UPDATE n_media_delete_outbox SET state=:state,lease_until=NULL,next_attempt_at={next} WHERE {LIVE}");
    if tx.execute(&sql, ack)? == 1 {
        tx.commit()
    } else {
        tx.rollback()
    }
}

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

    #[test]
    fn duplicate_alias_has_one_intent_and_external_thumbnail_has_none() {
        let mut record = MediaDelete {
            key: Some("posts/demo.jpg".into()),
            public_url: Some("/uploads/posts/demo.jpg".into()),
            thumbnail_url: Some("/storage/posts/demo.jpg?size=1".into()),
            medium_key: None,
        };
        let expected = vec![("original", "posts/demo.jpg".to_owned())];
        assert_eq!(candidates(&ctx(), &record).unwrap(), expected);
        record.thumbnail_url = Some("https://elsewhere.example/thumb.jpg".into());
        assert_eq!(candidates(&ctx(), &record).unwrap(), expected);
        record.thumbnail_url = Some("https://media.example/retired-prefix/unknown.jpg".into());
        assert!(candidates(&ctx(), &record).is_err());
        record.thumbnail_url = Some("/retired-prefix/unknown.jpg".into());
        assert!(candidates(&ctx(), &record).is_err());
    }
}
