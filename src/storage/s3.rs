// S3 兼容对象存储核心客户端：基于 Path-Style 寻址（`/{bucket}/{key}`）与 AWS Signature Version 4
// （`AWS4-HMAC-SHA256`）实现无 SDK 依赖的对象上传、删除及公开/私密流式读取。
// 上游由 `local_http` 与 `crate::media` 调用，下游子模块 `multipart` 与 `xml` 承载分片直传控制面；
// 关键安全不变量：禁止重定向防凭据泄漏、写入强制 `If-None-Match: *` 防覆盖、b13 直传键必须经数据库核验已发布后才放行。

/// 分片直传预签名 URL、Namespace 绑定签名请求与控制面 XML 读取子模块。
pub(crate) mod multipart;
/// 面向 S3 控制面响应的轻量级有界 XML 解析器。
pub(crate) mod xml;
use axum::{
    body::Body,
    http::{header, HeaderMap, HeaderValue, Response, StatusCode},
};
use hmac::{Hmac, Mac};
use reqwest::{Client, Method, Url};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fmt, io,
    sync::{LazyLock, OnceLock},
    time::Duration,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use crate::media::private_read::PrivateKey;

use super::{
    local_http::{error, mime, missing},
    local_policy::{is_private_storage_key, normalize_local_key},
};

/// 数据库连接池的指针等价包装，用于在 `S3Storage` 满足 `PartialEq + Eq` 的同时绑定 Oracle 连接池以校验 b13 直传发布状态。
#[derive(Clone)]
struct BindingPool(std::sync::Arc<crate::db::pool::OraclePool>);
impl PartialEq for BindingPool {fn eq(&self,rhs:&Self)->bool{std::sync::Arc::ptr_eq(&self.0,&rhs.0)}}
impl Eq for BindingPool {}

/// S3 兼容对象存储客户端配置与执行上下文。
/// 持有端点、桶名、区域、长期或 STS 临时凭据以及可选的数据库绑定池。
#[derive(Clone, PartialEq, Eq)]
pub struct S3Storage {
    /// 用于核验 `b13` 直传对象发布与清理权限的数据库连接池（在服务装配阶段通过 `bind` 注入）。
    binding_pool: Option<BindingPool>,
    /// S3 根端点 URL（仅允许无路径/凭据/查询串的 HTTP/HTTPS 根地址）。
    endpoint: Url,
    /// 目标存储桶名称。
    bucket: String,
    /// SigV4 签名使用的区域名（如 `us-east-1` 或 `auto`）。
    region: String,
    /// Access Key ID。
    access: String,
    /// Secret Access Key（参与 HMAC 派生，不出现在 Debug 输出中）。
    secret: String,
    /// 可选 STS 会话令牌（对应 `x-amz-security-token`）。
    token: Option<String>,
}

// 自定义 `Debug` 脱敏实现，防止日志或错误上下文意外打印访问密钥与 STS 令牌。
impl fmt::Debug for S3Storage {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("S3Storage { configured }")
    }
}

/// 桶名格式白名单（3~63 位小写字母/数字/点/短横线，首尾为字母数字）。
static BUCKET: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$").unwrap());
/// 区域名格式白名单（1~63 位小写字母/数字/短横线）。
static REGION: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[a-z0-9-]{1,63}$").unwrap());
/// Access Key 格式白名单，避免非法字符破坏 SigV4 `Credential` 字段。
static ACCESS: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9_+=.@-]{1,128}$").unwrap());
/// 客户端入站单区间 `Range` 请求头白名单（每位偏移上限 16 位数字，显式排除多区间）。
static RANGE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)^bytes=([0-9]{0,16})-([0-9]{0,16})$").unwrap());
/// 上游 S3 `206 Partial Content` 响应的 `Content-Range` 合法格式校验正则。
static PARTIAL: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^bytes [0-9]+-[0-9]+/[0-9]+$").unwrap());
/// 上游 S3 `416 Range Not Satisfiable` 响应的 `Content-Range`（`bytes */total`）格式校验正则。
static UNSATISFIED: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^bytes \*/[0-9]+$").unwrap());

/// 构造脱敏的统一存储不可用错误，避免向上游暴露底层网络或签名细节。
fn unavailable() -> io::Error {
    io::Error::other("media storage unavailable")
}

