// 具备 SSRF 与 DNS Rebinding 防护的外链预览抓取、Redis 缓存与 HTTP 路由模块。
// 依据编译期内嵌契约 `contracts/requirements/link-preview.json` 严格限制协议、端口、公网 IP/域名、
// 重定向跳数、响应体大小及压缩方式；每跳请求前强制 DNS 校验并绑定已批准的公网 SocketAddr，
// 配合带二次结构校验的 Redis 缓存实现安全、低延迟的网页元数据提取。

use crate::{
    auth::sessions::NativeState,
    config::env::RedisConfig,
    httpx::{errors::ApiError, response::V2Response},
    posts::bookmark::interaction_actor,
};
use axum::{
    extract::{OriginalUri, State},
    http::HeaderMap,
    Extension, Json,
};
use futures_util::future::BoxFuture;
use ipnet::IpNet;
use reqwest::{header, redirect, Client, Response, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io,
    net::{IpAddr, SocketAddr},
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{
    net::lookup_host,
    time::{timeout_at, Instant},
};
use url::{Host, Url};

mod metadata;

/// 外链预览安全与限流策略配置，编译期从 `contracts/requirements/link-preview.json` 加载。
#[derive(Deserialize)]
struct Policy {
    max_url_bytes: usize,
    timeout_ms: u64,
    max_redirects: usize,
    max_body_bytes: usize,
    cache_timeout_ms: u64,
    cache_ttl_seconds: u64,
    cache_prefix: String,
    title_chars: usize,
    description_chars: usize,
    site_name_chars: usize,
    blocked_host_suffixes: Vec<String>,
    ipv6_public_prefix: String,
    blocked_cidrs: Vec<String>,
}

/// 返回全局只读安全策略单例。
fn policy() -> &'static Policy {
    static POLICY: OnceLock<Policy> = OnceLock::new();
    POLICY.get_or_init(|| {
        serde_json::from_str(include_str!("../contracts/requirements/link-preview.json"))
            .expect("valid link preview contract")
    })
}

/// 内部安全拦截标记，表示 URL 格式或解析结果违反 SSRF 策略（对外统一映射为参数错误，避免泄露内网探测信息）。
#[derive(Debug, PartialEq, Eq)]
struct Blocked;

/// 检测原始字符串是否包含反斜杠、空格或 ASCII 控制字符，防止不同解析器对 URL 规范化产生分歧。
fn unsafe_raw(value: &str) -> bool {
    value
        .bytes()
        .any(|byte| matches!(byte, b'\\' | 0..=32 | 127))
}

/// 严格解析并校验外链 URL：仅放行默认端口（80/443）、无凭证、公网主机且无危险字符的 http/https 地址，
/// 并移除 `#fragment` 以统一缓存键与抓取目标。
fn parse_target(raw: &str) -> Result<Url, Blocked> {
    if raw.len() > policy().max_url_bytes || unsafe_raw(raw) {
        return Err(Blocked);
    }
    let (scheme, rest) = raw.split_once("://").ok_or(Blocked)?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(Blocked);
    }
    // 解析前先拦截 authority 中的 `@`（凭证注入）、`%`（编码绕过主机校验）以及尾随空端口 `:`。
    let authority = rest.split(['/', '?', '#']).next().ok_or(Blocked)?;
    if authority.is_empty() || authority.contains(['@', '%']) || authority.ends_with(':') {
        return Err(Blocked);
    }
    let mut url = Url::parse(raw).map_err(|_| Blocked)?;
    // 禁止显式指定端口与用户信息，仅允许协议默认端口。
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err(Blocked);
    }
    match url.host().ok_or(Blocked)? {
        Host::Ipv4(ip) => {
            // 要求原始 IPv4 字面量与标准点分十进制完全一致，阻断八进制/十六进制/整数形式 IP 绕过。
            let raw_host = authority.split(':').next().ok_or(Blocked)?;
            if raw_host != ip.to_string() || !public_ip(IpAddr::V4(ip)) {
                return Err(Blocked);
            }
        }
        Host::Ipv6(ip) if !public_ip(IpAddr::V6(ip)) => return Err(Blocked),
        Host::Domain(domain) if !public_hostname(domain) => return Err(Blocked),
        _ => {}
    }
    // 清除片段标识符后复核规范化 URL 长度。
    url.set_fragment(None);
    if url.as_str().len() > policy().max_url_bytes {
        return Err(Blocked);
    }
    Ok(url)
}

/// 校验域名符合 RFC 标签语法（总长 ≤ 253、单标签 1..=63、仅 ASCII 字母数字与中间连字符），
/// 且不命中契约禁止的内网或保留域名后缀。
fn public_hostname(domain: &str) -> bool {
    let name = domain.strip_suffix('.').unwrap_or(domain);
    name.len() <= 253
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        && !policy().blocked_host_suffixes.iter().any(|suffix| {
            name == suffix
                || name
                    .strip_suffix(suffix.as_str())
                    .is_some_and(|prefix| prefix.ends_with('.'))
        })
}

