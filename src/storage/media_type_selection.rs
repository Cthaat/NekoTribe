// 媒体文件类型判定与 MIME 路由模块：综合魔数嗅探结果、客户端声明的 Content-Type 及文件名后缀，
// 计算最终落盘扩展名、规范化 MIME 类型、业务媒体分类（`gif`/`image`/`video`/`audio`/`file`）以及白名单准入标记。
// 优先信任服务端内容检测结果以防止 MIME 伪造，并在客户端上传 `application/octet-stream` 时基于扩展名兜底识别文档/压缩包。

use serde::{Deserialize, Serialize};
use std::path::Path;

// Content detection is a separate component; this only applies its result.

/// 上游内容嗅探组件产出的魔数检测结果。
#[derive(Debug, Clone, Deserialize)]
pub struct DetectedType {
    /// 检测得到的扩展名（不含前导点，例如 `"png"`）。
    pub ext: String,
    /// 检测得到的原始 MIME 类型字符串。
    pub mime: String,
}

/// 综合裁决后的最终媒体类型元数据，用于上传校验、数据库落库及跨层 JSON 契约序列化。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedType {
    /// 带前导点的小写扩展名（无法识别时回退为 `".bin"`）。
    pub extension: String,
    /// 去除参数并小写化后的最终 MIME 类型。
    pub mime_type: String,
    /// 面向展示与存储路由的粗粒度媒体类别（`gif` / `image` / `video` / `audio` / `file`）。
    pub media_type: String,
    /// 最终 MIME 类型是否位于系统允许上传的安全白名单内。
    pub supported: bool,
}

/// 剥离 MIME 参数（如 `; charset=utf-8`）、裁剪空白并转为小写，确保白名单与分类匹配一致。
fn normalize_mime(value: &str) -> String {
    crate::auth::login::js_trim(value.split(';').next().unwrap_or("")).to_lowercase()
}

/// 基于带点小写扩展名提供文本、办公文档与常见压缩包的兜底 MIME 映射。
/// 仅在内容嗅探未命中且客户端未提供具体类型（或上报 `application/octet-stream`）时启用。
fn fallback(extension: &str) -> &'static str {
    match extension {
        ".7z" => "application/x-7z-compressed",
        ".csv" => "text/csv",
        ".doc" => "application/msword",
        ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".gz" => "application/gzip",
        ".json" => "application/json",
        ".md" => "text/markdown",
        ".odp" => "application/vnd.oasis.opendocument.presentation",
        ".ods" => "application/vnd.oasis.opendocument.spreadsheet",
        ".odt" => "application/vnd.oasis.opendocument.text",
        ".pdf" => "application/pdf",
        ".ppt" => "application/vnd.ms-powerpoint",
        ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".rar" => "application/vnd.rar",
        ".rtf" => "application/rtf",
        ".tar" => "application/x-tar",
        ".tsv" => "text/tab-separated-values",
        ".txt" => "text/plain",
        ".xls" => "application/vnd.ms-excel",
        ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".xml" => "application/xml",
        ".zip" => "application/zip",
        _ => "",
    }
}

/// 检查最终 MIME 类型是否在允许上传的白名单内。
/// 显式排除 HTML/SVG/JS 等可执行 Web 内容类型以降低 XSS 风险。
fn supported(mime: &str) -> bool {
    matches!(
        mime,
        "image/avif"
            | "image/gif"
            | "image/jpeg"
            | "image/png"
            | "image/webp"
            | "audio/mpeg"
            | "audio/ogg"
            | "audio/wav"
            | "video/mp4"
            | "video/ogg"
            | "video/webm"
            | "application/json"
            | "application/msword"
            | "application/pdf"
            | "application/rtf"
            | "application/vnd.ms-excel"
            | "application/vnd.ms-powerpoint"
            | "application/vnd.oasis.opendocument.presentation"
            | "application/vnd.oasis.opendocument.spreadsheet"
            | "application/vnd.oasis.opendocument.text"
            | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            | "application/xml"
            | "text/csv"
            | "text/markdown"
            | "text/plain"
            | "text/tab-separated-values"
            | "text/xml"
            | "application/gzip"
            | "application/vnd.rar"
            | "application/x-7z-compressed"
            | "application/x-rar-compressed"
            | "application/x-tar"
            | "application/zip"
    )
}

/// 根据原始文件名 `name`、客户端上传头 `uploaded` 以及可选魔数检测结果 `detected`，
/// 决策文件的最终扩展名、MIME 类型、媒体类别和白名单支持状态。
pub fn select_media_file_type(
    name: &str,
    uploaded: &str,
    detected: Option<&DetectedType>,
) -> SelectedType {
    // 扩展名优先级：魔数嗅探结果 > 原始文件名后缀 > 缺省 `.bin`。
    let extension = detected
        .filter(|d| !d.ext.is_empty())
        .map(|d| format!(".{}", d.ext.to_lowercase()))
        .unwrap_or_else(|| {
            Path::new(name)
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| format!(".{}", e.to_lowercase()))
                .unwrap_or_else(|| ".bin".into())
        });
    let uploaded = normalize_mime(uploaded);
    let detected = detected
        .map(|d| normalize_mime(&d.mime))
        .unwrap_or_default();
    let fallback = fallback(&extension);
    // MIME 裁决优先级：
    // 1. 魔数嗅探 MIME（可信度最高，覆盖伪造的上传 Content-Type）；
    // 2. 若客户端仅上报通用 `application/octet-stream` 且扩展名有已知映射，则提升为兜底 MIME；
    // 3. 其余非空客户端 MIME；
    // 4. 最后回退至扩展名映射（未知时为空串，`supported` 将判定为 false）。
    let mime = if !detected.is_empty() {
        detected
    } else if uploaded == "application/octet-stream" && !fallback.is_empty() {
        fallback.into()
    } else if !uploaded.is_empty() {
        uploaded
    } else {
        fallback.into()
    };
    // 将 MIME 归类为前端渲染与存储目录路由使用的媒体类型：GIF 单独区分，常见静态光栅图归为 `image`。
    let media_type = if mime == "image/gif" {
        "gif"
    } else if matches!(
        mime.as_str(),
        "image/avif" | "image/jpeg" | "image/png" | "image/webp"
    ) {
        "image"
    } else if mime.starts_with("video/") {
        "video"
    } else if mime.starts_with("audio/") {
        "audio"
    } else {
        "file"
    };
    SelectedType {
        extension,
        media_type: media_type.into(),
        supported: supported(&mime),
        mime_type: mime,
    }
}
