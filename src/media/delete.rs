use crate::{
    auth::sessions::NativeState,
    db::{
        oracle::{BindMap, DbError},
        tx::Transaction,
        value::DbValue,
    },
    httpx::{errors::ApiError, response::V2Response},
    storage::{
        local_http::{link, LocalStorageConfig},
        local_policy::normalize_local_key,
    },
};
use axum::{
    extract::{OriginalUri, State},
    http::{header, HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde::Deserialize;
use std::{fs, io, path::Path, sync::OnceLock};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReferenceContract {
    check_references: String,
    pub(crate) key_pattern: String,
    pub(crate) alias_pattern: String,
    pub(crate) lookup_group_images: String,
    pub(crate) lock_group_image: String,
}

pub(crate) fn reference_contract() -> &'static ReferenceContract {
    static CONTRACT: OnceLock<ReferenceContract> = OnceLock::new();
    &CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!("../../contracts/requirements/media-delete-references.json"))
            .expect("valid media delete reference contract")
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaDelete {
    pub key: Option<String>,
    pub public_url: Option<String>,
    pub thumbnail_url: Option<String>,
    pub medium_key: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MediaDeleteOutcome {
    Missing,
    InUse,
    Unavailable,
    Deleted(MediaDelete),
}

pub(crate) async fn remove(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    config: Option<Extension<LocalStorageConfig>>,
    pool: Option<Extension<crate::db::pool::OraclePool>>,
) -> Response {
    let result = async {
        let user = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let raw = uri.path().strip_prefix("/api/v2/media/").unwrap_or("");
        let decoded = crate::auth::sessions::percent_decode(raw)
            .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
        let id = crate::posts::create_request::string_number(crate::auth::login::js_trim(&decoded))
            .filter(|v| v.is_finite() && *v > 0.0)
            .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
        let durable = super::preview::enabled();
        if durable && config.is_none() {
            return Err(super::private_read::unavailable());
        }
        let config = config.map(|x| x.0)
            .unwrap_or_else(|| LocalStorageConfig::from_lookup(|_| None));
        let policy = state.storage_urls.clone();
        let outcome = if durable {
            let pool = pool.as_ref().ok_or_else(super::private_read::unavailable)?;
            let ctx = super::delete_outbox::Context {
                config: config.clone(),
                policy: policy.clone(),
            };
            let result = pool.run_blocking(move |db| {
                crate::auth::readiness::check_multipart(db)?;
                run_with(&crate::db::tx::OracleTx::new(db), user, id, Some(&ctx))
            }).await;
            match result {
                Ok(outcome) => outcome,
                Err(_) => {
                    // An Oracle close or commit acknowledgement can fail after the
                    // business transaction committed. Only a fresh committed intent
                    // for this owner and an absent row can confirm an ordinary delete.
                    if super::delete_outbox::confirmed(pool, user, id).await.unwrap_or(false) {
                        return Ok(Json(V2Response::null("media deleted")).into_response());
                    }
                    return Err(super::private_read::unavailable());
                }
            }
        } else {
            state.repository.delete_media(user, id).await
                .map_err(|_| ApiError::server_error("服务器内部错误"))?
        };
        let record = match outcome {
            MediaDeleteOutcome::Unavailable => return Err(super::private_read::unavailable()),
            MediaDeleteOutcome::Missing => return Err(ApiError::not_found("媒体不存在")),
            MediaDeleteOutcome::InUse => return Err(ApiError::conflict("媒体正在使用")),
            MediaDeleteOutcome::Deleted(record) => record,
        };
        if let Some(key)=record.key.as_deref().filter(|k|super::reconcile::direct_key(k)){
            let pool=pool.ok_or_else(super::private_read::unavailable)?;
            let s3=config.s3.as_ref().ok_or_else(super::private_read::unavailable)?;
            super::reconcile::after_delete(&pool,s3,key).await.map_err(|_|super::private_read::unavailable())?;
            return Ok(Json(V2Response::null("media deleted")).into_response());
        }
        if !durable {
            remove_references(config,policy,record).await
                .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        }
        Ok(Json(V2Response::null("media deleted")).into_response())
    }
    .await;
    let mut response = result.into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

async fn remove_references(config: LocalStorageConfig, policy: crate::auth::storage_urls::StorageUrlPolicy, record: MediaDelete) -> Result<(), ()> {
    let owned_thumb = record.medium_key.as_ref().and_then(|_| record.key.as_deref()).map(|key| super::preview::variant_keys(key).0);
    if let Some(s3) = config.s3 {
        return tokio::spawn(async move {
            for (key, public_url) in [
                (record.key.as_deref(), record.public_url.as_deref()),
                (owned_thumb.as_deref(), record.thumbnail_url.as_deref()),
                (record.medium_key.as_deref(),None),
            ] {
                if let Some(key) = resolve_reference(&policy, key, public_url)? {
                    s3.delete(&key).await.map_err(|_| ())?;
                }
            }
            Ok(())
        }).await.map_err(|_| ())?;
    }
    tokio::task::spawn_blocking(move || {
        remove_reference(&config,&policy,record.key.as_deref(),record.public_url.as_deref())?;
        remove_reference(&config,&policy,owned_thumb.as_deref(),record.thumbnail_url.as_deref())?;
        remove_reference(&config,&policy,record.medium_key.as_deref(),None)
    }).await.map_err(|_|())?
}

pub fn run<T: Transaction>(
    tx: &T,
    user: u64,
    id: f64,
) -> Result<MediaDeleteOutcome, DbError> {
    run_with(tx, user, id, None)
}

fn run_with<T: Transaction>(
    tx: &T,
    user: u64,
    id: f64,
    outbox: Option<&super::delete_outbox::Context>,
) -> Result<MediaDeleteOutcome, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::ExpectedNumber("user_id".into()))?;
    match remove_row(tx, user, id, outbox) {
        Ok(MediaDeleteOutcome::Deleted(record)) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(MediaDeleteOutcome::Deleted(record))
        }
        result => {
            tx.rollback()?;
            result
        }
    }
}