/// 判断 IP 地址是否为允许访问的公网地址：IPv6 必须落入契约指定的全球单播前缀，
/// 且 IPv4/IPv6 均不得命中 `blocked_cidrs` 中的任意私网、回环、链路本地或保留网段。
fn public_ip(ip: IpAddr) -> bool {
    static NETWORKS: OnceLock<(IpNet, Vec<IpNet>)> = OnceLock::new();
    let (public_v6, blocks) = NETWORKS.get_or_init(|| {
        (
            policy()
                .ipv6_public_prefix
                .parse()
                .expect("valid public IPv6 prefix"),
            policy()
                .blocked_cidrs
                .iter()
                .map(|value| value.parse().expect("valid blocked CIDR"))
                .collect(),
        )
    });
    (ip.is_ipv4() || public_v6.contains(&ip)) && blocks.iter().all(|network| !network.contains(&ip))
}

/// 解析重定向 `Location` 头（支持协议相对、绝对及相对路径），并对目标 URL 重新施加全量安全校验。
fn redirect_target(previous: &Url, location: &str) -> Result<Url, Blocked> {
    if location.len() > policy().max_url_bytes || unsafe_raw(location) || location.is_empty() {
        return Err(Blocked);
    }
    if location.starts_with("//") {
        return parse_target(&format!("{}:{location}", previous.scheme()));
    }
    if location
        .split(['/', '?', '#'])
        .next()
        .is_some_and(|part| part.contains(':'))
    {
        return parse_target(location);
    }
    let resolved = previous.join(location).map_err(|_| Blocked)?;
    parse_target(resolved.as_str())
}

/// 单跳 HTTP 请求结果：继续重定向或成功读取到 HTML 字节流。
enum Hop {
    Redirect(String),
    Html(Vec<u8>),
}

/// 抽象 DNS 解析与单跳 HTTP 发送能力，便于测试环境注入桩实现而无需触网。
trait Transport {
    fn resolve<'a>(&self, host: &'a str, port: u16) -> BoxFuture<'a, Option<Vec<SocketAddr>>>;
    fn send<'a>(&self, target: &'a Url, approved: &'a [SocketAddr]) -> BoxFuture<'a, Option<Hop>>;
}

/// 生产环境真实网络传输实现。
struct Http;

impl Transport for Http {
    fn resolve<'a>(&self, host: &'a str, port: u16) -> BoxFuture<'a, Option<Vec<SocketAddr>>> {
        Box::pin(async move {
            // 追加根域名点 `.` 构造 FQDN，阻止操作系统追加本地 DNS search domain 误解析到内网主机。
            let absolute = if host.ends_with('.') {
                host.to_owned()
            } else {
                format!("{host}.")
            };
            let addresses = lookup_host((absolute.as_str(), port)).await.ok()?;
            Some(addresses.collect())
        })
    }

    fn send<'a>(&self, target: &'a Url, approved: &'a [SocketAddr]) -> BoxFuture<'a, Option<Hop>> {
        Box::pin(send(target, approved))
    }
}

/// 兜底拒绝型 DNS 解析器：挂接到 `reqwest::Client` 上确保未通过前置 `resolve_to_addrs` 固定的域名一律无法解析。
struct NoUnverifiedDns;

impl reqwest::dns::Resolve for NoUnverifiedDns {
    fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async { Err(io::Error::other("unverified link preview resolution").into()) })
    }
}

/// 构造防 SSRF / DNS Rebinding 的一次性 HTTP 客户端：
/// 禁用代理、自动跳转、Referer、重试与所有压缩解码，并仅将当前域名固定绑定至已核验的公网 `approved` 地址。
fn pinned_client(target: &Url, approved: &[SocketAddr]) -> Option<Client> {
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(redirect::Policy::none())
        .referer(false)
        .retry(reqwest::retry::never())
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .dns_resolver(Arc::new(NoUnverifiedDns));
    if let Some(domain) = target.domain() {
        builder = builder.resolve_to_addrs(domain, approved);
    }
    builder.build().ok()
}

