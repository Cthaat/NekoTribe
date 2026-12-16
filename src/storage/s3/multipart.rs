// S3 分片直传（b13）签名与控制面子模块：为 `crate::media::direct_upload` 与 `crate::media::reconcile`
// 提供分片直传预签名 URL 签发（Query-String SigV4）、受 `Namespace` 约束的签名对象操作、
// 分片生命周期控制请求（Init / Complete / Abort / 暂存清理）以及有界 XML 响应读取。
// 核心不变量：预签名 TTL 上限 15 分钟且受 STS 凭据到期时间硬约束；所有控制与对象请求先校验 `Namespace::check`。

use super::{client, mac, unavailable, uri_path, S3Storage};
use crate::media::direct_upload::Namespace;
use chrono::{DateTime, Utc};
use reqwest::{Body, Method, Response};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io};

/// 对 SigV4 查询参数键值执行百分号编码（在 `uri_path` 基础上额外转义 `/` 为 `%2F`）。
fn encode(s: &str) -> String {
    uri_path(s).replace('/', "%2F")
}

/// 按 AWS SigV4 规范生成 CanonicalQueryString：先对每个键值百分号编码，再按编码后 `(key, value)` 字典序排序并拼接。
fn query(fields: &[(&str, String)]) -> String {
    let mut values = fields
        .iter()
        .map(|(k, v)| (encode(k), encode(v)))
        .collect::<Vec<_>>();
    values.sort();
    values
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}
impl S3Storage {
    /// 提取端点的 `host[:port]` 片段，用于 SigV4 `host` 规范头。
    fn authority(&self) -> String {
        self.endpoint[url::Position::BeforeHost..url::Position::AfterPort].to_owned()
    }

    /// 根据 UTC 时间戳 `date` 与组装好的 `canonical` 请求文本，派生四级 SigV4 密钥并返回 `(scope, hex_signature)`。
    fn signature(&self, date: &str, canonical: &str) -> (String, String) {
        let day = &date[..8];
        let scope = format!("{day}/{}/s3/aws4_request", self.region);
        // SigV4 四步密钥派生链：AWS4+secret -> day -> region -> "s3" -> "aws4_request"。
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
        let hash = hex::encode(Sha256::digest(canonical.as_bytes()));
        let signature = hex::encode(mac(
            &key,
            &format!("AWS4-HMAC-SHA256\n{date}\n{scope}\n{hash}"),
        ));
        (scope, signature)
    }

    /// 计算分片预签名 URL 允许的有效期（秒），硬上限为 900 秒（15 分钟）。
    /// 当配置了 STS 临时会话令牌时，必须显式提供 `STORAGE_S3_CREDENTIAL_EXPIRES_AT` 并将 TTL 截断至凭据剩余寿命，防止签发过期后仍显示的 URL。
    pub(crate) fn lifetime(&self, now: DateTime<Utc>) -> io::Result<i64> {
        let expiry = std::env::var("STORAGE_S3_CREDENTIAL_EXPIRES_AT").ok();
        match expiry {
            Some(s) => {
                let ttl = (DateTime::parse_from_rfc3339(&s)
                    .map_err(|_| unavailable())?
                    .timestamp()
                    - now.timestamp())
                .min(900);
                if ttl <= 0 {
                    Err(unavailable())
                } else {
                    Ok(ttl)
                }
            }
            // 使用临时安全令牌但缺少明确过期时间时 fail-closed，避免签发超出凭据周期的预签名链接。
            None if self.token.is_some() => Err(unavailable()),
            None => Ok(900),
        }
    }

    /// 为单个分片上传（`PUT` + `partNumber` + `uploadId`）生成 AWS SigV4 查询串预签名 URL。
    /// 将 `content-length` 纳入签名头以锁定客户端上传分片字节数，并使用 `UNSIGNED-PAYLOAD` 允许浏览器直传未知字节流。
    pub(crate) fn part_url(
        &self,
        key: &str,
        upload: &str,
        number: u64,
        size: u64,
        now: DateTime<Utc>,
        ttl: i64,
    ) -> String {
        let date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let scope = format!("{}/{}/s3/aws4_request", &date[..8], self.region);
        let mut fields = vec![
            ("X-Amz-Algorithm", "AWS4-HMAC-SHA256".into()),
            ("X-Amz-Credential", format!("{}/{scope}", self.access)),
            ("X-Amz-Date", date.clone()),
            ("X-Amz-Expires", ttl.to_string()),
            ("X-Amz-SignedHeaders", "content-length;host".into()),
            ("partNumber", number.to_string()),
            ("uploadId", upload.into()),
        ];
        // STS 临时凭据需在预签名查询参数中携带 `X-Amz-Security-Token` 并参与 CanonicalQueryString 排序。
        if let Some(token) = &self.token {
            fields.push(("X-Amz-Security-Token", token.clone()));
        }
        let path = uri_path(&format!("/{}/{key}", self.bucket));
        let q = query(&fields);
        let canonical=format!("PUT\n{path}\n{q}\ncontent-length:{size}\nhost:{}\n\ncontent-length;host\nUNSIGNED-PAYLOAD",self.authority());
        let (_, sig) = self.signature(&date, &canonical);
        format!(
            "{}{path}?{q}&X-Amz-Signature={sig}",
            self.endpoint.as_str().trim_end_matches('/')
        )
    }

