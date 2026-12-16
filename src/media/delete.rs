// 媒体资产删除模块：处理 DELETE /api/v2/media/{id} 接口、事务内引用校验与物理对象清理。
// 支持两套路径：启用 B1.3（preview::enabled()）时通过 delete_outbox 持久化删除普通对象、
// 或对直传对象在提交后走 reconcile::after_delete；未启用时走旧仓库并在事务外同步删除文件。
// 关键不变量：删除前对 n_media_assets 行加 FOR UPDATE 锁，存在任何业务或预览变体引用时均拒绝删除。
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

/// 媒体删除引用检查契约，映射自 `contracts/requirements/media-delete-references.json`。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReferenceContract {
    check_references: String,
    pub(crate) key_pattern: String,
    pub(crate) alias_pattern: String,
    pub(crate) lookup_group_images: String,
    pub(crate) lock_group_image: String,
}

/// 惰性加载并缓存媒体删除引用检查 SQL 契约，避免重复解析内嵌 JSON。
pub(crate) fn reference_contract() -> &'static ReferenceContract {
    static CONTRACT: OnceLock<ReferenceContract> = OnceLock::new();
    &CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!("../../contracts/requirements/media-delete-references.json"))
            .expect("valid media delete reference contract")
    })
}

/// 成功删除数据库媒体记录后返回的对象定位信息，用于后续清理物理存储与派生变体。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaDelete {
    pub key: Option<String>,
    pub public_url: Option<String>,
    pub thumbnail_url: Option<String>,
    pub medium_key: Option<String>,
}

/// 媒体删除事务执行结果：区分资源缺失、仍在引用、依赖不可用与删除成功四种状态。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MediaDeleteOutcome {
    Missing,
    InUse,
    Unavailable,
    Deleted(MediaDelete),
}

/// HTTP 处理器：执行 `DELETE /api/v2/media/{id}`。
/// 依次完成登录态鉴权、路径 media_id 解析、事务删除与物理对象清理，并强制设置 `private, no-store`。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    config: Option<Extension<LocalStorageConfig>>,
    pool: Option<Extension<crate::db::pool::OraclePool>>,
) -> Response {
    let result = async {
        // 从原始路径手动截断并 percent-decode，确保与 JS 侧 trim/数字解析规则一致。
        let user = crate::posts::bookmark::interaction_actor(&state, &headers).await?;
        let raw = uri.path().strip_prefix("/api/v2/media/").unwrap_or("");
        let decoded = crate::auth::sessions::percent_decode(raw)
            .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
        let id = crate::posts::create_request::string_number(crate::auth::login::js_trim(&decoded))
            .filter(|v| v.is_finite() && *v > 0.0)
            .ok_or_else(|| ApiError::bad_request("id 参数错误"))?;
        // 启用 B1.3 持久化删除时强依赖存储配置与 Oracle 连接池，缺失则直接返回 503。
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
            // B1.3 直传对象不经普通 delete_outbox，而是在资产行提交删除后按命名空间对账清理 S3 对象。
            let pool=pool.ok_or_else(super::private_read::unavailable)?;
            let s3=config.s3.as_ref().ok_or_else(super::private_read::unavailable)?;
            super::reconcile::after_delete(&pool,s3,key).await.map_err(|_|super::private_read::unavailable())?;
            return Ok(Json(V2Response::null("media deleted")).into_response());
        }
        if !durable {
            // 仅非持久化模式在此同步删除物理文件；持久化模式已由事务内的 delete_outbox 接管后台回收。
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

/// 在非持久化删除路径下清理原图、缩略图及中图变体对应的 S3 或本地文件。
async fn remove_references(config: LocalStorageConfig, policy: crate::auth::storage_urls::StorageUrlPolicy, record: MediaDelete) -> Result<(), ()> {
    // 若存在中图变体，说明缩略图由系统按规范派生，需一并定位其存储键。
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

/// 在调用方事务中执行旧版媒体删除（不写入 Outbox），并在返回前完成提交或回滚。
pub fn run<T: Transaction>(
    tx: &T,
    user: u64,
    id: f64,
) -> Result<MediaDeleteOutcome, DbError> {
    run_with(tx, user, id, None)
}

/// 事务边界包装器：仅在 `remove_row` 返回 `Deleted` 时提交，其余任何状态或错误均回滚。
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

/// 事务内核心删除步骤：加行锁校验归属 -> 检查主引用与派生变体引用 -> 写入 Outbox -> 删除资产行。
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
    // 先锁定所属媒体行，防止删除期间被并发附加到新帖子或聊天消息中。
    let sql=if super::preview::enabled() {"SELECT * FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id FOR UPDATE"} else {"SELECT storage_key, public_url, thumbnail_url FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id FOR UPDATE"};
    let rows=tx.query(sql,bindings())?;
    let Some(row) = rows.first() else {
        return Ok(MediaDeleteOutcome::Missing);
    };
    // 检查契约定义的所有业务引用以及直传扩展关联，命中任一引用即返回 InUse。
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
        // 直传媒体必须能回溯到已完成的上传会话且原始对象键完全一致，否则禁止盲删。
        if !super::preview::enabled(){return Ok(MediaDeleteOutcome::Unavailable)}
        let rows=tx.query("SELECT s.* FROM n_media_upload_sessions s WHERE media_id=:media_id AND owner_id=:user_id AND state='complete'",bindings())?;
        let ns=rows.first().and_then(|row|super::reconcile::namespace(row).ok());
        if !ns.is_some_and(|value|value.original==key){return Ok(MediaDeleteOutcome::Unavailable)}
    }
    if super::preview::enabled(){
        if record.medium_key.is_some() || row.get("BLURHASH").and_then(DbValue::as_str).is_some() {
            // 若媒体包含公开预览变体，需复用引用契约额外核查 thumb 与 medium 的 key/URL 未被引用。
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
        // 普通对象在删行前先登记删除 Outbox 并进行代际预留与共享别名检查，共享冲突时中止删除。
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

/// 安全删除单个本地托管文件。
/// 拒绝 `temp/` 路径与不支持的存储配置，并逐段检查 `symlink_metadata` 防止符号链接逃逸；文件已缺失视为幂等成功。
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

/// 将显式存储键或 URL 解析为可安全删除的规范相对键。
/// 显式键优先并经过规范化；未提供显式键时仅接受当前存储策略托管的 URL，且禁止经由 URL 反解删除 `private/` 对象。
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