/// 向已固定的公网地址发起单跳 GET 请求：复核实际对端 IP、区分重定向与 HTML 响应，并流式限长读取正文。
async fn send(target: &Url, approved: &[SocketAddr]) -> Option<Hop> {
    let mut response = pinned_client(target, approved)?
        .get(target.clone())
        .header(header::ACCEPT, "text/html, application/xhtml+xml")
        .header(header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .ok()?;
    // 建连后再次核验实际对端 SocketAddr 必须位于批准列表中，形成连接级纵深防御。
    if !response
        .remote_addr()
        .is_some_and(|peer| approved.contains(&peer))
    {
        return None;
    }
    if matches!(
        response.status(),
        StatusCode::MOVED_PERMANENTLY
            | StatusCode::FOUND
            | StatusCode::SEE_OTHER
            | StatusCode::TEMPORARY_REDIRECT
            | StatusCode::PERMANENT_REDIRECT
    ) {
        let location = response
            .headers()
            .get(header::LOCATION)?
            .to_str()
            .unwrap_or_default();
        return Some(Hop::Redirect(location.to_owned()));
    }
    if !response.status().is_success() || !readable_body(&response) {
        return None;
    }
    // 边读边校验累计字节数，超过 `max_body_bytes` 立即中止，防止大响应体耗尽内存。
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > policy().max_body_bytes.saturating_sub(body.len()) {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    Some(Hop::Html(body))
}

/// 校验响应头是否允许安全读取为未压缩 HTML 正文。
fn readable_body(response: &Response) -> bool {
    readable_headers(response.headers(), response.content_length())
}

/// 严格校验响应头：要求唯一 `Content-Type` 为 HTML/XHTML、最多一个 `Content-Encoding` 且必须为 `identity`
/// （防止压缩炸弹），以及已知 `Content-Length` 不超出体积上限。
fn readable_headers(headers: &HeaderMap, len: Option<u64>) -> bool {
    let mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim();
    (mime.eq_ignore_ascii_case("text/html") || mime.eq_ignore_ascii_case("application/xhtml+xml"))
        && headers.get_all(header::CONTENT_TYPE).iter().count() == 1
        && headers.get_all(header::CONTENT_ENCODING).iter().count() <= 1
        && headers
            .get_all(header::CONTENT_ENCODING)
            .iter()
            .all(|value| {
                value
                    .to_str()
                    .ok()
                    .is_some_and(|encoding| encoding.trim().eq_ignore_ascii_case("identity"))
            })
        && len.is_none_or(|size| size <= policy().max_body_bytes as u64)
}

/// 手动控制重定向链（最多 `max_redirects` 跳）：每跳独立解析 DNS、校验全部解析 IP 均为公网地址、
/// 发起固定 IP 请求并提取 HTML 预览元数据。
async fn fetch_chain(
    transport: &impl Transport,
    mut target: Url,
) -> Result<Option<Preview>, Blocked> {
    for hop in 0..=policy().max_redirects {
        let port = target.port_or_known_default().ok_or(Blocked)?;
        let approved = match target.host().ok_or(Blocked)? {
            Host::Ipv4(ip) => vec![SocketAddr::new(IpAddr::V4(ip), port)],
            Host::Ipv6(ip) => vec![SocketAddr::new(IpAddr::V6(ip), port)],
            Host::Domain(host) => match transport.resolve(host, port).await {
                Some(answers) => answers,
                None => return Ok(None),
            },
        };
        // 只要解析出的任一 IP 端口不符或落入非公网网段，整条链路即刻判定为 SSRF 拦截。
        if approved
            .iter()
            .any(|peer| peer.port() != port || !public_ip(peer.ip()))
        {
            return Err(Blocked);
        }
        if approved.is_empty() {
            return Ok(None);
        }
        match transport.send(&target, &approved).await {
            Some(Hop::Redirect(location)) => {
                // 先校验下一跳 URL 合法性（非法重定向立即返回 Blocked），再判断是否已达最大跳数上限。
                target = redirect_target(&target, &location)?;
                if hop == policy().max_redirects {
                    return Ok(None);
                }
            }
            Some(Hop::Html(body)) if body.len() <= policy().max_body_bytes => {
                return Ok(metadata::preview(&target, &body))
            }
            _ => return Ok(None),
        }
    }
    Ok(None)
}

/// 外链预览结构化结果；启用 `deny_unknown_fields` 防止 Redis 脏数据反序列化污染。
#[derive(Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Preview {
    url: String,
    title: String,
    description: String,
    site_name: String,
}

/// 基于 Redis 的外链预览结果缓存客户端，通过 Axum `Extension` 可选注入路由。
#[derive(Clone)]
pub struct PreviewCache(redis::Client);

impl PreviewCache {
    /// 根据 Redis 配置构造预览缓存客户端；连接配置无效时返回 `None` 以便服务无缓存降级运行。
    pub fn from_config(config: &RedisConfig) -> Option<Self> {
        redis::Client::open(config.connection_url()).ok().map(Self)
    }

    /// 读取缓存并通过 `cached_preview` 执行反序列化与策略复核。
    async fn lookup(&self, key: &str) -> redis::RedisResult<Option<Preview>> {
        let mut connection = self.0.get_multiplexed_async_connection().await?;
        let value = redis::cmd("GET")
            .arg(key)
            .query_async::<Option<String>>(&mut connection)
            .await?;
        Ok(value.as_deref().and_then(cached_preview))
    }

    /// 将抓取结果以固定 TTL 写入 Redis；序列化或网络失败均静默忽略，不影响主请求响应。
    async fn store(&self, key: &str, preview: &Preview) {
        let Ok(value) = serde_json::to_string(preview) else {
            return;
        };
        let Ok(mut connection) = self.0.get_multiplexed_async_connection().await else {
            return;
        };
        let _ = redis::cmd("SETEX")
            .arg(key)
            .arg(policy().cache_ttl_seconds)
            .arg(value)
            .query_async::<()>(&mut connection)
            .await;
    }
}

/// 校验从 Redis 读出的缓存 JSON：限制原始字节长度、反序列化并复核 URL 规范与各字段字符数上限，
/// 防止损坏或被篡改的缓存条目绕过预览约束。
fn cached_preview(value: &str) -> Option<Preview> {
    let policy = policy();
    if value.len()
        > (policy.max_url_bytes
            + policy.title_chars
            + policy.description_chars
            + policy.site_name_chars)
            * 6
            + 256
    {
        return None;
    }
    let preview: Preview = serde_json::from_str(value).ok()?;
    let url = parse_target(&preview.url).ok()?;
    if url.as_str() != preview.url
        || preview.title.is_empty()
        || preview.title.chars().count() > policy.title_chars
        || preview.description.chars().count() > policy.description_chars
        || preview.site_name.chars().count() > policy.site_name_chars
    {
        return None;
    }
    Some(preview)
}

/// 按规范化 URL 的 SHA-256 十六进制摘要拼接前缀生成固定长度 Redis 缓存键。
fn key(url: &Url) -> String {
    format!(
        "{}{}",
        policy().cache_prefix,
        hex::encode(Sha256::digest(url.as_str()))
    )
}

/// 编排外链预览的缓存查询、抓取与回填，并受全局总超时 `deadline` 与独立短缓存超时约束，同时上报缓存指标。
async fn preview(target: Url, cache: Option<&PreviewCache>) -> Result<Option<Preview>, Blocked> {
    use crate::observability::{metrics, CacheResult};
    let deadline = Instant::now() + Duration::from_millis(policy().timeout_ms);
    let cache_key = cache.map(|_| key(&target));
    // 缓存操作使用更短超时且不得越过整体请求截止时间，避免 Redis 抖动拖垮抓取预算。
    let cache_deadline =
        || deadline.min(Instant::now() + Duration::from_millis(policy().cache_timeout_ms));
    let cache_result = match (cache, &cache_key) {
        (Some(cache), Some(key)) => match timeout_at(cache_deadline(), cache.lookup(key)).await {
            Ok(Ok(Some(preview))) => {
                metrics().cache(CacheResult::Hit);
                return Ok(Some(preview));
            }
            Ok(Ok(None)) => CacheResult::Miss,
            Ok(Err(_)) | Err(_) => CacheResult::Degraded,
        },
        _ => CacheResult::Degraded,
    };
    metrics().cache(cache_result);
    // 网络抓取超时降级返回 `Ok(None)`（空预览），但内部触发的 `Err(Blocked)` 必须原样向上传递。
    let result = timeout_at(deadline, fetch_chain(&Http, target))
        .await
        .unwrap_or(Ok(None))?;
    if let (Some(cache), Some(key), Some(preview)) = (cache, &cache_key, &result) {
        let _ = timeout_at(cache_deadline(), cache.store(key, preview)).await;
    }
    Ok(result)
}

/// 外链预览接口的响应数据包装结构。
#[derive(Serialize)]
pub(crate) struct PreviewData {
    preview: Option<Preview>,
}

/// 外链预览 HTTP 路由处理器：鉴权后从原始查询串严格提取唯一 `url` 参数，经 SSRF 校验与抓取后返回结果。
pub(crate) async fn route(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    cache: Option<Extension<PreviewCache>>,
) -> Result<Json<V2Response<PreviewData>>, ApiError> {
    interaction_actor(&state, &headers).await?;
    let invalid = || ApiError::bad_request("url 参数错误");
    // 严格要求查询参数中恰好存在一个 `url` 键，缺失或重复传参一律拒绝以防参数污染。
    let mut values = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .filter(|(key, _)| key == "url")
        .map(|(_, value)| value);
    let raw = values.next().ok_or_else(invalid)?;
    if values.next().is_some() {
        return Err(invalid());
    }
    let target = parse_target(&raw).map_err(|_| invalid())?;
    let preview = preview(target, cache.as_ref().map(|cache| &cache.0))
        .await
        .map_err(|_| invalid())?;
    Ok(Json(V2Response::ok(PreviewData { preview })))
}

#[cfg(test)]
mod tests;