fn remove_row<T: Transaction>(
    tx: &T,
    user: i64,
    id: f64,
    outbox: Option<&super::delete_outbox::Context>,
) -> Result<MediaDeleteOutcome, DbError> {
    let bindings = || {
        BindMap::from([
            ("media_id".into(), DbValue::F64(id)),
            ("user_id".into(), DbValue::I64(user)),
        ])
    };
    let sql=if super::preview::enabled() {"SELECT * FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id FOR UPDATE"} else {"SELECT storage_key, public_url, thumbnail_url FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id FOR UPDATE"};
    let rows=tx.query(sql,bindings())?;
    let Some(row) = rows.first() else {
        return Ok(MediaDeleteOutcome::Missing);
    };
    let references = tx.query(
        &reference_contract().check_references,
        BindMap::from([("media_id".into(), DbValue::F64(id))]),
    )?;
    if !references.is_empty() || crate::direct_extras::linked_asset(tx, DbValue::F64(id))? {
        return Ok(MediaDeleteOutcome::InUse);
    }
    let value = |key: &str| -> Result<Option<String>, DbError> {
        match row.get(key) {
            Some(DbValue::Null) => Ok(None),
            Some(DbValue::String(s)) => Ok((!s.is_empty()).then(|| s.clone())),
            _ => Err(DbError::SchemaNotReady),
        }
    };
    let record = MediaDelete {
        key: value("STORAGE_KEY")?,
        public_url: value("PUBLIC_URL")?,
        thumbnail_url: value("THUMBNAIL_URL")?,
        medium_key: if super::preview::enabled() && row.contains_key("MEDIUM_STORAGE_KEY"){value("MEDIUM_STORAGE_KEY")?}else{None},
    };
    if let Some(key)=record.key.as_deref().filter(|k|super::reconcile::direct_key(k)){
        if !super::preview::enabled(){return Ok(MediaDeleteOutcome::Unavailable)}
        let rows=tx.query("SELECT s.* FROM n_media_upload_sessions s WHERE media_id=:media_id AND owner_id=:user_id AND state='complete'",bindings())?;
        let ns=rows.first().and_then(|row|super::reconcile::namespace(row).ok());
        if !ns.is_some_and(|value|value.original==key){return Ok(MediaDeleteOutcome::Unavailable)}
    }
    if super::preview::enabled(){
        if record.medium_key.is_some() || row.get("BLURHASH").and_then(DbValue::as_str).is_some() {
            let keys = super::preview::published_variants(row).ok_or(DbError::SchemaNotReady)?;
            let original = record.key.as_deref().ok_or(DbError::SchemaNotReady)?;
            let url = record.public_url.as_deref().ok_or(DbError::SchemaNotReady)?;
            let sql=reference_contract().check_references.replace("asset.storage_key",":variant_key")
                .replace("asset.public_url",":variant_url");
            for key in [&keys.0,&keys.1] {
                let variant_url=url.strip_suffix(original).map(|prefix|format!("{prefix}{key}")).unwrap_or_else(||format!("/storage/{key}"));
                let refs=tx.query(&sql, BindMap::from([("media_id".into(),DbValue::F64(id)),("variant_key".into(),DbValue::String(key.clone())),("variant_url".into(),DbValue::String(variant_url))]))?;
                if !refs.is_empty(){return Ok(MediaDeleteOutcome::InUse)}
            }
        }
    }
    if super::preview::enabled() && !record.key.as_deref().is_some_and(super::reconcile::direct_key) {
        let ctx = outbox.ok_or(DbError::SchemaNotReady)?;
        let media = row.get("MEDIA_ID").and_then(DbValue::as_i64).ok_or(DbError::SchemaNotReady)?;
        if !super::delete_outbox::enqueue(tx, ctx, user, media, &record)? {
            return Ok(MediaDeleteOutcome::InUse);
        }
    }
    match tx
        .execute(
            "DELETE FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id",
            bindings(),
        )?
    {
        0 => Ok(MediaDeleteOutcome::Missing),
        1 => Ok(MediaDeleteOutcome::Deleted(record)),
        _ => Err(DbError::SchemaNotReady),
    }
}

