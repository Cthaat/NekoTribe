// B1.3 公开图片预览变体生成与管理模块：负责 JPEG/PNG 解码、缩略图（320px）/中图（1280px）缩放、
// BlurHash 编码、派生存储键命名规范、数据库已发布变体自洽性校验及变体对象发布与失败清理。
// 上游由普通上传、分片直传晋升（promotion）以及删除校验（delete/delete_outbox）共同调用。
use super::{
    publish::{self, PublishedObject},
    upload_transaction::MediaUploadOutcome,
};
use crate::{auth::storage_urls::StorageUrlPolicy, storage::local_http::LocalStorageConfig};
use image::{
    codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage, ImageDecoder, ImageFormat,
    ImageReader, RgbImage,
};
use std::io::{BufReader, Seek, SeekFrom};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

/// 检查 B1.3 多段直传与图片预览特性开关，默认启用，仅显式设为 `"0"` 时关闭。
pub(crate) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B13_MEDIA_MULTIPART").as_deref() != Ok("0")
}

/// 图片解码与缩放产出的内存预览数据，包含缩略图/中图 JPEG 字节及对应 BlurHash。
pub struct Pixels {
    pub(super) thumb: Vec<u8>,
    pub(super) medium: Vec<u8>,
    pub hash: String,
}

/// 将 RGB 图像按最长边等比缩放至不超过 `edge` 像素（四舍五入且最小保持 1px）。
fn fit(rgb: &RgbImage, edge: u32) -> RgbImage {
    let (w, h) = rgb.dimensions();
    let longest = w.max(h);
    if longest <= edge {
        return rgb.clone();
    }
    let scale = |n| {
        ((u64::from(n) * u64::from(edge) + u64::from(longest) / 2) / u64::from(longest)).max(1)
            as u32
    };
    image::imageops::resize(rgb, scale(w), scale(h), FilterType::Triangle)
}
/// 将 RGB 图像以质量 85 编码为 JPEG 字节流。
fn jpeg(rgb: &RgbImage) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 85)
        .encode_image(rgb)
        .ok()?;
    Some(bytes)
}

/// 同步解码原始图像并生成缩略图、中图与 BlurHash。
/// 限制最大像素数为 40 MP 防 OOM，自动应用 EXIF 方向并将透明通道与白底合成后再编码 JPEG。
fn decode(mut file: std::fs::File, format: ImageFormat) -> Option<Pixels> {
    file.seek(SeekFrom::Start(0)).ok()?;
    let reader = ImageReader::with_format(BufReader::new(file), format);
    let mut decoder = reader.into_decoder().ok()?;
    // 限制原图总像素不超过 40 MP，防止极高分辨率图片导致解压内存暴涨。
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 40_000_000 {
        return None;
    }
    let orientation = decoder.orientation().ok()?;
    let mut img = DynamicImage::from_decoder(decoder).ok()?;
    img.apply_orientation(orientation);
    let rgba = img.into_rgba8();
    // JPEG 不支持透明通道：按 alpha 权重与纯白背景混合（+127 实现整数四舍五入）。
    let rgb = RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let p = rgba.get_pixel(x, y);
        let alpha = u32::from(p[3]);
        image::Rgb(
            [0, 1, 2].map(|i| ((u32::from(p[i]) * alpha + 255 * (255 - alpha) + 127) / 255) as u8),
        )
    });
    drop(rgba);
    let thumb = fit(&rgb, 320);
    Some(Pixels {
        hash: super::blurhash::encode(&thumb),
        thumb: jpeg(&thumb)?,
        medium: jpeg(&fit(&rgb, 1280))?,
    })
}

/// 异步渲染 JPEG/PNG 文件的预览图与 BlurHash；非支持格式直接返回 `Ok(None)`，返回前重置文件偏移量。
pub(crate) async fn render(
    file: &mut tokio::fs::File,
    mime: &str,
) -> std::io::Result<Option<Pixels>> {
    let format = match mime {
        "image/jpeg" => ImageFormat::Jpeg,
        "image/png" => ImageFormat::Png,
        _ => return Ok(None),
    };
    // Serialize large decodes to avoid multiplying the 40 MP per-image budget.
    static MEMORY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let source = file.try_clone().await?.into_std().await;
    let permit = MEMORY.acquire().await.map_err(std::io::Error::other)?;
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        decode(source, format)
    })
    .await;
    file.seek(SeekFrom::Start(0)).await?;
    result.map_err(std::io::Error::other)
}

/// 待持久化到媒体资产表的预览元数据（BlurHash 与中图存储键）。
#[derive(Clone, Debug)]
pub struct Preview {
    pub hash: String,
    pub medium_key: String,
}