/// 获取进程级复用的 `reqwest::Client` 单例。
/// 显式禁用 HTTP 重定向以防止 SigV4 鉴权头泄露或 3xx SSRF，并设置连接 30s / 总超时 300s。
fn client() -> io::Result<&'static Client> {
    static CLIENT: OnceLock<Option<Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(30))
                .timeout(Duration::from_secs(300))
                .build()
                .ok()
        })
        .as_ref()
        .ok_or_else(unavailable)
}

/// 校验密钥或会话令牌非空、不超长且仅由可见非空白 ASCII 字符（`!`..=`~`）组成。
fn printable(value: &str, limit: usize) -> bool {
    !value.is_empty() && value.len() <= limit && value.bytes().all(|b| (b'!'..=b'~').contains(&b))
}

/// 校验对象键是否属于受 S3 公开托管的媒体前缀（`posts/` 或 `avatars/`），通过则返回规范化键。
pub(super) fn managed(raw: &str) -> Option<String> {
    let key = normalize_local_key(raw).ok()?;
    (key.starts_with("posts/") || key.starts_with("avatars/")).then_some(key)
}

/// 按 AWS SigV4 规范对 URI 路径执行百分号编码：保留 RFC 3986 非保留字符与 `/`，其余字节编码为大写 `%XX`。
fn uri_path(path: &str) -> String {
    use fmt::Write;
    let mut out = String::new();
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~/".contains(&byte) {
            out.push(char::from(byte));
        } else {
            write!(out, "%{byte:02X}").expect("writing to String");
        }
    }
    out
}

/// 计算 HMAC-SHA256 原始字节，用于 SigV4 四级派生密钥链与最终待签字符串签名。
fn mac(key: &[u8], text: &str) -> Vec<u8> {
    let mut value = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key size");
    value.update(text.as_bytes());
    value.finalize().into_bytes().to_vec()
}

/// 单次 `PUT` 上传载荷封装，携带已知字节长度与预先流式算出的 SHA-256 摘要。
struct Upload<'a> {
    mime: &'a str,
    size: u64,
    digest: String,
    body: reqwest::Body,
}

impl S3Storage {
    /// 绑定 Oracle 连接池，使 `request` 能够在访问 `b13` 直传对象前查询数据库确认其发布/删除资格。
    pub(crate) fn bind(&mut self,pool:crate::db::pool::OraclePool){
        self.binding_pool=Some(BindingPool(std::sync::Arc::new(pool)));
    }

    /// 从配置查找函数加载并严格校验所有 S3 环境变量；任一必填项缺失或格式不合规均返回 `None`。
    pub(super) fn from_lookup(value: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let raw = value("STORAGE_S3_ENDPOINT")?;
        let endpoint = Url::parse(&raw).ok()?;
        let bucket = value("STORAGE_S3_BUCKET")?;
        let region = value("STORAGE_S3_REGION")?;
        let access = value("STORAGE_S3_ACCESS_KEY")?;
        let secret = value("STORAGE_S3_SECRET_KEY")?;
        let token = value("STORAGE_S3_SESSION_TOKEN");
        // 严格约束端点为纯根地址（无子路径、内嵌账密、查询串或片段），并校验各凭据与标识符格式。
        if !matches!(endpoint.scheme(), "http" | "https")
            || endpoint.host().is_none()
            || endpoint.path() != "/"
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || !BUCKET.is_match(&bucket)
            || !REGION.is_match(&region)
            || !ACCESS.is_match(&access)
            || !printable(&secret, 512)
            || token.as_ref().is_some_and(|v| !printable(v, 8192))
        {
            return None;
        }
        Some(Self {
            binding_pool: None,
            endpoint,
            bucket,
            region,
            access,
            secret,
            token,
        })
    }

