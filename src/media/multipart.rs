//! Bounded streaming multipart parser; the caller authenticates before invoking it.
// 有界流式 multipart/form-data 解析器：供公开上传、私有上传与自定义别名表单接口共用。
// 解析期间流式将文件写入临时磁盘文件以控制内存占用，同时严格校验单文件/总文件/表单字段字节数、
// 数量上限及整条流体积，并按作用域策略解析 `access_scope` 与首选文件字段。
use super::upload_transaction::PrivateScope;
use axum::body::Body;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

/// multipart 请求体的各项安全配额上限（单文件字节、总文件字节、非文件字段字节、文件数与字段数）。
#[derive(Clone, Copy)]
pub struct Limits {
    pub file_bytes: u64,
    pub total_file_bytes: u64,
    pub field_bytes: u64,
    pub files: usize,
    pub fields: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            file_bytes: 500 << 20,
            total_file_bytes: 500 << 20,
            field_bytes: 20 << 20,
            files: 1000,
            fields: 1000,
        }
    }
}

/// multipart 流式解析错误：区分格式/限额非法、访问作用域无效、缺少文件与本地暂存 I/O 失败。
#[derive(Debug)]
pub enum ParseError {
    Invalid,
    InvalidAccessScope,
    NoFile,
    Storage,
}

/// 解析完成后选中的单个上传媒体，携带已重置到开头的临时文件句柄、元数据及解析后的私有作用域。
pub struct SelectedMedia {
    pub file: tokio::fs::File,
    pub(crate) temp_path: Option<tempfile::TempPath>,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub alt_text: String,
    pub description: String,
    pub private_scope: Option<PrivateScope>,
}

/// 流式解析期间暂存的单个文件分片及其磁盘句柄。
struct PartFile {
    file: tokio::fs::File,
    temp_path: Option<tempfile::TempPath>,
    name: String,
    mime: String,
    size: u64,
}

/// 创建跨平台临时暂存文件：Windows 下保留 `TempPath` 维持路径生命周期，Unix 下使用匿名 unlinked 临时文件。
fn create_staged_file() -> std::io::Result<(std::fs::File, Option<tempfile::TempPath>)> {
    #[cfg(windows)]
    {
        let (file, path) = tempfile::NamedTempFile::new()?.into_parts();
        Ok((file, Some(path)))
    }
    #[cfg(not(windows))]
    {
        Ok((tempfile::tempfile()?, None))
    }
}

/// `access_scope` 表单字段的校验策略：忽略、可选（默认公开）或强制必须为私有作用域。
#[derive(Clone, Copy)]
enum ScopePolicy {
    Ignore,
    Optional,
    RequiredPrivate,
}

/// 解析标准媒体上传表单：优先选取 `file`、备选 `media`，允许可选 `access_scope`。
pub async fn parse(
    body: Body,
    boundary: &str,
    limits: Limits,
) -> Result<SelectedMedia, ParseError> {
    parse_fields(body, boundary, limits, "media", ScopePolicy::Optional).await
}

/// 解析私有媒体上传表单：优先选取 `file`、备选 `media`，强制要求合法私有 `access_scope`（`chat`/`post`）。
pub(crate) async fn parse_private(
    body: Body,
    boundary: &str,
    limits: Limits,
) -> Result<SelectedMedia, ParseError> {
    parse_fields(body, boundary, limits, "media", ScopePolicy::RequiredPrivate).await
}

/// 解析指定备选文件字段名的上传表单（如头像/封面接口），忽略 `access_scope`。
pub(crate) async fn parse_with_alias(
    body: Body,
    boundary: &str,
    limits: Limits,
    alias: &str,
) -> Result<SelectedMedia, ParseError> {
    parse_fields(body, boundary, limits, alias, ScopePolicy::Ignore).await
}