fn remove_reference(
    config: &LocalStorageConfig,
    policy: &crate::auth::storage_urls::StorageUrlPolicy,
    key: Option<&str>,
    reference: Option<&str>,
) -> Result<(), ()> {
    let Some(key) = resolve_reference(policy,key,reference)? else { return Ok(()) };
    if config.unsupported
        || key
            .split('/')
            .next()
            .is_some_and(|s| s.eq_ignore_ascii_case("temp"))
    {
        return Err(());
    }
    let mut current = config.root.clone();
    let parts: Vec<_> = key.split('/').collect();
    for (i, part) in parts.iter().enumerate() {
        current.push(part);
        let meta = match fs::symlink_metadata(&current) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(()),
        };
        if link(&meta)
            || (i + 1 < parts.len() && !meta.is_dir())
            || (i + 1 == parts.len() && !meta.is_file())
        {
            return Err(());
        }
    }
    match fs::remove_file(Path::new(&current)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(()),
    }
}

fn resolve_reference(policy: &crate::auth::storage_urls::StorageUrlPolicy, key: Option<&str>, reference: Option<&str>) -> Result<Option<String>, ()> {
    let explicit = key.filter(|value| !value.is_empty());
    let selected = match explicit {
        Some(key) => Some(normalize_local_key(key).map_err(|_| ())?),
        None => policy.managed_key(reference.unwrap_or(""))?,
    };
    let Some(key) = selected else { return Ok(None) };
    let prefix = key.split('/').next().unwrap_or_default();
    if prefix.eq_ignore_ascii_case("private") {
        if explicit.is_none() {
            return Ok(None);
        }
        if !crate::storage::local_policy::is_private_storage_key(&key) {
            return Err(());
        }
    }
    Ok(Some(key))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_deletion_rejects_temp_traversal_and_external_reference() {
        let root = std::env::temp_dir().join(format!("neko-media-path-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("owned")).unwrap();
        let file = root.join("owned/a.txt");
        fs::write(&file, b"safe").unwrap();
        let config = LocalStorageConfig {
            root: root.clone(),
            unsupported: false,
            s3: None,
        };
        let policy = crate::auth::storage_urls::StorageUrlPolicy::from_lookup(|key| match key {
            "STORAGE_PUBLIC_BASE" => Some("/media".into()),
            "BASE_URL" => Some("https://example.test".into()),
            _ => None,
        });
        assert!(remove_reference(
            &config,
            &policy,
            None,
            Some("https://other.test/media/owned/a.txt")
        )
        .is_ok());
        assert!(file.exists());
        assert!(remove_reference(&config, &policy, Some("../escape"), None).is_err());
        assert!(remove_reference(&config, &policy, Some("TEMP/other"), None).is_err());
        assert!(remove_reference(
            &config,
            &policy,
            None,
            Some("https://example.test/media/owned/a.txt")
        )
        .is_ok());
        assert!(!file.exists());
        assert!(remove_reference(
            &LocalStorageConfig {
                root: root.clone(),
                unsupported: true,
                s3: None,
            },
            &policy,
            Some("owned/a.txt"),
            None
        )
        .is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn local_deletion_rejects_linked_directory() {
        let root = std::env::temp_dir().join(format!("neko-media-link-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("outside")).unwrap();
        fs::write(root.join("outside/a.txt"), b"safe").unwrap();
        std::os::unix::fs::symlink(root.join("outside"), root.join("link")).unwrap();
        let config = LocalStorageConfig {
            root: root.clone(),
            unsupported: false,
            s3: None,
        };
        assert!(remove_reference(&config, &Default::default(), Some("link/a.txt"), None).is_err());
        assert!(root.join("outside/a.txt").exists());
        fs::remove_dir_all(root).unwrap();
    }
}
