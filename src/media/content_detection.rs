//! Prefix signature detection, before container-specific inspection.
//! An unrecognized prefix does not prove a file is safe.

// 基于文件魔数与容器结构的真实媒体类型探测器。
// 核心流程：先校验文件大小区间 `(0, 500 MiB]` 并读取前 4096 字节前缀；命中 ZIP 签名时转入
// `zip_detection` 做深度容器校验，命中 PNG 签名时做有界块扫描区分静态 PNG 与 APNG，其余交由
// `detect_prefix` 识别可执行文件及常见媒体格式。
// 关键不变量：所有基于文件句柄的探测操作在返回前都会把偏移量复位到 0，供下游继续安全读取。

use crate::storage::media_type_selection::DetectedType;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

/// Classify a request-owned file, withholding ZIP results until inspected.
/// 以默认模式探测请求拥有的临时文件类型（普通上传路径入口）。
pub async fn inspect_file(file: &mut tokio::fs::File) -> std::io::Result<Option<DetectedType>> {
    inspect(file,false).await
}

/// 对临时文件执行前缀与容器联合探测；`strict = true` 时启用更严格的 ZIP 容器校验（用于 S3 直传晋升）。
pub(super) async fn inspect(file:&mut tokio::fs::File,strict:bool)->std::io::Result<Option<DetectedType>>{
    use std::io::{Error, ErrorKind, SeekFrom};
    let size = file.metadata().await?.len();
    // 拒绝空文件及超过 500 MiB 平台上限的载荷，避免进入昂贵的容器解析。
    if size == 0 || size > 500 << 20 {
        return Err(Error::new(ErrorKind::InvalidData, "invalid media size"));
    }
    file.seek(SeekFrom::Start(0)).await?;
    let mut prefix = Vec::with_capacity(4096);
    (&mut *file).take(4096).read_to_end(&mut prefix).await?;
    file.seek(SeekFrom::Start(0)).await?;
    // 命中 ZIP 本地头、空归档 EOCD 或分卷魔数时，不能仅靠前缀放行，需在阻塞线程校验完整 ZIP 结构（区分 docx/odt/jar/zip）。
    if prefix.starts_with(b"PK\x03\x04")
        || prefix.starts_with(b"PK\x05\x06")
        || prefix.starts_with(b"PK\x07\x08")
    {
        let cloned = file.try_clone().await?.into_std().await;
        let result = tokio::task::spawn_blocking(move || if strict{super::zip_detection::inspect_container(cloned,true)}else{super::zip_detection::inspect(cloned)})
            .await
            .map_err(|_| Error::other("ZIP inspection failed"))?;
        // 克隆的文件句柄共享底层内核文件偏移，探测结束后显式归零。
        file.seek(SeekFrom::Start(0)).await?;
        return result.map(Some);
    }
    // 命中 PNG 魔数时逐块扫描头部，识别是否携带 `acTL` 动画控制块（APNG）。
    if prefix.starts_with(b"\x89PNG\r\n\x1a\n") {
        return inspect_png(file, size).await.map(Some);
    }
    Ok(detect_prefix(&prefix))
}

/// Inspect PNG chunk headers without loading the image; restore the file offset.
/// 在不解码整张图像的前提下扫描 PNG chunk 头以区分 `image/png` 与 `image/apng`，并保证返回前复位文件指针。
pub async fn inspect_png(file: &mut tokio::fs::File, size: u64) -> std::io::Result<DetectedType> {
    let result = inspect_png_inner(file, size).await;
    file.seek(std::io::SeekFrom::Start(0)).await?;
    result
}

/// 有界遍历 PNG 块头：在首个 `IDAT` 前发现 `acTL` 判定为 APNG，先见 `IDAT` 判定为普通 PNG。
async fn inspect_png_inner(file: &mut tokio::fs::File, size: u64) -> std::io::Result<DetectedType> {
    use std::io::{Error, ErrorKind, SeekFrom};
    let invalid = || Error::new(ErrorKind::InvalidData, "invalid PNG chunks");
    // 核对声明大小与真实文件长度一致，并校验最小签名长度与 500 MiB 上限。
    if size != file.metadata().await?.len() || size < 8 || size > 500 << 20 {
        return Err(invalid());
    }
    file.seek(SeekFrom::Start(0)).await?;
    let mut signature = [0; 8];
    file.read_exact(&mut signature).await?;
    if &signature != b"\x89PNG\r\n\x1a\n" {
        return Err(invalid());
    }
    let mut offset = 8u64;
    // 最多扫描 10,000 个块，防止恶意构造大量空块消耗 CPU/IO。
    for _ in 0..10_000 {
        if offset.checked_add(8).is_none_or(|end| end > size) {
            return Err(invalid());
        }
        file.seek(SeekFrom::Start(offset)).await?;
        let mut header = [0u8; 8];
        file.read_exact(&mut header).await?;
        let length = u32::from_be_bytes(header[..4].try_into().map_err(|_| invalid())?) as u64;
        // PNG 规范规定单个 chunk 长度不得超过 2^31 - 1。
        if length > 0x7fff_ffff {
            return Err(invalid());
        }
        // 每个块占用 4 字节长度 + 4 字节类型 + length 字节数据 + 4 字节 CRC（共 12 + length），严格防溢出与越界。
        let next = offset
            .checked_add(12)
            .and_then(|n| n.checked_add(length))
            .filter(|n| *n <= size)
            .ok_or_else(invalid)?;
        match &header[4..] {
            b"acTL" => {
                return Ok(DetectedType {
                    ext: "apng".into(),
                    mime: "image/apng".into(),
                })
            }
            b"IDAT" => {
                return Ok(DetectedType {
                    ext: "png".into(),
                    mime: "image/png".into(),
                })
            }
            _ => offset = next,
        }
    }
    Err(invalid())
}