    /// 在指定上传会话 `Namespace` 边界内执行任意 SigV4 签名对象请求（如拷贝发布、HEAD 核对、变体写入或清理）。
    /// 执行前先通过 `ns.check(key)` 校验当前 `STORAGE_S3_STORE_ID` 绑定且目标键属于该会话合法键集合。
    pub(crate) async fn signed_object(
        &self,
        ns: &Namespace,
        method: Method,
        key: &str,
        fields: &[(&str, String)],
        mut headers: BTreeMap<String, String>,
        digest: String,
        body: Option<Body>,
    ) -> io::Result<Response> {
        // 强制校验存储实例绑定与命名空间归属，阻止跨会话或越权操作任意 S3 键。
        ns.check(key)?;
        let date = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let path = uri_path(&format!("/{}/{key}", self.bucket));
        let q = query(fields);
        headers.insert("host".into(), self.authority());
        headers.insert("x-amz-content-sha256".into(), digest.clone());
        headers.insert("x-amz-date".into(), date.clone());
        if let Some(t) = &self.token {
            headers.insert("x-amz-security-token".into(), t.clone());
        }
        let signed = headers.keys().cloned().collect::<Vec<_>>().join(";");
        let canon = headers
            .iter()
            .map(|(k, v)| {
                format!(
                    "{k}:{}\n",
                    v.split_ascii_whitespace().collect::<Vec<_>>().join(" ")
                )
            })
            .collect::<String>();
        let (scope, sig) = self.signature(
            &date,
            &format!("{method}\n{path}\n{q}\n{canon}\n{signed}\n{digest}"),
        );
        let mut url = format!("{}{path}", self.endpoint.as_str().trim_end_matches('/'));
        if !q.is_empty() {
            url.push('?');
            url.push_str(&q);
        }
        let mut req = client()?.request(method, url).header(
            "authorization",
            format!(
                "AWS4-HMAC-SHA256 Credential={}/{scope},SignedHeaders={signed},Signature={sig}", self.access
            ),
        );
        for (k, v) in headers {
            req = req.header(k, v);
        }
        if let Some(b) = body {
            req = req.body(b)
        }
        req.send().await.map_err(|_| unavailable())
    }

    /// 面向会话暂存键（`ns.stage`）的分片控制面封装：用于发起分片、合并分片（附 XML 体）、中止分片或删除暂存对象。
    /// 自动计算 XML 请求体（或空体）的 SHA-256 摘要，并在携带 XML 时附加 `content-type: application/xml`。
    pub(crate) async fn control(
        &self,
        ns: &Namespace,
        method: Method,
        fields: &[(&str, String)],
        xml: Option<String>,
    ) -> io::Result<Response> {
        let digest = hex::encode(Sha256::digest(xml.as_deref().unwrap_or("").as_bytes()));
        let mut headers = BTreeMap::new();
        if xml.is_some() {
            headers.insert("content-type".into(), "application/xml".into());
        }
        self.signed_object(
            ns,
            method,
            &ns.stage,
            fields,
            headers,
            digest,
            xml.map(Body::from),
        )
        .await
    }
}

/// 读取并解析 S3 控制面 XML 响应，要求 HTTP 2xx 且响应体严格不超过 256 KiB，防止上游异常大包耗尽内存。
pub(crate) async fn xml(mut response: Response, root: &str) -> io::Result<super::xml::Element> {
    if !response.status().is_success() {
        return Err(unavailable());
    }
    let mut data = Vec::new();
    // 逐块累加前先检查剩余配额，防止单块过大导致无界内存分配。
    while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
        if chunk.len() > 256 * 1024 - data.len() {
            return Err(unavailable());
        }
        data.extend_from_slice(&chunk);
    }
    super::xml::parse(&data, root)
}

#[cfg(test)]
mod tests {
    use super::*;
    /// 冻结黄金签名测试向量：校验带端口端点、空格路径编码、STS 特殊字符转义及 SigV4 预签名输出确定性。
    #[test]
    fn frozen_sigv4_example() {
        let storage = S3Storage::from_lookup(|k| {
            Some(
                match k {
                    "STORAGE_S3_ENDPOINT" => "https://objects.example.invalid:9443",
                    "STORAGE_S3_REGION" => "us-east-1",
                    "STORAGE_S3_BUCKET" => "fixtures",
                    "STORAGE_S3_ACCESS_KEY" | "STORAGE_S3_SECRET_KEY" => "fixture",
                    "STORAGE_S3_SESSION_TOKEN" => "demo+/=",
                    _ => return None,
                }
                .into(),
            )
        })
        .unwrap();
        let url = storage.part_url(
            "staging/part A",
            "a+/=",
            2,
            1,
            "2026-01-02T03:04:05Z".parse().unwrap(),
            900,
        );
        assert!(url.contains("/fixtures/staging/part%20A?"));
        assert!(url.ends_with(
            "X-Amz-Signature=6b57c1fb01708be162691c2c22f3054435e38df0be44af8974a59379d58bc6b0"
        ));
    }
}
