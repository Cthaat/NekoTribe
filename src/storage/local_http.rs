// HTTP 存储分发与本地文件读取服务模块：统一承载公开 `/storage/{*key}` 静态访问、
// 废弃旧路径（`/uploads`、`/upload`）的 410 提示、鉴权后的私密媒体读取（`read_private`）
// 以及内部视觉识别取图（`read_vision_image`）。
// 核心不变量：逐段防符号链接/重解析点穿透打开、严格屏蔽 `temp/` 与 `private/` 公开直访、
// S3 配置缺失时快速失败（fail-closed）不静默回退本地盘，并支持 RFC 字节范围流式输出（206/416）。

use super::local_policy::{normalize_local_key, parse_local_byte_range};
use crate::media::private_read::PrivateKey;
use axum::{
    body::Body,
    extract::{OriginalUri, Path, State},
    http::{header, HeaderMap, Method, Response, StatusCode},
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    fs::{self, File, Metadata},
    io,
    path::{Path as FsPath, PathBuf},
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

/// 存储运行时配置，决定请求走本地目录还是 S3 对象存储。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalStorageConfig {
    /// 本地文件系统存储根目录（默认 `./storage`）。
    pub root: PathBuf,
    /// 声明了 `STORAGE_TYPE=s3` 但 S3 必填项校验失败时置为 `true`，用于 fail-closed 返回 503。
    pub unsupported: bool,
    /// 已验证可用的 S3 客户端配置；为 `None` 时走本地存储或处于不可用状态。
    pub s3: Option<super::s3::S3Storage>,
}
impl LocalStorageConfig {
    /// 通过键值查询闭包（通常绑定环境变量）构造存储配置。
    /// 若显式配置 `STORAGE_TYPE=s3` 但凭据/端点不完整，不会静默降级到本地目录，而是标记 `unsupported = true`。
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Self {
        let value = |key: &str| {
            get(key)
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        };
        let use_s3 = value("STORAGE_TYPE").as_deref() == Some("s3");
        let s3 = use_s3
            .then(|| super::s3::S3Storage::from_lookup(&value))
            .flatten();
        Self {
            // 优先读取 `STORAGE_PATH`，兼容历史变量名 `STORAGE_ROOT_DIR`，缺省落到 `./storage`。
            root: value("STORAGE_PATH")
                .or_else(|| value("STORAGE_ROOT_DIR"))
                .unwrap_or_else(|| "./storage".into())
                .into(),
            unsupported: use_s3 && s3.is_none(),
            s3,
        }
    }
}

/// 构建公开存储 HTTP 路由：挂载 `/storage/{*key}` 的 GET/HEAD 读取，并将已下线的旧上传路径统一响应 410 Gone。
pub fn router(config: LocalStorageConfig) -> Router {
    Router::new()
        .route("/storage/{*key}", get(read).head(read))
        .route("/uploads/{*key}", get(retired_storage))
        .route("/upload/{*key}", get(retired_storage))
        .with_state(config)
}

/// 处理已退役的 `/uploads/*` 与 `/upload/*` 历史路径请求，返回 410 Gone 与禁止缓存头并指引迁移至 `/storage`。
async fn retired_storage(OriginalUri(uri): OriginalUri) -> impl IntoResponse {
    let requested = uri.path();
    let prefix = if requested.starts_with("/uploads/") {
        "/uploads"
    } else {
        "/upload"
    };
    (
        StatusCode::GONE,
        [(header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({
            "code": 410,
            "message": format!("Legacy {prefix} path removed. Public files are served from /storage."),
            "data": {"requested_path": requested, "storage_base": "/storage"},
            "meta": null
        })),
    )
}

/// 内置 64x64 兜底默认头像 PNG（Base64 编码），当存储中不存在 `default-avatar.png` 时直接合成响应。
const AVATAR: &str = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAA/UlEQVR42u2YOw4CMQxENyOuyg2oKai5AbejouQI9FCQOJOf8lyuVva8OJE/6fl6HyubjsUNAAAAAAAAAJa2UyO/t/vj68v1cm4RKNl7oV/pTTHUU33ODyMBMsV5GdRZvZ1B/dV7GagDFWdpSQIZAAAAAMLtjaUvIgPRs3S1pbYMFAkyNtXOK5QpyzsSmN/AX3H2gSY12k4vPFJSyAA49tkLucbCmvcdfMT27UgYQ5OoD7vVJOrDzjWP+lgITaU+EGibOtDt+EvDUYkBAGATgEbzVH24na5QtyQUBdKQbZQxhEZt1FzONWop63JbtVZZeKSkkAEAAAAAADCHfQBIWmGUrvIeKwAAAABJRU5ErkJggg==";

/// 构造无响应体的存储错误响应，供本模块及 `s3` 子模块复用。
pub(super) fn error(status: StatusCode) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(Body::empty())
        .unwrap()
}

