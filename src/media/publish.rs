// 媒体存储发布抽象层：统一封装本地原子发布（`local_publish`）与 S3 上传的写入及事务结果收尾（提交保留或明确回滚删除）。
// 上游由普通表单上传与公开预览图落盘（`preview::store`）调用。
use crate::{
    auth::sessions::SessionStoreError,
    storage::{local_http::LocalStorageConfig, s3::S3Storage},
};
use std::io;

use super::{
    local_publish::{self, FinalizeError, PublishedMedia},
    upload_transaction::MediaUploadOutcome,
};

/// 已写入物理存储的对象句柄：区分受 inode 校验保护的本地文件与 S3 对象键。
pub(crate) enum PublishedObject {
    Local(PublishedMedia),
    S3(S3Storage, String),
}

/// 将临时文件发布至 S3（若已配置）或本地存储根目录，返回可用于后续事务回滚清理的 `PublishedObject`。
pub(crate) async fn publish(
    config: LocalStorageConfig,
    file: tokio::fs::File,
    size: u64,
    key: String,
    mime: &str,
) -> io::Result<PublishedObject> {
    if let Some(s3) = config.s3 {
        s3.put(file, size, &key, mime).await?;
        return Ok(PublishedObject::S3(s3, key));
    }
    let mut source = file.into_std().await;
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&config.root)?;
        local_publish::publish(&mut source, size, &config.root, &key).map(PublishedObject::Local)
    })
    .await
    .map_err(io::Error::other)?
}

/// 根据数据库上传事务的结果决定保留或清理已发布对象。
/// 仅在收到 `MediaUploadOutcome::Failed { cleanup_safe: true, .. }`（明确回滚）时删除物理对象；结果不确定时一律保留。
pub(crate) async fn finalize<T: Send + 'static>(
    object: PublishedObject,
    result: Result<MediaUploadOutcome<T>, SessionStoreError>,
) -> Result<T, FinalizeError> {
    match object {
        PublishedObject::Local(local) => {
            tokio::task::spawn_blocking(move || local_publish::finalize(local, result))
                .await
                .map_err(|_| FinalizeError::StoreUnavailable)?
        }
        PublishedObject::S3(storage, key) => match result {
            Ok(MediaUploadOutcome::Created(value)) => Ok(value),
            Ok(MediaUploadOutcome::Failed {
                cleanup_safe,
                schema_unavailable,
            }) => {
                // S3 回滚删除放在独立 task 中尽力执行，清理失败仅记录告警而不覆盖真实事务错误类型。
                if cleanup_safe {
                    let _ = tokio::spawn(async move {
                        if storage.delete(&key).await.is_err() {
                            tracing::warn!("media upload rollback cleanup unavailable");
                        }
                    })
                    .await;
                }
                Err(if schema_unavailable {
                    FinalizeError::SchemaUnavailable
                } else {
                    FinalizeError::StoreUnavailable
                })
            }
            Err(_) => Err(FinalizeError::StoreUnavailable),
        },
    }
}