/// 补偿清理已发布的预览变体对象，在后续步骤或数据库事务确认回滚失败时逐个移除。
pub(crate) async fn discard(objects: Vec<PublishedObject>) {
    for object in objects {
        let _ = publish::finalize::<()>(
            object,
            Ok(MediaUploadOutcome::Failed {
                cleanup_safe: true,
                schema_unavailable: false,
            }),
        )
        .await;
    }
}

/// 根据原图存储键推导 `(thumb_key, medium_key)`：B1.3 直传键映射为同级 `thumb.jpg`/`medium.jpg`，其余追加后缀。
pub(crate) fn variant_keys(original: &str) -> (String, String) {
    if let Some(prefix) = original
        .strip_prefix("posts/b13/v1/")
        .and_then(|s| s.strip_suffix("/original"))
    {
        (
            format!("posts/b13/v1/{prefix}/thumb.jpg"),
            format!("posts/b13/v1/{prefix}/medium.jpg"),
        )
    } else {
        (
            format!("{original}.thumb.jpg"),
            format!("{original}.medium.jpg"),
        )
    }
}

/// All B1.3 writers persist either a canonical URL or a relative storage alias.
/// 从完整 URL 剥离尾部的存储键，确认剩余前缀以 `/` 结尾且不包含查询串或片段符。
fn url_prefix<'a>(url: &'a str, key: &str) -> Option<&'a str> {
    url.strip_suffix(key).filter(|prefix| prefix.ends_with('/') && !prefix.contains(['?', '#']))
}

/// 判断媒体资产行是否处于公开且就绪（`STATUS == "ready"`）状态，兼容缺少 `ACCESS_SCOPE` 列的旧库。
pub(crate) fn public_row(row: &crate::db::row::DbRow) -> bool {
    use crate::auth::session_repository::row_text;
    // Before T19 there are only public rows. A present scope must be explicit.
    (!row.contains_key("ACCESS_SCOPE") || row_text(row, "ACCESS_SCOPE") == "public")
        && row_text(row, "STATUS") == "ready"
}

/// 校验资产行是否具备完整自洽的公开预览变体，满足所有不变量时返回 `(thumb_key, medium_key)`。
pub(crate) fn published_variants(row: &crate::db::row::DbRow) -> Option<(String, String)> {
    use crate::auth::session_repository::row_text;
    let key = row_text(row, "STORAGE_KEY");
    let url = row_text(row, "PUBLIC_URL");
    let thumb_url = row_text(row, "THUMBNAIL_URL");
    if !public_row(row) || !key.starts_with("posts/")
        || crate::storage::local_policy::normalize_local_key(&key).as_deref() != Ok(key.as_str())
        || !super::blurhash::valid(&row_text(row, "BLURHASH")) {
        return None;
    }
    let origin_prefix = url_prefix(&url, &key)?;
    let (thumb, medium) = variant_keys(&key);
    let thumb_prefix = url_prefix(&thumb_url, &thumb)?;
    (row_text(row, "MEDIUM_STORAGE_KEY") == medium
        && (thumb_prefix == origin_prefix || matches!(thumb_prefix, "/storage/" | "/upload/" | "/uploads/")))
        .then_some((thumb, medium))
}

/// 将渲染好的缩略图与中图写入临时文件并发布到存储；任一变体发布失败时立即清理已成功发布的变体。
pub(crate) async fn store(
    config: &LocalStorageConfig,
    policy: &StorageUrlPolicy,
    original: &str,
    pixels: Pixels,
) -> std::io::Result<(Vec<PublishedObject>, String, Preview)> {
    let (thumb_key, medium_key) = variant_keys(original);
    let thumb_url = policy
        .normalize_avatar(&format!("/storage/{thumb_key}"))
        .map_err(|_| std::io::Error::other("media URL"))?;
    let mut objects = Vec::new();
    for (key, bytes) in [(&thumb_key, pixels.thumb), (&medium_key, pixels.medium)] {
        let result = async {
            let mut file = tokio::fs::File::from_std(tempfile::tempfile()?);
            file.write_all(&bytes).await?;
            file.seek(SeekFrom::Start(0)).await?;
            publish::publish(
                config.clone(),
                file,
                bytes.len() as u64,
                key.clone(),
                "image/jpeg",
            )
            .await
        }
        .await;
        match result {
            Ok(object) => objects.push(object),
            Err(e) => {
                discard(objects).await;
                return Err(e);
            }
        }
    }
    Ok((
        objects,
        thumb_url,
        Preview {
            hash: pixels.hash,
            medium_key,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frozen_black_preview() {
        let source = RgbImage::new(1600, 800);
        let thumb = fit(&source, 320);
        assert_eq!(thumb.dimensions(), (320, 160));
        assert_eq!(fit(&source, 1280).dimensions(), (1280, 640));
        assert_eq!(
            super::super::blurhash::encode(&thumb),
            "L00000fQfQfQfQfQfQfQfQfQfQfQ"
        );
        assert_eq!(fit(&RgbImage::new(1, 2), 320).dimensions(), (1, 2));
    }
}
