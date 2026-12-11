use super::{
    completion_store::{Receipt, Session},
    direct_upload::{bad, conflict, down, PART},
    preview,
    upload_transaction::MediaUpload,
};
use crate::{
    auth::storage_urls::StorageUrlPolicy,
    httpx::errors::ApiError,
    storage::{
        media_type_selection::select_media_file_type,
        s3::{multipart::xml, S3Storage},
    },
};
use reqwest::{Body, Method, Response};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::SeekFrom};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};

fn escaped(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
fn upload_id(s: &Session) -> [(&'static str, String); 1] {
    [("uploadId", s.provider.clone())]
}
async fn object(
    s3: &S3Storage,
    s: &Session,
    key: &str,
    method: Method,
) -> Result<Response, ApiError> {
    s3.signed_object(
        &s.ns,
        method,
        key,
        &[],
        BTreeMap::new(),
        hex::encode(Sha256::digest([])),
        None,
    )
    .await
    .map_err(|_| down())
}
async fn assemble(s3: &S3Storage, s: &Session, receipt: &Receipt) -> Result<(), ApiError> {
    let q = upload_id(s);
    let list = s3
        .control(&s.ns, Method::GET, &q, None)
        .await
        .map_err(|_| down())?;
    // A prior CompleteMultipartUpload may have consumed the provider ID while our Oracle lease survived.
    if list.status() == 404 && s.recovering {
        return Ok(());
    }
    let list = xml(list, "ListPartsResult").await.map_err(|_| down())?;
    if list.field("IsTruncated").map_err(|_| down())? != "false" {
        return Err(conflict());
    }
    let parts = list
        .children
        .iter()
        .filter(|e| e.name == "Part")
        .collect::<Vec<_>>();
    if parts.len() != receipt.parts.len() {
        return Err(conflict());
    }
    let mut body =
        String::from("<CompleteMultipartUpload xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">");
    for (part, want) in parts.into_iter().zip(&receipt.parts) {
        let n = want.part_number;
        let size = (s.size - (n - 1) * PART).min(PART);
        if part
            .field("PartNumber")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            != Some(n)
            || part.field("Size").ok().and_then(|v| v.parse::<u64>().ok()) != Some(size)
            || part.field("ETag").ok() != Some(want.etag.as_str())
        {
            return Err(conflict());
        }
        body.push_str(&format!(
            "<Part><PartNumber>{n}</PartNumber><ETag>{}</ETag></Part>",
            escaped(&want.etag)
        ));
    }
    body.push_str("</CompleteMultipartUpload>");
    let result = s3
        .control(&s.ns, Method::POST, &q, Some(body))
        .await
        .map_err(|_| down())?;
    let status = result.status();
    let mut result = result;
    let mut bytes = Vec::new();
    while let Some(chunk) = result.chunk().await.map_err(|_| down())? {
        if chunk.len() > 262144 - bytes.len() {
            return Err(down());
        }
        bytes.extend(chunk);
    }
    if let Ok(error) = crate::storage::s3::xml::parse(&bytes, "Error") {
        return Err(match error.field("Code").unwrap_or("") {
            "InvalidPart" | "InvalidPartOrder" | "EntityTooSmall" => conflict(),
            _ => down(),
        });
    }
    if !status.is_success() {
        return Err(down());
    }
    let completed = crate::storage::s3::xml::parse(&bytes, "CompleteMultipartUploadResult")
        .map_err(|_| down())?;
    if completed.field("Key").ok() != Some(s.ns.stage.as_str()) {
        return Err(down());
    }
    Ok(())
}

async fn file() -> Result<File, ApiError> {
    Ok(File::from_std(tempfile::tempfile().map_err(|_| down())?))
}
async fn download(
    mut r: Response,
    limit: u64,
    content_error: bool,
) -> Result<(File, u64, String), ApiError> {
    if r.status() != 200 {
        return Err(down());
    }
    let mut out = file().await?;
    let mut hash = Sha256::new();
    let mut size = 0;
    while let Some(bytes) = r.chunk().await.map_err(|_| down())? {
        size += bytes.len() as u64;
        if size > limit {
            return Err(if content_error { bad() } else { down() });
        }
        out.write_all(&bytes).await.map_err(|_| down())?;
        hash.update(&bytes);
    }
    out.seek(SeekFrom::Start(0)).await.map_err(|_| down())?;
    Ok((out, size, hex::encode(hash.finalize())))
}
async fn promote(
    s3: &S3Storage,
    s: &Session,
    role: &str,
    key: &str,
    mut bytes: File,
    len: u64,
    hash: &str,
    mime: &str,
    dimensions: Option<(usize, usize)>,
) -> Result<(), ApiError> {
    let mut headers = BTreeMap::from([
        ("content-type".to_owned(), mime.into()),
        ("content-length".into(), len.to_string()),
        ("if-none-match".into(), "*".into()),
        ("x-amz-meta-b13-upload-id".into(), s.id.clone()),
        ("x-amz-meta-b13-source-sha256".into(), s.digest.clone()),
        ("x-amz-meta-b13-role".into(), role.into()),
        ("x-amz-meta-b13-object-sha256".into(), hash.into()),
    ]);
    if !s.ns.public {
        headers.insert("cache-control".into(), "private, no-store".into());
    }
    if dimensions.is_some() {
        headers.insert("x-amz-meta-b13-transform".into(), "jpeg-v1".into());
    }
    bytes.seek(SeekFrom::Start(0)).await.map_err(|_| down())?;
    let body = Body::from(bytes);
    let r = s3
        .signed_object(
            &s.ns,
            Method::PUT,
            key,
            &[],
            headers,
            hash.to_string(),
            Some(body),
        )
        .await
        .map_err(|_| down())?;
    if r.status().is_success() {
        return Ok(());
    }
    if r.status() != 412 {
        return Err(down());
    }
    let r = object(s3, s, key, Method::GET).await?;
    let header = |k: &str| r.headers().get(k).and_then(|v| v.to_str().ok());
    if header("x-amz-meta-b13-upload-id") != Some(&s.id)
        || header("x-amz-meta-b13-source-sha256") != Some(&s.digest)
        || header("x-amz-meta-b13-role") != Some(role)
        || header("content-type") != Some(mime)
        || (dimensions.is_some() && header("x-amz-meta-b13-transform") != Some("jpeg-v1"))
    {
        return Err(down());
    }
    let recorded = header("x-amz-meta-b13-object-sha256")
        .ok_or_else(down)?
        .to_string();
    let limit = if dimensions.is_some() { 16 << 20 } else { len };
    let (mut file, actual, digest) = download(r, limit, false).await?;
    if digest != recorded {
        return Err(down());
    }
    if let Some((w, h)) = dimensions {
        let mut data = Vec::new();
        file.read_to_end(&mut data).await.map_err(|_| down())?;
        let ok = tokio::task::spawn_blocking(move || {
            imagesize::blob_size(&data).is_ok_and(|d| d.width == w && d.height == h)
                && image::load_from_memory_with_format(&data, image::ImageFormat::Jpeg).is_ok()
        })
        .await
        .map_err(|_| down())?;
        if !ok {
            return Err(down());
        }
    } else if digest != hash || actual != len {
        return Err(down());
    }
    Ok(())
}
pub(crate) async fn validate(
    s3: &S3Storage,
    s: &Session,
    receipt: &Receipt,
    policy: &StorageUrlPolicy,
) -> Result<MediaUpload, ApiError> {
    assemble(s3, s, receipt).await?;
    let mut source = object(s3, s, &s.ns.stage, Method::GET).await?;
    let from_final = source.status() == 404 && s.recovering;
    if from_final {
        source = object(s3, s, &s.ns.original, Method::GET).await?;
        for (key, value) in [
            ("x-amz-meta-b13-upload-id", s.id.as_str()),
            ("x-amz-meta-b13-source-sha256", s.digest.as_str()),
            ("x-amz-meta-b13-object-sha256", s.digest.as_str()),
            ("x-amz-meta-b13-role", "original"),
        ] {
            if source.headers().get(key).and_then(|v| v.to_str().ok()) != Some(value) {
                return Err(down());
            }
        }
    }
    let invalid = || if from_final { down() } else { bad() };
    let stored_mime = source.headers().get("content-type").and_then(|h| h.to_str().ok()).map(str::to_owned);
    let (mut bytes, len, hash) = download(source, s.size, !from_final).await?;
    if len != s.size || hash != s.digest {
        return Err(if from_final { down() } else { bad() });
    }
    let detected = super::content_detection::inspect(&mut bytes, true)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::InvalidData
            | std::io::ErrorKind::UnexpectedEof
            | std::io::ErrorKind::Unsupported => invalid(),
            _ => down(),
        })?
        .ok_or_else(invalid)?;
    let selected = select_media_file_type("", "", Some(&detected));
    if !selected.supported || detected.mime.is_empty() {
        return Err(invalid());
    }
    if from_final && stored_mime.as_deref() != Some(selected.mime_type.as_str()) {
        return Err(down());
    }
    verify_container(&mut bytes, &selected.mime_type, len).await.map_err(|err| if from_final { down() } else { err })?;
    let mut asset = s.upload(selected.mime_type, selected.media_type, policy)?;
    if matches!(asset.media_type.as_str(), "image" | "gif") {
        if let Some((w, h)) = super::upload::image_dimensions(&mut bytes).await {
            asset.width = Some(w);
            asset.height = Some(h);
        }
    }
    let rendered = if s.ns.public {
        preview::render(&mut bytes, &asset.mime_type)
            .await
            .map_err(|_| down())?
    } else {
        None
    };
    promote(
        s3,
        s,
        "original",
        &s.ns.original,
        bytes,
        len,
        &hash,
        &asset.mime_type,
        None,
    )
    .await?;
    if let Some(p) = rendered {
        let (thumb, medium) = preview::variant_keys(&s.ns.original);
        for (role, key, data) in [("thumb", &thumb, p.thumb), ("medium", &medium, p.medium)] {
            let dims = imagesize::blob_size(&data).map_err(|_| down())?;
            let digest = hex::encode(Sha256::digest(&data));
            let mut f = file().await?;
            f.write_all(&data).await.map_err(|_| down())?;
            promote(
                s3,
                s,
                role,
                key,
                f,
                data.len() as u64,
                &digest,
                "image/jpeg",
                Some((dims.width, dims.height)),
            )
            .await?;
        }
        asset.thumbnail_url = Some(
            policy
                .normalize_avatar(&format!("/storage/{thumb}"))
                .map_err(|_| down())?,
        );
        asset.preview = Some(preview::Preview {
            hash: p.hash,
            medium_key: medium,
        });
    }
    Ok(asset)
}

// PNG and APNG use the shared bounded chunk classifier in content_detection.
async fn verify_container(file: &mut File, mime: &str, size: u64) -> Result<(), ApiError> {
    if mime == "image/jpeg" {
        if size < 4 {
            return Err(bad());
        }
        file.seek(SeekFrom::End(-2)).await.map_err(|_| down())?;
        let mut end = [0u8; 2];
        file.read_exact(&mut end).await.map_err(|_| down())?;
        if end != [0xff, 0xd9] || super::upload::image_dimensions(file).await.is_none() {
            return Err(bad());
        }
    }
    file.seek(SeekFrom::Start(0)).await.map_err(|_| down())?;
    Ok(())
}
