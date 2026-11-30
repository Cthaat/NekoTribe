use super::{client, mac, unavailable, uri_path, S3Storage};
use crate::media::direct_upload::Namespace;
use chrono::{DateTime, Utc};
use reqwest::{Body, Method, Response};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io};

fn encode(s: &str) -> String {
    uri_path(s).replace('/', "%2F")
}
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
    fn authority(&self) -> String {
        self.endpoint[url::Position::BeforeHost..url::Position::AfterPort].to_owned()
    }
    fn signature(&self, date: &str, canonical: &str) -> (String, String) {
        let day = &date[..8];
        let scope = format!("{day}/{}/s3/aws4_request", self.region);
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
            None if self.token.is_some() => Err(unavailable()),
            None => Ok(900),
        }
    }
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

pub(crate) async fn xml(mut response: Response, root: &str) -> io::Result<super::xml::Element> {
    if !response.status().is_success() {
        return Err(unavailable());
    }
    let mut data = Vec::new();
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