/// 处理目标对象不存在的响应：对 `default-avatar.png` 返回内置 PNG 并附带长效不可变缓存，其余返回 404。
pub(super) fn missing(key: &str) -> Response<Body> {
    if key == "default-avatar.png" {
        let data = STANDARD.decode(AVATAR).expect("constant avatar");
        return Response::builder()
            .status(200)
            .header(header::CONTENT_TYPE, "image/png")
            .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
            .header(header::CONTENT_LENGTH, data.len())
            .body(Body::from(data))
            .unwrap();
    }
    error(StatusCode::NOT_FOUND)
}

/// 判断目录项元数据是否为符号链接或 Windows 重解析点（含 NTFS 联接点/挂载点），防止逃逸存储根目录。
pub(crate) fn link(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // `0x400` 对应 Win32 `FILE_ATTRIBUTE_REPARSE_POINT`，覆盖 symlink 之外的目录联接点等链接类型。
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

/// 在 `root` 下按 `/` 逐段安全解析并打开目标常规文件，防止符号链接穿透与目录越界。
/// 每一步均调用不跟随链接的 `symlink_metadata`，任一中间段非目录、尾段非普通文件或出现链接均统一伪装为 `NotFound`。
fn open_checked(root: &FsPath, key: &str) -> io::Result<File> {
    let mut current = root.to_path_buf();
    let parts: Vec<_> = key.split('/').collect();
    for (i, part) in parts.iter().enumerate() {
        current.push(part);
        let meta = fs::symlink_metadata(&current)?;
        if link(&meta)
            || (i + 1 < parts.len() && !meta.is_dir())
            || (i + 1 == parts.len() && !meta.is_file())
        {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
    }
    File::open(current)
}

/// 公开 `/storage/{*key}` 的 GET/HEAD 读取处理器。
/// 依次执行键规范化、敏感前缀屏蔽、S3 不可用/直传键门禁，最后分发至 S3 或本地流式读取。
async fn read(
    State(config): State<LocalStorageConfig>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    method: Method,
) -> Response<Body> {
    let head_only = method == Method::HEAD;
    let key = match normalize_local_key(&raw) {
        Ok(key) => key,
        Err(_) => return error(StatusCode::BAD_REQUEST),
    };
    // 禁止公开路由访问暂存目录（`temp/`）和受控私密目录（`private/`），统一返回 404 隐藏存在性。
    if key
        .split('/')
        .next()
        .is_some_and(|s| s.eq_ignore_ascii_case("temp") || s.eq_ignore_ascii_case("private"))
    {
        return error(StatusCode::NOT_FOUND);
    }
    // 当 S3 模式配置不完整时：受 S3 托管的业务路径（`posts/`、`avatars/`）返回 503，其余走 `missing` 以保留默认头像兜底。
    if config.unsupported {
        return if super::s3::managed(&key).is_some() {
            error(StatusCode::SERVICE_UNAVAILABLE)
        } else {
            missing(&key)
        };
    }
    // b13 分片直传对象仅存储在 S3 中，本地存储模式下遇到直传键直接返回 503。
    if crate::media::reconcile::direct_key(&key) && config.s3.is_none(){return error(StatusCode::SERVICE_UNAVAILABLE)}
    if let Some(s3) = config.s3 {
        return s3.read(&key, &headers, head_only).await;
    }
    read_local(config.root, &key, &headers, head_only).await
}

/// 供 `crate::media::private_read` 在数据库权限校验通过后调用的私密对象读取入口。
/// 依赖类型安全的 `PrivateKey` 保证键前缀已限定为受控私密范围（`private/chat/` 或 `private/post/`）。
pub(crate) async fn read_private(
    config: LocalStorageConfig,
    key: &PrivateKey,
    headers: &HeaderMap,
    head_only: bool,
) -> Response<Body> {
    // b13 直传私密对象必须由 S3 提供服务，未启用 S3 时拒绝访问。
    if crate::media::reconcile::direct_key(key.as_str()) && config.s3.is_none(){return error(StatusCode::SERVICE_UNAVAILABLE)}
    if let Some(s3) = config.s3 {
        return s3.read_private(key, headers, head_only).await;
    }
    read_local(config.root, key.as_str(), headers, head_only).await
}

/// 供内部视觉/AI 审核与识图流程按作用域读取原始图片内容（不处理 Range，始终返回完整主体）。
/// `scope == "post"` 时验证 `PrivateKey` 走私密读；`scope == "public"` 时拒绝默认头像及 `temp/`/`private/` 路径。
pub(crate) async fn read_vision_image(config: LocalStorageConfig, key: &str, scope: &str) -> Response<Body> {
    if crate::media::reconcile::direct_key(key) && config.s3.is_none(){return error(StatusCode::SERVICE_UNAVAILABLE)}
    if config.unsupported {
        return error(StatusCode::SERVICE_UNAVAILABLE);
    }
    let headers = HeaderMap::new();
    if scope == "post" {
        // 私密帖子图片需通过 `PrivateKey` 校验规范化及 `private/post/` 前缀。
        let Some(key) = PrivateKey::new(key, scope) else {
            return error(StatusCode::NOT_FOUND);
        };
        return read_private(config, &key, &headers, false).await;
    }
    let Ok(key) = normalize_local_key(key) else {
        return error(StatusCode::NOT_FOUND);
    };
    // 公开视觉读取仅允许 `"public"` 作用域，且排除合成的默认头像与内部/私密前缀。
    if scope != "public" || key == "default-avatar.png" || key.split('/').next().is_none_or(|part| {
        part.eq_ignore_ascii_case("temp") || part.eq_ignore_ascii_case("private")
    }) {
        return error(StatusCode::NOT_FOUND);
    }
    if let Some(s3) = config.s3 {
        return s3.read(&key, &headers, false).await;
    }
    read_local(config.root, &key, &headers, false).await
}

/// 从本地文件系统读取指定对象并构造带 Range、ETag、Last-Modified 与缓存头的流式 HTTP 响应。
async fn read_local(
    root: PathBuf,
    key: &str,
    headers: &HeaderMap,
    head_only: bool,
) -> Response<Body> {
    let name = key.to_owned();
    // 将同步逐段 `symlink_metadata` + `File::open` 放入阻塞线程池执行，避免阻塞 Tokio 异步工作线程。
    let file = match tokio::task::spawn_blocking(move || open_checked(&root, &name)).await {
        Ok(Ok(file)) => file,
        Ok(Err(e)) if e.kind() == io::ErrorKind::NotFound => return missing(key),
        _ => return error(StatusCode::INTERNAL_SERVER_ERROR),
    };
    // 基于已打开的文件描述符再次核对是否为常规文件并获取精确字节长度。
    let metadata = match file.metadata() {
        Ok(m) if m.is_file() => m,
        Ok(_) => return error(StatusCode::NOT_FOUND),
        Err(_) => return error(StatusCode::INTERNAL_SERVER_ERROR),
    };
    let size = metadata.len();
    // HEAD 请求忽略 Range 头（返回完整文件元信息）；非法非 UTF-8 Range 显式转为 `"invalid"` 以触发 416。
    let raw_range = match headers.get(header::RANGE).filter(|_| !head_only) {
        Some(v) => match v.to_str() {
            Ok(s) => s,
            Err(_) => "invalid",
        },
        None => "",
    };
    let range = match parse_local_byte_range(raw_range, size) {
        Ok(r) => r,
        Err(_) => {
            // Range 不可满足时按 RFC 9110 返回 416 及 `bytes */{size}` 告知客户端当前总长度。
            return Response::builder()
                .status(416)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .unwrap()
        }
    };
    let start = range.as_ref().map_or(0, |r| r.start);
    let length = range.as_ref().map_or(size, |r| r.end - r.start + 1);
    let mut file = tokio::fs::File::from_std(file);
    if start != 0 && file.seek(io::SeekFrom::Start(start)).await.is_err() {
        return error(StatusCode::INTERNAL_SERVER_ERROR);
    }
    // 按最大 64 KiB 分块流式读取精确 `length` 字节；若文件在传输期间被并发截断则抛出 `UnexpectedEof` 中止流。
    let stream = futures_util::stream::unfold((file, length), |(mut file, remaining)| async move {
        if remaining == 0 {
            return None;
        }
        let mut buf = vec![0u8; remaining.min(65536) as usize];
        match file.read(&mut buf).await {
            Ok(0) => Some((
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "file truncated",
                )),
                (file, 0),
            )),
            Ok(n) => {
                buf.truncate(n);
                Some((Ok(buf), (file, remaining - n as u64)))
            }
            Err(e) => Some((Err(e), (file, 0))),
        }
    });
    // 组装响应头：附加 `nosniff` 禁止浏览器嗅探 MIME，对静态资源设置 1 年不可变缓存。
    let mut builder = Response::builder()
        .status(if range.is_some() { 206 } else { 200 })
        .header(header::CONTENT_TYPE, mime(key))
        .header(header::CONTENT_LENGTH, length)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
        .header("x-content-type-options", "nosniff");
    if let Some(r) = range {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{size}", r.start, r.end),
        );
    }
    // 根据文件修改时间生成 RFC 7231 `Last-Modified` 及基于“大小-毫秒时间戳”的 `ETag`。
    if let Ok(modified) = metadata.modified() {
        let date: chrono::DateTime<chrono::Utc> = modified.into();
        builder = builder.header(
            header::LAST_MODIFIED,
            date.format("%a, %d %b %Y %H:%M:%S GMT").to_string(),
        );
        if let Ok(duration) = modified.duration_since(std::time::UNIX_EPOCH) {
            let millis = duration.as_secs_f64() * 1000.0;
            builder = builder.header(header::ETAG, format!("\"{size}-{millis}\""));
        }
    }
    builder
        .body(if head_only {
            Body::empty()
        } else {
            Body::from_stream(stream)
        })
        .unwrap()
}

/// 根据对象键的文件扩展名推断 HTTP `Content-Type`；未知扩展名统一回退为 `application/octet-stream`。
pub(super) fn mime(key: &str) -> &'static str {
    match FsPath::new(key)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "7z" => "application/x-7z-compressed",
        "avif" => "image/avif",
        "csv" => "text/csv",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "gif" => "image/gif",
        "gz" => "application/gzip",
        "jpeg" | "jpg" => "image/jpeg",
        "json" => "application/json",
        "md" => "text/markdown",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "odp" => "application/vnd.oasis.opendocument.presentation",
        "ods" => "application/vnd.oasis.opendocument.spreadsheet",
        "odt" => "application/vnd.oasis.opendocument.text",
        "oga" | "ogg" | "opus" | "spx" => "audio/ogg",
        "ogm" | "ogv" => "video/ogg",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "rar" => "application/vnd.rar",
        "rtf" => "application/rtf",
        "tar" => "application/x-tar",
        "tsv" => "text/tab-separated-values",
        "txt" => "text/plain",
        "wav" => "audio/wav",
        "webm" => "video/webm",
        "webp" => "image/webp",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xml" => "application/xml",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}