/// 仅读取文件前 4096 字节执行轻量前缀魔数探测，并在返回前将偏移量复位到 0。
pub async fn inspect_prefix(file: &mut tokio::fs::File) -> std::io::Result<Option<DetectedType>> {
    file.seek(std::io::SeekFrom::Start(0)).await?;
    let mut prefix = Vec::with_capacity(4096);
    (&mut *file).take(4096).read_to_end(&mut prefix).await?;
    file.seek(std::io::SeekFrom::Start(0)).await?;
    Ok(detect_prefix(&prefix))
}

/// 对内存前缀字节执行魔数识别：显式标记 Windows PE / Linux ELF 可执行文件，其余委托 `infer` 识别。
pub fn detect_prefix(data: &[u8]) -> Option<DetectedType> {
    // 显式捕获 MZ / ELF 可执行头，确保下游媒体白名单能够立即拦截伪装成文本/媒体的可执行文件。
    if data.starts_with(b"MZ") {
        return Some(DetectedType {
            ext: "exe".into(),
            mime: "application/x-msdownload".into(),
        });
    }
    if data.starts_with(b"\x7fELF") {
        return Some(DetectedType {
            ext: "elf".into(),
            mime: "application/x-elf".into(),
        });
    }
    infer::get(data).map(|kind| DetectedType {
        ext: kind.extension().into(),
        // 将 `infer` 返回的非标准 `audio/x-wav` 归一化为系统统一的 `audio/wav`。
        mime: match kind.mime_type() {
            "audio/x-wav" => "audio/wav",
            mime => mime,
        }
        .into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn detects_png_chunks_after_prefix_and_restores_file_position() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use tokio::io::AsyncWriteExt;
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/media-container-samples.json"
        ))
        .unwrap();
        for case in fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| matches!(v["id"].as_str(), Some("large-png" | "large-apng")))
        {
            let data = STANDARD.decode(case["base64"].as_str().unwrap()).unwrap();
            let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
            file.write_all(&data).await.unwrap();
            file.flush().await.unwrap();
            let detected = inspect_file(&mut file).await.unwrap().unwrap();
            assert_eq!(detected.ext, case["expected"]["ext"].as_str().unwrap());
            assert_eq!(detected.mime, case["expected"]["mime"].as_str().unwrap());
            assert_eq!(file.stream_position().await.unwrap(), 0);
        }
    }

    #[tokio::test]
    async fn rejects_truncated_and_excessive_png_chunks() {
        use tokio::io::AsyncWriteExt;
        let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
        let data = b"\x89PNG\r\n\x1a\n\x7f\xff\xff\xfftEXt";
        file.write_all(data).await.unwrap();
        file.flush().await.unwrap();
        assert!(inspect_png(&mut file, data.len() as u64).await.is_err());
    }

    #[tokio::test]
    async fn detects_shared_zip_containers() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use tokio::io::AsyncWriteExt;
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/media-container-samples.json"
        ))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap().iter().filter(|v| {
            matches!(
                v["id"].as_str(),
                Some("large-zip" | "large-docx" | "large-odt" | "large-jar")
            )
        }) {
            let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
            file.write_all(&STANDARD.decode(case["base64"].as_str().unwrap()).unwrap())
                .await
                .unwrap();
            file.flush().await.unwrap();
            let result = inspect_file(&mut file).await.unwrap().unwrap();
            assert_eq!(
                result.ext,
                case["expected"]["ext"].as_str().unwrap(),
                "{}",
                case["id"]
            );
            assert_eq!(
                result.mime,
                case["expected"]["mime"].as_str().unwrap(),
                "{}",
                case["id"]
            );
            assert_eq!(file.stream_position().await.unwrap(), 0);
        }
    }

    #[tokio::test]
    async fn rejects_zip_with_mismatched_local_header() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use tokio::io::AsyncWriteExt;
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/media-container-samples.json"
        ))
        .unwrap();
        let case = fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["id"] == "large-docx")
            .unwrap();
        let mut data = STANDARD.decode(case["base64"].as_str().unwrap()).unwrap();
        data[30] ^= 1;
        let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
        file.write_all(&data).await.unwrap();
        file.flush().await.unwrap();
        assert!(inspect_file(&mut file).await.is_err());
    }

    #[tokio::test]
    async fn rejects_zip_with_mismatched_central_flags() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use tokio::io::AsyncWriteExt;
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/media-container-samples.json"
        ))
        .unwrap();
        let case = fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["id"] == "large-zip")
            .unwrap();
        let mut data = STANDARD.decode(case["base64"].as_str().unwrap()).unwrap();
        let central = data.windows(4).position(|b| b == b"PK\x01\x02").unwrap();
        data[central + 9] ^= 0x08; // UTF-8 flag in central directory only.
        let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
        file.write_all(&data).await.unwrap();
        file.flush().await.unwrap();
        assert!(inspect_file(&mut file).await.is_err());
    }

    #[tokio::test]
    async fn rejects_invalid_central_directory_fields() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use tokio::io::AsyncWriteExt;
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/media-container-samples.json"
        ))
        .unwrap();
        let case = fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["id"] == "large-zip")
            .unwrap();
        let original = STANDARD.decode(case["base64"].as_str().unwrap()).unwrap();
        let central = original
            .windows(4)
            .position(|b| b == b"PK\x01\x02")
            .unwrap();
        let end = original
            .windows(4)
            .rposition(|b| b == b"PK\x05\x06")
            .unwrap();
        for (offset, value) in [
            (central + 16, 0xff),
            (central + 34, 1),
            (end + 14, 0xff),
            (end + 8, 0xff),
        ] {
            let mut data = original.clone();
            data[offset] ^= value;
            let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
            file.write_all(&data).await.unwrap();
            file.flush().await.unwrap();
            assert!(
                inspect_file(&mut file).await.is_err(),
                "changed byte {offset}"
            );
        }
    }

    #[tokio::test]
    async fn inspects_streamed_upload_without_consuming_its_file() {
        use axum::body::Body;
        use tokio::io::AsyncReadExt;
        let mut body = b"--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"fake.txt\"\r\nContent-Type: text/plain\r\n\r\n".to_vec();
        let png =
            hex::decode("89504e470d0a1a0a0000000d4948445200000001000000010806000000").unwrap();
        body.extend_from_slice(&png);
        body.extend_from_slice(b"\r\n--x--\r\n");
        let mut upload = crate::media::multipart::parse(Body::from(body), "x", Default::default())
            .await
            .unwrap();
        let detected = inspect_prefix(&mut upload.file).await.unwrap().unwrap();
        assert_eq!(detected.mime, "image/png");
        let mut remaining = Vec::new();
        upload.file.read_to_end(&mut remaining).await.unwrap();
        assert_eq!(remaining, png);
    }

    #[test]
    fn shared_simple_signature_vectors() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../contracts/scenarios/media-content-signatures.json"
        ))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let id = case["id"].as_str().unwrap();
            if matches!(id, "apng" | "zip" | "docx") {
                continue;
            }
            let actual = detect_prefix(&hex::decode(case["hex"].as_str().unwrap()).unwrap());
            let expected = &case["expected"];
            if expected.is_null() {
                assert!(actual.is_none(), "{id}");
                continue;
            }
            let actual = actual.unwrap_or_else(|| panic!("{id}"));
            assert_eq!(actual.ext, expected["ext"].as_str().unwrap(), "{id}");
            assert_eq!(actual.mime, expected["mime"].as_str().unwrap(), "{id}");
        }
    }

    #[test]
    fn detects_common_real_content_and_rejects_unsupported_executable() {
        let png =
            hex::decode("89504e470d0a1a0a0000000d4948445200000001000000010806000000").unwrap();
        let png_type = detect_prefix(&png).unwrap();
        assert_eq!(
            (png_type.ext.as_str(), png_type.mime.as_str()),
            ("png", "image/png")
        );
        let exe = hex::decode("4d5a90000300000004000000ffff0000").unwrap();
        let exe_type = detect_prefix(&exe).unwrap();
        assert_eq!(
            (exe_type.ext.as_str(), exe_type.mime.as_str()),
            ("exe", "application/x-msdownload")
        );
        let selected = crate::storage::media_type_selection::select_media_file_type(
            "safe.txt",
            "text/plain",
            Some(&exe_type),
        );
        assert!(!selected.supported);
        assert!(detect_prefix(b"plain text").is_none());
    }
}