    /// 构造并发送单对象 SigV4 签名请求（`GET`/`HEAD`/`PUT`/`DELETE`）。
    /// 发送前统一执行键规范化、b13 直传发布态核验、私密路径读写权限门禁，再计算 CanonicalRequest 与 HMAC 签名。
    async fn request(
        &self,
        method: Method,
        raw: &str,
        range: Option<&str>,
        upload: Option<Upload<'_>>,
        private_read: bool,
    ) -> io::Result<reqwest::Response> {
        let key = normalize_local_key(raw).map_err(|_| unavailable())?;
        // 针对 b13 分片直传对象，必须先确认功能开关已启用且数据库中对应资产已正式发布（或满足孤儿清理条件）。
        if crate::media::reconcile::direct_key(&key){
            if !crate::media::preview::enabled(){return Err(unavailable())}
            let pool=&self.binding_pool.as_ref().ok_or_else(unavailable)?.0;
            let permitted=crate::media::reconcile::published(pool,&key,method==Method::DELETE).await.map_err(|_|unavailable())?;
            if !permitted{return Err(unavailable())}
        }
        // 私密键仅允许服务端写入/删除，或由显式鉴权后的 `private_read` 通路执行 GET/HEAD。
        let private = is_private_storage_key(&key);
        let private_allowed = private
            && (matches!(method, Method::PUT | Method::DELETE)
                || (private_read && matches!(method, Method::GET | Method::HEAD)));
        if managed(&key).is_none() && !private_allowed {
            return Err(unavailable());
        }
        let path = uri_path(&format!("/{}/{key}", self.bucket));
        let url = format!("{}{path}", self.endpoint.as_str().trim_end_matches('/'));
        let hostname = self.endpoint.host_str().ok_or_else(unavailable)?;
        // SigV4 的 `host` 头在非默认显式端口存在时必须携带 `:port`。
        let host = self
            .endpoint
            .port()
            .map_or_else(|| hostname.to_owned(), |port| format!("{hostname}:{port}"));
        let date = chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        // 无请求体时使用空字节串的 SHA-256 摘要参与签名。
        let digest = upload.as_ref().map_or_else(
            || hex::encode(Sha256::digest([])),
            |value| value.digest.clone(),
        );
        // 使用 `BTreeMap` 自动按小写 header 名称字典序排列，直接满足 SigV4 SignedHeaders 与 CanonicalHeaders 顺序要求。
        let mut headers = BTreeMap::from([
            ("host", host),
            ("x-amz-content-sha256", digest.clone()),
            ("x-amz-date", date.clone()),
        ]);
        if let Some(ref token) = self.token {
            headers.insert("x-amz-security-token", token.clone());
        }
        if let Some(ref upload) = upload {
            headers.insert("content-length", upload.size.to_string());
            headers.insert("content-type", upload.mime.to_owned());
            // 强制 `If-None-Match: *` 保证写入原子防覆盖，避免重复键静默替换已有媒体文件。
            headers.insert("if-none-match", "*".into());
            if private {
                headers.insert("cache-control", "private, no-store".into());
            }
        }
        if let Some(range) = range {
            headers.insert("range", range.to_owned());
        }
        let signed = headers.keys().copied().collect::<Vec<_>>().join(";");
        // 规范化各待签请求头的值：将连续空白折叠为单空格并去除首尾空白。
        let canonical: String = headers
            .iter()
            .map(|(key, value)| {
                format!(
                    "{key}:{}\n",
                    value.split_ascii_whitespace().collect::<Vec<_>>().join(" ")
                )
            })
            .collect();
        // 构造 SigV4 CanonicalRequest（此处无查询串，第三行为空）并计算 SHA-256。
        let canonical_hash = hex::encode(Sha256::digest(format!(
            "{method}\n{path}\n\n{canonical}\n{signed}\n{digest}"
        )));
        let day = &date[..8];
        let scope = format!("{day}/{}/s3/aws4_request", self.region);
        // 按 AWS SigV4 四步链式派生签名密钥：kDate -> kRegion -> kService -> kSigning。
        let key = mac(
            &mac(
                &mac(
                    &mac(format!("AWS4{}", self.secret).as_bytes(), day),
                    &self.region,
                ),
                "s3",
            ),
            "aws4_request",
        );
        let signature = hex::encode(mac(
            &key,
            &format!("AWS4-HMAC-SHA256\n{date}\n{scope}\n{canonical_hash}"),
        ));
        let auth = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope},SignedHeaders={signed},Signature={signature}",
            self.access
        );
        // 显式要求 `Accept-Encoding: identity`，防止上游透明压缩破坏原始 `Content-Length` 与字节范围一致性。
        let mut request = client()?
            .request(method, url)
            .header(header::AUTHORIZATION, auth)
            .header(header::ACCEPT_ENCODING, "identity");
        for (name, value) in headers {
            request = request.header(name, value);
        }
        if let Some(upload) = upload {
            request = request.body(upload.body);
        }
        request.send().await.map_err(|_| unavailable())
    }

    /// 将本地已落盘的临时/常规文件流式上传到 S3。
    /// 为满足 SigV4 完整载荷哈希且不把大文件读入内存，采用两遍 64 KiB 流式读取：先算 SHA-256，再复位到文件头流式发送。
    pub(crate) async fn put(
        &self,
        mut file: tokio::fs::File,
        size: u64,
        key: &str,
        mime: &str,
    ) -> io::Result<()> {
        let info = file.metadata().await?;
        // 拒绝空文件、非常规文件以及磁盘长度与声明大小不一致的输入。
        if size == 0 || !info.is_file() || info.len() != size {
            return Err(unavailable());
        }
        file.seek(io::SeekFrom::Start(0)).await?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0; 65536];
        let mut remaining = size;
        while remaining > 0 {
            let count = remaining.min(buffer.len() as u64) as usize;
            file.read_exact(&mut buffer[..count]).await?;
            hasher.update(&buffer[..count]);
            remaining -= count as u64;
        }
        // 哈希计算完毕后回退至偏移 0，以精确 `size` 字节构造异步流体发送。
        file.seek(io::SeekFrom::Start(0)).await?;
        let stream =
            futures_util::stream::try_unfold((file, size), |(mut file, remaining)| async move {
                if remaining == 0 {
                    return Ok::<_, io::Error>(None);
                }
                let mut bytes = vec![0; remaining.min(65536) as usize];
                file.read_exact(&mut bytes).await?;
                let left = remaining - bytes.len() as u64;
                Ok(Some((bytes, (file, left))))
            });
        let upload = Upload {
            mime,
            size,
            digest: hex::encode(hasher.finalize()),
            body: reqwest::Body::wrap_stream(stream),
        };
        // 仅当上游返回 200 OK 视为成功；重复对象触发的 412 Precondition Failed 等均视为失败。
        if self
            .request(Method::PUT, key, None, Some(upload), false)
            .await?
            .status()
            == StatusCode::OK
        {
            Ok(())
        } else {
            Err(unavailable())
        }
    }

    /// 幂等删除指定对象：上游返回 `204 No Content` 或 `404 Not Found` 均视为删除成功。
    pub(crate) async fn delete(&self, key: &str) -> io::Result<()> {
        match self
            .request(Method::DELETE, key, None, None, false)
            .await?
            .status()
        {
            StatusCode::NO_CONTENT | StatusCode::NOT_FOUND => Ok(()),
            _ => Err(unavailable()),
        }
    }

    /// 公开对象读取入口：先拦截非托管键并交由 `missing` 处理（保留 `default-avatar.png` 兜底），再代理读取 S3。
    pub(super) async fn read(&self, key: &str, incoming: &HeaderMap, head_only: bool) -> Response<Body> {
        if managed(key).is_none() {
            return missing(key);
        }
        self.read_object(key, incoming, head_only, false).await
    }

    /// 鉴权后的私密对象读取入口，仅接受经 `PrivateKey` 校验过的私密键并开启 `private_read` 标志。
    pub(super) async fn read_private(
        &self,
        key: &PrivateKey,
        incoming: &HeaderMap,
        head_only: bool,
    ) -> Response<Body> {
        self.read_object(key.as_str(), incoming, head_only, true).await
    }

    /// 生成符合 RFC 9110 的 `416 Range Not Satisfiable` 响应。
    /// 若上游已给出合法的 `bytes */total` 则直接复用；否则补发一次 `HEAD` 查询对象总长以填充 `Content-Range`。
    async fn unsatisfied_range(
        &self,
        key: &str,
        private_read: bool,
        content_range: &str,
    ) -> Response<Body> {
        let mut result = error(StatusCode::RANGE_NOT_SATISFIABLE);
        let value = if UNSATISFIED.is_match(content_range) {
            content_range.to_owned()
        } else {
            let Ok(metadata) = self
                .request(Method::HEAD, key, None, None, private_read)
                .await
            else {
                return error(StatusCode::SERVICE_UNAVAILABLE);
            };
            // 对象实际不存在时按 404（或默认头像兜底）返回，而非误报 416。
            if metadata.status() == StatusCode::NOT_FOUND {
                return missing(key);
            }
            let length = metadata
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok());
            let Some(length) = length
                .filter(|value| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
            else {
                return error(StatusCode::SERVICE_UNAVAILABLE);
            };
            if metadata.status() != StatusCode::OK {
                return error(StatusCode::SERVICE_UNAVAILABLE);
            }
            format!("bytes */{length}")
        };
        result.headers_mut().insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&value).expect("validated storage range"),
        );
        result
    }

    /// 执行 S3 对象的 GET/HEAD 读取并将上游响应流式透传为 Axum `Response<Body>`。
    /// 包含入站 `Range` 预检、上游状态码与 `Content-Range` 契约校验、Content-Type 决策及安全响应头拼装。
    async fn read_object(
        &self,
        key: &str,
        incoming: &HeaderMap,
        head_only: bool,
        private_read: bool,
    ) -> Response<Body> {
        // HEAD 请求忽略 Range；GET 请求若携带非法或多区间 Range（含 `bytes=-`）直接走 416 流程，避免向 S3 透传畸形头。
        let range = match incoming.get(header::RANGE).filter(|_| !head_only) {
            Some(value) => match value.to_str().ok().map(str::trim) {
                Some("") => None,
                Some(value) if RANGE.is_match(value) && !value.eq_ignore_ascii_case("bytes=-") => {
                    Some(value.to_ascii_lowercase())
                }
                _ => return self.unsatisfied_range(key, private_read, "").await,
            },
            None => None,
        };
        let method = if head_only { Method::HEAD } else { Method::GET };
        let Ok(response) = self.request(method, key, range.as_deref(), None, private_read).await else {
            return error(StatusCode::SERVICE_UNAVAILABLE);
        };
        let status = response.status();
        let headers = response.headers();
        let content_range = headers
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        // 严格校验上游状态码与 Range 请求的对应关系，防止异常/伪造响应穿透至客户端。
        match status {
            StatusCode::NOT_FOUND => return missing(key),
            StatusCode::RANGE_NOT_SATISFIABLE if range.is_some() => {
                let content_range = content_range.to_owned();
                drop(response);
                return self
                    .unsatisfied_range(key, private_read, &content_range)
                    .await;
            }
            StatusCode::OK if range.is_none() => {}
            StatusCode::PARTIAL_CONTENT if range.is_some() && PARTIAL.is_match(content_range) => {}
            _ => return error(StatusCode::SERVICE_UNAVAILABLE),
        }
        // b13 直传原件键固定以 `/original` 结尾无扩展名，因此信任 S3 对象自身元数据中的 `Content-Type`；
        // 其余带扩展名对象统一以本地扩展名映射为准，防止上游 Content-Type 漂移。
        let mut builder = Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, if key.contains("/b13/v1/") && key.ends_with("/original") {
                headers.get(header::CONTENT_TYPE).and_then(|v|v.to_str().ok()).unwrap_or("application/octet-stream")
            }else{mime(key)})
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
            .header("x-content-type-options", "nosniff");
        if status == StatusCode::PARTIAL_CONTENT {
            builder = builder.header(header::CONTENT_RANGE, content_range);
        }
        // 仅透传经过挑选的长度与缓存校验头，避免将 S3 内部调试/扩展头暴露给终端用户。
        for name in [header::CONTENT_LENGTH, header::ETAG, header::LAST_MODIFIED] {
            if let Some(value) = headers.get(&name) {
                builder = builder.header(name, value);
            }
        }
        builder
            .body(if head_only { Body::empty() } else { Body::from_stream(response.bytes_stream()) })
            .expect("validated storage headers")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::to_bytes, extract::Request, routing::any, Router};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use tokio::io::AsyncWriteExt;

    /// 端到端模拟 S3 服务测试：覆盖 SigV4 鉴权头、重复 PUT 防覆盖、206 范围读、HEAD 忽略 Range、
    /// 416（含越界与多区间）回查总长、DELETE 幂等及私密键拒绝公开直读等核心契约。
    #[tokio::test]
    async fn writes_reads_and_removes_managed_objects() {
        const KEY: &str = "posts/images/42/a.txt";
        const PRIVATE_KEY: &str = "private/chat/42/a.txt";
        const DATA: &[u8] = b"source-content";
        let exists = Arc::new(AtomicBool::new(false));
        let app = Router::new().fallback(any(move |request: Request| {
            let exists = exists.clone();
            async move {
                let (parts, body) = request.into_parts();
                let private = parts.uri.path().ends_with(PRIVATE_KEY);
                assert_eq!(
                    parts.uri.path(),
                    format!("/neko-media/{}", if private { PRIVATE_KEY } else { KEY })
                );
                assert!(!private || matches!(parts.method, Method::PUT | Method::DELETE));
                assert!(parts.headers[header::AUTHORIZATION]
                    .to_str()
                    .unwrap()
                    .starts_with("AWS4-HMAC-SHA256 Credential=fixture-key/"));
                match parts.method {
                    Method::PUT => {
                        assert_eq!(parts.headers["if-none-match"], "*");
                        if private {
                            assert_eq!(parts.headers[header::CACHE_CONTROL], "private, no-store");
                        }
                        assert_eq!(
                            parts.headers["x-amz-content-sha256"],
                            hex::encode(Sha256::digest(DATA))
                        );
                        assert_eq!(to_bytes(body, 1024).await.unwrap().as_ref(), DATA);
                        error(if exists.swap(true, Ordering::SeqCst) {
                            StatusCode::PRECONDITION_FAILED
                        } else {
                            StatusCode::OK
                        })
                    }
                    Method::GET if exists.load(Ordering::SeqCst) => {
                        if parts.headers[header::RANGE] == "bytes=20-" {
                            return error(StatusCode::RANGE_NOT_SATISFIABLE);
                        }
                        assert_eq!(parts.headers[header::RANGE], "bytes=0-5");
                        Response::builder()
                            .status(206)
                            .header(header::CONTENT_RANGE, "bytes 0-5/14")
                            .body(Body::from(&DATA[..6]))
                            .unwrap()
                    }
                    Method::GET => error(StatusCode::NOT_FOUND),
                    Method::HEAD if exists.load(Ordering::SeqCst) => {
                        assert!(!parts.headers.contains_key(header::RANGE));
                        Response::builder()
                            .header(header::CONTENT_LENGTH, DATA.len())
                            .body(Body::empty())
                            .unwrap()
                    }
                    Method::DELETE => {
                        exists.store(false, Ordering::SeqCst);
                        error(StatusCode::NO_CONTENT)
                    }
                    _ => error(StatusCode::METHOD_NOT_ALLOWED),
                }
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let storage = S3Storage::from_lookup(|key| match key {
            "STORAGE_S3_ENDPOINT" => Some(endpoint.clone()),
            "STORAGE_S3_BUCKET" => Some("neko-media".into()),
            "STORAGE_S3_REGION" => Some("us-east-1".into()),
            "STORAGE_S3_ACCESS_KEY" => Some("fixture-key".into()),
            "STORAGE_S3_SECRET_KEY" => Some("fixture-secret".into()),
            _ => None,
        })
        .unwrap();
        for expected in [true, false] {
            let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
            file.write_all(DATA).await.unwrap();
            file.flush().await.unwrap();
            assert_eq!(
                storage
                    .put(file, DATA.len() as u64, KEY, "text/plain")
                    .await
                    .is_ok(),
                expected
            );
        }
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, "bytes=0-5".parse().unwrap());
        let response = storage.read(KEY, &headers, false).await;
        assert_eq!(response.status(), 206);
        assert_eq!(
            to_bytes(response.into_body(), 1024).await.unwrap().as_ref(),
            &DATA[..6]
        );
        let response = storage.read(KEY, &headers, true).await;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()[header::CONTENT_LENGTH], DATA.len().to_string().as_str());
        assert!(!response.headers().contains_key(header::CONTENT_RANGE));
        assert!(to_bytes(response.into_body(), 1024).await.unwrap().is_empty());
        for value in ["bytes=20-", "bytes=1-2,4-5"] {
            let mut range_headers = HeaderMap::new();
            range_headers.insert(header::RANGE, HeaderValue::from_static(value));
            let response = storage.read(KEY, &range_headers, false).await;
            assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
            assert_eq!(
                response.headers()[header::CONTENT_RANGE],
                format!("bytes */{}", DATA.len()).as_str()
            );
        }
        storage.delete(KEY).await.unwrap();
        assert_eq!(storage.read(KEY, &headers, false).await.status(), 404);
        let mut file = tokio::fs::File::from_std(tempfile::tempfile().unwrap());
        file.write_all(DATA).await.unwrap();
        file.flush().await.unwrap();
        storage.put(file, DATA.len() as u64, PRIVATE_KEY, "text/plain").await.unwrap();
        assert_eq!(
            storage.read(PRIVATE_KEY, &headers, false).await.status(),
            404
        );
        assert_eq!(storage.read(PRIVATE_KEY, &headers, true).await.status(), 404);
        storage.delete(PRIVATE_KEY).await.unwrap();
        server.abort();
    }
}
