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

pub(crate) fn enabled() -> bool {
    std::env::var("NEKOTRIBE_B13_MEDIA_MULTIPART").as_deref() == Ok("1")
}

pub struct Pixels {
    pub(super) thumb: Vec<u8>,
    pub(super) medium: Vec<u8>,
    pub hash: String,
}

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
fn jpeg(rgb: &RgbImage) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(&mut bytes, 85)
        .encode_image(rgb)
        .ok()?;
    Some(bytes)
}

fn decode(mut file: std::fs::File, format: ImageFormat) -> Option<Pixels> {
    file.seek(SeekFrom::Start(0)).ok()?;
    let reader = ImageReader::with_format(BufReader::new(file), format);
    let mut decoder = reader.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 40_000_000 {
        return None;
    }
    let orientation = decoder.orientation().ok()?;
    let mut img = DynamicImage::from_decoder(decoder).ok()?;
    img.apply_orientation(orientation);
    let rgba = img.into_rgba8();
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

#[derive(Clone, Debug)]
pub struct Preview {
    pub hash: String,
    pub medium_key: String,
}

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
fn url_prefix<'a>(url: &'a str, key: &str) -> Option<&'a str> {
    url.strip_suffix(key).filter(|prefix| prefix.ends_with('/') && !prefix.contains(['?', '#']))
}

pub(crate) fn public_row(row: &crate::db::row::DbRow) -> bool {
    use crate::auth::session_repository::row_text;
    // Before T19 there are only public rows. A present scope must be explicit.
    (!row.contains_key("ACCESS_SCOPE") || row_text(row, "ACCESS_SCOPE") == "public")
        && row_text(row, "STATUS") == "ready"
}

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
