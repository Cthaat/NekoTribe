use super::direct_upload::{binding, Namespace};
use crate::{
    auth::session_repository::{row_number, row_text},
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        row::DbRow,
        value::DbValue,
    },
    direct_history::query,
    storage::s3::S3Storage,
};
use reqwest::Method;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io, time::Duration};
pub(crate) fn direct_key(key: &str) -> bool {
    ["posts/b13/", "private/chat/b13/", "private/post/b13/"]
        .iter()
        .any(|p| key.starts_with(p))
}
pub(super) fn namespace(row: &DbRow) -> Result<Namespace, DbError> {
    let ns = Namespace::new(
        row_number(row, "OWNER_ID"),
        row_number(row, "MEDIA_ID"),
        &row_text(row, "UPLOAD_ID"),
        &row_text(row, "ACCESS_SCOPE"),
        row_text(row, "STORE_ID"),
    )
    .map_err(|_| DbError::SchemaNotReady)?;
    if ns.stage != row_text(row, "STAGING_KEY") || binding().ok().as_ref() != Some(&ns.store) {
        return Err(DbError::SchemaNotReady);
    }
    Ok(ns)
}
const ASSET:&str="SELECT s.*,a.media_id live_id,a.storage_key asset_key,a.status asset_status FROM n_media_upload_sessions s LEFT JOIN n_media_assets a ON a.media_id=s.media_id AND a.owner_user_id=s.owner_id WHERE s.upload_id=:id AND s.state='complete'";
pub(crate) async fn published(
    pool: &OraclePool,
    key: &str,
    deleting: bool,
) -> Result<bool, DbError> {
    let key = key.to_owned();
    pool.run_blocking(move |db| {
        let Some(id) = key.split('/').rev().nth(1) else {
            return Ok(false);
        };
        let rows = query(
            db,
            ASSET,
            BindMap::from([("id".into(), DbValue::String(id.into()))]),
        )?;
        let Some(row) = rows.first() else {
            return Ok(false);
        };
        let ns = namespace(row)?;
        ns.check(&key).map_err(|_| DbError::SchemaNotReady)?;
        if deleting {
            return Ok(row_number(row, "LIVE_ID") == 0);
        }
        if row_text(row, "ASSET_KEY") != ns.original || row_text(row, "ASSET_STATUS") != "ready" {
            return Ok(false);
        }
        let asset = query(db, "SELECT * FROM n_media_assets WHERE media_id=:id AND owner_user_id=:owner AND status='ready'", BindMap::from([
            ("id".into(), DbValue::I64(row_number(row, "LIVE_ID"))), ("owner".into(), DbValue::I64(row_number(row, "OWNER_ID")))
        ]))?;
        Ok(asset.first().is_some_and(|a| {
            let scope_matches = if a.contains_key("ACCESS_SCOPE") {
                row_text(a, "ACCESS_SCOPE") == row_text(row, "ACCESS_SCOPE")
            } else { ns.public };
            scope_matches && row_text(a, "STORAGE_KEY") == ns.original && (key == ns.original || ns.public
                && super::preview::published_variants(a).is_some_and(|(thumb, medium)| key == thumb || key == medium))
        }))
    })
    .await
}
fn unavailable() -> io::Error {
    io::Error::other("media reconciliation unavailable")
}