/// 流式遍历所有 multipart 字段并执行配额、落盘、字段优先级与作用域校验。
async fn parse_fields(
    body: Body,
    boundary: &str,
    limits: Limits,
    alias: &str,
    scope_policy: ScopePolicy,
) -> Result<SelectedMedia, ParseError> {
    if boundary.is_empty()
        || limits.file_bytes == 0
        || limits.total_file_bytes == 0
        || limits.field_bytes == 0
        || limits.files == 0
        || limits.fields == 0
    {
        return Err(ParseError::Invalid);
    }
    // Bound multipart headers and framing as well as file and field contents.
    let body_limit = limits
        .total_file_bytes
        .checked_add(limits.field_bytes)
        .and_then(|n| n.checked_add(10 << 20))
        .ok_or(ParseError::Invalid)?;
    let constraints =
        multer::Constraints::new().size_limit(multer::SizeLimit::new().whole_stream(body_limit));
    let mut multipart = multer::Multipart::with_constraints(
        body.into_data_stream(),
        boundary.to_owned(),
        constraints,
    );
    let (mut primary, mut alternate) = (None, None);
    let (mut files, mut fields, mut total_files, mut total_fields) = (0usize, 0usize, 0u64, 0u64);
    let (mut alt_text, mut description, mut access_scope) = (None, None, None);
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| ParseError::Invalid)?
    {
        let field_name = field.name().ok_or(ParseError::Invalid)?.to_owned();
        let filename = field.file_name().map(str::to_owned);
        if let Some(name) = filename {
            files += 1;
            if files > limits.files {
                return Err(ParseError::Invalid);
            }
            let mime = field
                .content_type()
                .map(ToString::to_string)
                .unwrap_or_default();
            let (temp, temp_path) = tokio::task::spawn_blocking(create_staged_file)
                .await
                .map_err(|_| ParseError::Storage)?
                .map_err(|_| ParseError::Storage)?;
            let mut file = tokio::fs::File::from_std(temp);
            let mut size = 0u64;
            while let Some(chunk) = field.chunk().await.map_err(|_| ParseError::Invalid)? {
                size = size
                    .checked_add(chunk.len() as u64)
                    .ok_or(ParseError::Invalid)?;
                total_files = total_files
                    .checked_add(chunk.len() as u64)
                    .ok_or(ParseError::Invalid)?;
                if size > limits.file_bytes || total_files > limits.total_file_bytes {
                    return Err(ParseError::Invalid);
                }
                file.write_all(&chunk)
                    .await
                    .map_err(|_| ParseError::Storage)?;
            }
            if size == 0 {
                return Err(ParseError::Invalid);
            }
            file.flush().await.map_err(|_| ParseError::Storage)?;
            let item = PartFile {
                file,
                temp_path,
                name,
                mime,
                size,
            };
            // 仅保留首个 "file" 字段为主选、首个 alias 字段为备选；其余多余文件在校验配额后自动丢弃释放。
            if field_name == "file" && primary.is_none() {
                primary = Some(item);
            } else if field_name == alias && alternate.is_none() {
                alternate = Some(item);
            }
        } else {
            fields += 1;
            if fields > limits.fields {
                return Err(ParseError::Invalid);
            }
            // 同名文本字段仅采纳首次出现的值，但仍需流式消费并计入总字段字节配额，防止超大隐藏字段绕过限制。
            let target = match field_name.as_str() {
                "alt_text" if alt_text.is_none() => Some(&mut alt_text),
                "description" if description.is_none() => Some(&mut description),
                "access_scope"
                    if !matches!(scope_policy, ScopePolicy::Ignore) && access_scope.is_none() =>
                {
                    Some(&mut access_scope)
                }
                _ => None,
            };
            let mut value = Vec::new();
            while let Some(chunk) = field.chunk().await.map_err(|_| ParseError::Invalid)? {
                total_fields = total_fields
                    .checked_add(chunk.len() as u64)
                    .ok_or(ParseError::Invalid)?;
                if total_fields > limits.field_bytes {
                    return Err(ParseError::Invalid);
                }
                if target.is_some() {
                    value.extend_from_slice(&chunk);
                }
            }
            if let Some(target) = target {
                *target = Some(String::from_utf8_lossy(&value).into_owned());
            }
        }
    }
    // 按作用域策略映射私有范围：RequiredPrivate 下缺省或 "public" 均视为非法作用域。
    let private_scope = match access_scope.as_deref() {
        None | Some("public") if !matches!(scope_policy, ScopePolicy::RequiredPrivate) => None,
        Some("chat") => Some(PrivateScope::Chat),
        Some("post") => Some(PrivateScope::Post),
        _ => return Err(ParseError::InvalidAccessScope),
    };
    // 优先返回主选文件，否则退回备选字段，并将文件读指针复位到开头供后续嗅探与发布读取。
    let mut selected = primary.or(alternate).ok_or(ParseError::NoFile)?;
    selected
        .file
        .seek(std::io::SeekFrom::Start(0))
        .await
        .map_err(|_| ParseError::Storage)?;
    Ok(SelectedMedia {
        file: selected.file,
        temp_path: selected.temp_path,
        name: selected.name,
        mime: selected.mime,
        size: selected.size,
        alt_text: alt_text.unwrap_or_default(),
        description: description.unwrap_or_default(),
        private_scope,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tokio::io::AsyncReadExt;

    fn fixture() -> Body {
        Body::from(concat!(
            "--boundary\r\nContent-Disposition: form-data; name=\"media\"; filename=\"alternate.txt\"\r\nContent-Type: text/plain\r\n\r\nalt\r\n",
            "--boundary\r\nContent-Disposition: form-data; name=\"alt_text\"\r\n\r\nfirst\r\n",
            "--boundary\r\nContent-Disposition: form-data; name=\"alt_text\"\r\n\r\nsecond\r\n",
            "--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"primary.txt\"\r\nContent-Type: text/plain\r\n\r\nhello\r\n",
            "--boundary--\r\n"
        ))
    }

    #[tokio::test]
    async fn selects_primary_file_and_first_field_with_streamed_bytes() {
        let mut result = parse(fixture(), "boundary", Limits::default())
            .await
            .unwrap();
        assert_eq!(result.name, "primary.txt");
        assert_eq!(result.mime, "text/plain");
        assert_eq!(result.alt_text, "first");
        assert_eq!(result.size, 5);
        let mut data = Vec::new();
        result.file.read_to_end(&mut data).await.unwrap();
        assert_eq!(data, b"hello");
    }

    #[tokio::test]
    async fn rejects_oversized_and_truncated_requests() {
        let limits = Limits {
            file_bytes: 4,
            ..Limits::default()
        };
        assert!(matches!(
            parse(fixture(), "boundary", limits).await,
            Err(ParseError::Invalid)
        ));
        let limits = Limits {
            total_file_bytes: 7,
            ..Limits::default()
        };
        assert!(matches!(
            parse(fixture(), "boundary", limits).await,
            Err(ParseError::Invalid)
        ));
        let limits = Limits {
            field_bytes: 10,
            ..Limits::default()
        };
        assert!(matches!(
            parse(fixture(), "boundary", limits).await,
            Err(ParseError::Invalid)
        ));
        let body = Body::from("--boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a\"\r\n\r\nabc");
        assert!(matches!(
            parse(body, "boundary", Limits::default()).await,
            Err(ParseError::Invalid)
        ));
        let body = Body::from("--boundary--\r\n");
        assert!(matches!(
            parse(body, "boundary", Limits::default()).await,
            Err(ParseError::NoFile)
        ));
    }

    #[tokio::test]
    async fn selects_alternate_and_rejects_excess_part_counts() {
        let body = || {
            Body::from(concat!(
            "--boundary\r\nContent-Disposition: form-data; name=\"media\"; filename=\"a.txt\"\r\n\r\na\r\n",
            "--boundary\r\nContent-Disposition: form-data; name=\"media\"; filename=\"b.txt\"\r\n\r\nb\r\n",
            "--boundary--\r\n"
        ))
        };
        let selected = parse(body(), "boundary", Limits::default()).await.unwrap();
        assert_eq!(selected.name, "a.txt");
        let limits = Limits {
            files: 1,
            ..Limits::default()
        };
        assert!(matches!(
            parse(body(), "boundary", limits).await,
            Err(ParseError::Invalid)
        ));
    }
}
