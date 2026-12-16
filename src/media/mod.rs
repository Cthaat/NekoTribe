// 媒体子系统根模块：声明上传、分片直传、预览图生成、私有媒体绑定/读取及持久化删除等子模块，
// 并对外提供附件响应 JSON 的存储 URL 规范化能力（`normalize_attachment_urls`）。
mod delete_authority;
pub(crate) mod delete_outbox;
pub mod content_detection;
pub mod delete;
pub mod local_publish;
pub mod multipart;
pub(crate) mod private_bind;
pub mod private_read;
mod rich_metadata;
pub mod storage_key;
pub(crate) mod upload;
pub mod upload_transaction;
pub mod vision;
mod wav_duration;
mod zip_detection;
mod blurhash;
mod completion_store;
pub(crate) mod complete;
mod promotion;
pub(crate) mod reconcile;
pub(crate) mod direct_upload;
pub(crate) mod preview;
pub(crate) mod publish;

use crate::auth::storage_urls::StorageUrlPolicy;
use serde_json::Value;

/// 规范化单个媒体附件响应对象的 `public_url`、`thumbnail_url` 与 `variants`。
/// 私有媒体的规范读取 URL（`/api/v2/media/{id}/content`）原样保留并移除缩略图、`blurhash` 与 `variants`；
/// 公开媒体若主图或缩略图不在当前存储托管范围内，同样剥离 `blurhash` 与 `variants` 以免暴露不一致的派生地址。
pub(crate) fn normalize_attachment_urls(
    policy: &StorageUrlPolicy,
    item: &mut Value,
) -> Result<(), ()> {
    let url = item["public_url"].as_str().unwrap_or_default();
    let canonical = item["media_id"].as_i64().and_then(private_read::content_url);
    // 若 public_url 已是私有媒体的规范内容路由，跳过公共 CDN/前缀改写并清空缩略图。
    let (public, thumbnail) = if canonical.as_deref() == Some(url) {
        (url.to_owned(), Value::Null)
    } else {
        let thumbnail = match item["thumbnail_url"].as_str() {
            Some(value) if !value.is_empty() => Value::String(policy.normalize_avatar(value)?),
            _ => Value::Null,
        };
        (policy.normalize_avatar(url)?, thumbnail)
    };
    let object = item.as_object_mut().ok_or(())?;
    if canonical.as_deref()==Some(public.as_str()) {
        // 私有附件不对外暴露公开变体或 blurhash 预览信息。
        object.remove("blurhash");
        object.remove("variants");
    } else if object.contains_key("variants") && (policy.managed_key(&public)?.is_none()
        || policy.managed_key(thumbnail.as_str().unwrap_or_default())?.is_none()) {
        // 主图或缩略图指向非托管外部地址时，移除派生预览字段避免变体 URL 错配。
        object.remove("blurhash");
        object.remove("variants");
    } else if let Some(variants)=object.get_mut("variants") {
        // 仅规范化 medium 变体地址，thumb 与 original 直接复用上方已规范化的结果保持一致。
        let medium=policy.normalize_avatar(variants["medium"].as_str().ok_or(())?)?;
        *variants=serde_json::json!({"thumb":thumbnail,"medium":medium,"original":public});
    }
    object.insert("public_url".into(), public.into());
    object.insert("thumbnail_url".into(), thumbnail);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_normalization_preserves_canonical_private_url() {
        let policy = StorageUrlPolicy::from_lookup(|key| match key {
            "STORAGE_PUBLIC_BASE" => Some("/api/v2/media".into()),
            "STORAGE_CDN_BASE_URL" => Some("https://cdn.example".into()),
            _ => None,
        });
        let mut media = serde_json::json!({
            "media_id": 12,
            "public_url": "/api/v2/media/12/content",
            "thumbnail_url": null,
        });
        normalize_attachment_urls(&policy, &mut media).unwrap();
        assert_eq!(media["public_url"], "/api/v2/media/12/content");
        assert!(media["thumbnail_url"].is_null());
        media["public_url"] = "/storage/posts/photo.png".into();
        normalize_attachment_urls(&policy, &mut media).unwrap();
        assert_eq!(
            media["public_url"],
            "https://cdn.example/api/v2/media/posts/photo.png"
        );
    }
}