async fn clean(s3: &S3Storage, row: &DbRow, ns: &Namespace) -> io::Result<()> {
    let provider = row_text(row, "PROVIDER_UPLOAD_ID");
    let abort = s3
        .control(ns, Method::DELETE, &[("uploadId", provider)], None)
        .await?;
    if !abort.status().is_success() && abort.status() != 404 {
        return Err(unavailable());
    }
    let staged = s3.control(ns, Method::DELETE, &[], None).await?;
    if !staged.status().is_success() && staged.status() != 404 {
        return Err(unavailable());
    }
    if row_text(row, "STATE") != "complete" {
        return Ok(());
    }
    let mut keys = vec![(ns.original.clone(), "original")];
    if ns.public {
        let (t, m) = super::preview::variant_keys(&ns.original);
        keys.extend([(t, "thumb"), (m, "medium")]);
    }
    for (key, role) in keys {
        let request = |method, headers| {
            s3.signed_object(
                ns,
                method,
                &key,
                &[],
                headers,
                hex::encode(Sha256::digest([])),
                None,
            )
        };
        let head = request(Method::HEAD, BTreeMap::new()).await?;
        if head.status() == 404 {
            continue;
        }
        if !head.status().is_success() {
            return Err(unavailable());
        }
        for (name, expected) in [
            ("x-amz-meta-b13-role", role.to_owned()),
            ("x-amz-meta-b13-upload-id", row_text(row, "UPLOAD_ID")),
            (
                "x-amz-meta-b13-source-sha256",
                row_text(row, "EXPECTED_SHA256"),
            ),
        ] {
            if head.headers().get(name).and_then(|v| v.to_str().ok()) != Some(expected.as_str()) {
                return Err(unavailable());
            }
        }
        let header = |name: &str| head.headers().get(name).and_then(|v| v.to_str().ok());
        let digest = header("x-amz-meta-b13-object-sha256").ok_or_else(unavailable)?;
        if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            || (role == "original" && digest != row_text(row, "EXPECTED_SHA256"))
            || (role != "original" && header("x-amz-meta-b13-transform") != Some("jpeg-v1")) {
            return Err(unavailable());
        }
        let etag = header("etag").filter(|v| v.starts_with('"') && v.ends_with('"') && v.len() > 2).ok_or_else(unavailable)?;
        let deleted = request(Method::DELETE, BTreeMap::from([("if-match".into(), etag.into())])).await?;
        if !deleted.status().is_success() && deleted.status() != 404 {
            return Err(unavailable());
        }
    }
    Ok(())
}
pub(crate) async fn after_delete(pool: &OraclePool, s3: &S3Storage, key: &str) -> io::Result<()> {
    let id = key
        .split('/')
        .rev()
        .nth(1)
        .ok_or_else(unavailable)?
        .to_owned();
    let row = pool
        .run_blocking(move |db| {
            query(
                db,
                ASSET,
                BindMap::from([("id".into(), DbValue::String(id))]),
            )
        })
        .await
        .map_err(|_| unavailable())?;
    let row = row.first().ok_or_else(unavailable)?;
    let ns = namespace(row).map_err(|_| unavailable())?;
    if ns.original != key || row_number(row, "LIVE_ID") != 0 {
        return Err(unavailable());
    }
    clean(s3, row, &ns).await
}

const PAGE:&str="SELECT s.* FROM n_media_upload_sessions s WHERE upload_id>:after_id AND (state IN ('expired','rejected') OR (state='open' AND expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)) OR (state='complete' AND NOT EXISTS(SELECT 1 FROM n_media_assets a WHERE a.media_id=s.media_id))) ORDER BY upload_id FETCH FIRST 16 ROWS ONLY";
async fn page(pool: &OraclePool, s3: &S3Storage, after: String) -> Result<Option<String>, DbError> {
    let rows = pool
        .run_blocking(move |db| {
            crate::auth::readiness::check_multipart(db)?;
            query(
                db,
                PAGE,
                BindMap::from([("after_id".into(), DbValue::String(after))]),
            )
        })
        .await?;
    let next = rows.last().map(|r| row_text(r, "UPLOAD_ID"));
    for row in rows {
        let Ok(ns) = namespace(&row) else { continue };
        let id = row_text(&row, "UPLOAD_ID");
        if row_text(&row, "STATE") == "open" {
            let candidate = id.clone();
            let claimed=pool.run_blocking(move|db|{
                let n=db.execute("UPDATE n_media_upload_sessions SET state='expired' WHERE upload_id=:1 AND state='open' AND expires_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)",&[&candidate])?.row_count()?;
                db.commit()?;Ok(n==1)
            }).await?;
            if !claimed {
                continue;
            }
        }
        if clean(s3, &row, &ns).await.is_err() {
            continue;
        }
        pool.run_blocking(move|db|{
            db.execute("DELETE FROM n_media_upload_sessions s WHERE upload_id=:1 AND expires_at+INTERVAL '1' DAY<=SYS_EXTRACT_UTC(SYSTIMESTAMP) AND (state IN ('rejected','expired') OR (state='complete' AND NOT EXISTS(SELECT 1 FROM n_media_assets a WHERE a.media_id=s.media_id)))",&[&id])?;
            db.commit()?;Ok(())
        }).await?;
    }
    Ok(next)
}
pub(crate) async fn sweep(pool: OraclePool, s3: S3Storage) {
    let mut after = "!".to_owned();
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        after = page(&pool, &s3, after)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| "!".into());
    }
}
