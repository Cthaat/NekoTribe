//! SMS is opt-in. Never expose request bodies, transport errors or provider diagnostics.
use chrono::{SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use reqwest::{Client, RequestBuilder};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Failure {
    Unavailable,
    Throttled,
}
use Failure::{Throttled, Unavailable};

// Deliberately no Debug implementation for credential-bearing types.
pub(super) enum Provider {
    Mock,
    Aliyun {
        id: String,
        secret: String,
        sign: String,
        template: String,
    },
    Tencent {
        id: String,
        secret: String,
        sign: String,
        template: String,
        app: String,
        region: String,
    },
    Twilio {
        sid: String,
        token: String,
        from: String,
    },
}

pub(super) fn destination(account: &str) -> Option<String> {
    let domestic = |s: &str| {
        s.len() == 11
            && s.starts_with('1')
            && matches!(s.as_bytes()[1], b'3'..=b'9')
            && s.bytes().all(|b| b.is_ascii_digit())
    };
    if domestic(account) {
        return Some(format!("+86{account}"));
    }
    let digits = account.strip_prefix('+')?;
    if !(8..=15).contains(&digits.len())
        || digits.starts_with('0')
        || !digits.bytes().all(|b| b.is_ascii_digit())
        || digits.strip_prefix("86").is_some_and(|s| !domestic(s))
    {
        return None;
    }
    Some(account.to_owned())
}

pub(super) fn mask(phone: &str) -> String {
    let Some(phone) = destination(phone) else {
        return "****".into();
    };
    if let Some(local) = phone.strip_prefix("+86") {
        format!("{}****{}", &local[..3], &local[7..])
    } else {
        format!("****{}", &phone[phone.len() - 4..])
    }
}

fn hash(bytes: &str) -> String {
    hex::encode(Sha256::digest(bytes.as_bytes()))
}

fn mac(key: &[u8], text: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(text.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

impl Provider {
    pub(super) fn from_lookup(
        get: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<Self>, Failure> {
        let read = |k: &str| {
            get(&format!("NEKO_SMS_{k}"))
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        let required = |k: &str| read(k).ok_or(Unavailable);
        let provider = match read("PROVIDER")
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "" | "disabled" => return Ok(None),
            "mock" => Self::Mock,
            "aliyun" => Self::Aliyun {
                id: required("ALIYUN_ACCESS_KEY_ID")?,
                secret: required("ALIYUN_ACCESS_KEY_SECRET")?,
                sign: required("ALIYUN_SIGN_NAME")?,
                template: required("ALIYUN_TEMPLATE_CODE")?,
            },
            "tencent" => Self::Tencent {
                id: required("TENCENT_SECRET_ID")?,
                secret: required("TENCENT_SECRET_KEY")?,
                sign: required("TENCENT_SIGN_NAME")?,
                template: required("TENCENT_TEMPLATE_ID")?,
                app: required("TENCENT_SDK_APP_ID")?,
                region: read("TENCENT_REGION").unwrap_or_else(|| "ap-guangzhou".into()),
            },
            "twilio" => {
                let sid = required("TWILIO_ACCOUNT_SID")?;
                if !sid.starts_with("AC")
                    || sid.len() != 34
                    || !sid[2..].bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return Err(Unavailable);
                }
                Self::Twilio {
                    sid,
                    token: required("TWILIO_AUTH_TOKEN")?,
                    from: required("TWILIO_FROM")?,
                }
            }
            _ => return Err(Unavailable),
        };
        Ok(Some(provider))
    }

    fn request(&self, client: &Client, phone: &str, code: &str) -> RequestBuilder {
        let now = Utc::now();
        match self {
            Self::Mock => unreachable!("mock has no transport"),
            Self::Twilio { sid, token, from } => client
                .post(format!(
                    "https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json"
                ))
                .basic_auth(sid, Some(token))
                .form(&[
                    ("From", from.as_str()),
                    ("To", phone),
                    (
                        "Body",
                        &format!(
                            "Your NekoTribe verification code is {code}. It expires in 5 minutes."
                        ),
                    ),
                ]),
            Self::Aliyun {
                id,
                secret,
                sign,
                template,
            } => {
                // Use a signed POST form so neither phone nor code appears in the URL.
                let body = url::form_urlencoded::Serializer::new(String::new())
                    .append_pair("PhoneNumbers", phone.trim_start_matches('+'))
                    .append_pair("SignName", sign)
                    .append_pair("TemplateCode", template)
                    .append_pair("TemplateParam", &json!({"code":code}).to_string())
                    .finish();
                let digest = hash(&body);
                let date = now.to_rfc3339_opts(SecondsFormat::Secs, true);
                let nonce = uuid::Uuid::new_v4().to_string();
                let signed = "content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version";
                let content_type = "application/x-www-form-urlencoded";
                let canonical = format!("POST\n/\n\ncontent-type:{content_type}\nhost:dysmsapi.aliyuncs.com\nx-acs-action:SendSms\nx-acs-content-sha256:{digest}\nx-acs-date:{date}\nx-acs-signature-nonce:{nonce}\nx-acs-version:2017-05-25\n\n{signed}\n{digest}");
                let signature = hex::encode(mac(
                    secret.as_bytes(),
                    &format!("ACS3-HMAC-SHA256\n{}", hash(&canonical)),
                ));
                client.post("https://dysmsapi.aliyuncs.com/")
                    .header("content-type", content_type)
                    .header("x-acs-action", "SendSms")
                    .header("x-acs-version", "2017-05-25")
                    .header("x-acs-content-sha256", digest)
                    .header("x-acs-date", date)
                    .header("x-acs-signature-nonce", nonce)
                    .header("authorization", format!("ACS3-HMAC-SHA256 Credential={id},SignedHeaders={signed},Signature={signature}"))
                    .body(body)
            }
            Self::Tencent {
                id,
                secret,
                sign,
                template,
                app,
                region,
            } => {
                let body = json!({"PhoneNumberSet":[phone],"SmsSdkAppId":app,"SignName":sign,
                    "TemplateId":template,"TemplateParamSet":[code]})
                .to_string();
                let date = now.format("%Y-%m-%d").to_string();
                let stamp = now.timestamp().to_string();
                let scope = format!("{date}/sms/tc3_request");
                let content_type = "application/json; charset=utf-8";
                let signed = "content-type;host;x-tc-action";
                let canonical = format!("POST\n/\n\ncontent-type:{content_type}\nhost:sms.tencentcloudapi.com\nx-tc-action:sendsms\n\n{signed}\n{}", hash(&body));
                let signing = format!("TC3-HMAC-SHA256\n{stamp}\n{scope}\n{}", hash(&canonical));
                let date_key = mac(format!("TC3{secret}").as_bytes(), &date);
                let key = mac(&mac(&date_key, "sms"), "tc3_request");
                let signature = hex::encode(mac(&key, &signing));
                client.post("https://sms.tencentcloudapi.com/")
                    .header("content-type", content_type)
                    .header("x-tc-action", "SendSms")
                    .header("x-tc-version", "2021-01-11")
                    .header("x-tc-region", region.as_str())
                    .header("x-tc-timestamp", stamp)
                    .header("authorization", format!("TC3-HMAC-SHA256 Credential={id}/{scope}, SignedHeaders={signed}, Signature={signature}"))
                    .body(body)
            }
        }
    }

    fn receipt(&self, data: &Value) -> Result<(), Failure> {
        match self {
            Self::Mock => Ok(()),
            Self::Aliyun { .. } => match data["Code"].as_str() {
                Some("OK") => Ok(()),
                Some("isv.BUSINESS_LIMIT_CONTROL" | "Throttling") => Err(Throttled),
                _ => Err(Unavailable),
            },
            Self::Tencent { .. } => {
                let response = &data["Response"];
                if !response["Error"].is_null() {
                    return Err(
                        if response["Error"]["Code"]
                            .as_str()
                            .is_some_and(|c| c.starts_with("RequestLimitExceeded"))
                        {
                            Throttled
                        } else {
                            Unavailable
                        },
                    );
                }
                let [status] = response["SendStatusSet"]
                    .as_array()
                    .ok_or(Unavailable)?
                    .as_slice()
                else {
                    return Err(Unavailable);
                };
                match status["Code"].as_str() {
                    Some("Ok") => Ok(()),
                    Some(c) if c.starts_with("LimitExceeded.PhoneNumber") => Err(Throttled),
                    _ => Err(Unavailable),
                }
            }
            Self::Twilio { .. } => {
                if data["sid"].as_str().is_some_and(|s| !s.is_empty())
                    && matches!(
                        data["status"].as_str(),
                        Some("accepted" | "queued" | "sending" | "sent" | "delivered")
                    )
                {
                    Ok(())
                } else {
                    Err(Unavailable)
                }
            }
        }
    }

    pub(super) async fn send(&self, phone: &str, code: &str) -> Result<(), Failure> {
        if destination(phone).as_deref() != Some(phone)
            || code.len() != 6
            || !code.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(Unavailable);
        }
        if matches!(self, Self::Mock) {
            return Ok(());
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| Unavailable)?;
        let mut response = self
            .request(&client, phone, code)
            .send()
            .await
            .map_err(|_| Unavailable)?;
        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Throttled);
        }
        if !response.status().is_success() {
            return Err(Unavailable);
        }
        let mut raw = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| Unavailable)? {
            if raw.len() + chunk.len() > 65536 {
                return Err(Unavailable);
            }
            raw.extend_from_slice(&chunk);
        }
        self.receipt(&serde_json::from_slice(&raw).map_err(|_| Unavailable)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_numbers_share_quota_and_logs_are_masked() {
        let local = "13800005678";
        let global = "+8613800005678";
        assert_eq!(destination(local), destination(global));
        assert_eq!(mask(local), "138****5678");
        assert_eq!(mask(global), "138****5678");
        assert_eq!(mask("+14155550123"), "****0123");
        for invalid in [
            "+0123456789",
            "+8612000005678",
            "13🐾",
            "13800005678\n",
            "+1234567890123456",
        ] {
            assert!(destination(invalid).is_none());
            assert_eq!(mask(invalid), "****");
        }
    }

    #[tokio::test]
    async fn mock_accepts_only_one_destination_and_six_digits() {
        let mock = Provider::from_lookup(|_| Some("mock".into()))
            .unwrap()
            .unwrap();
        assert!(mock.send("+14155550123", "012345").await.is_ok());
        assert!(mock.send("+14155550123", "12345x").await.is_err());
        assert!(mock
            .send("+14155550123,+14155550124", "012345")
            .await
            .is_err());
    }

    #[test]
    fn real_providers_build_signed_posts_and_require_positive_receipts() {
        let client = Client::new();
        for (name, host, receipt) in [
            ("aliyun", "dysmsapi.aliyuncs.com", json!({"Code":"OK"})),
            (
                "tencent",
                "sms.tencentcloudapi.com",
                json!({"Response":{"SendStatusSet":[{"Code":"Ok"}]}}),
            ),
            (
                "twilio",
                "api.twilio.com",
                json!({"status":"queued","sid":"example"}),
            ),
        ] {
            let provider = Provider::from_lookup(|key| {
                Some(match key {
                    "NEKO_SMS_PROVIDER" => name.into(),
                    "NEKO_SMS_TWILIO_ACCOUNT_SID" => format!("AC{}", "a".repeat(32)),
                    _ => "fixture".into(),
                })
            })
            .unwrap()
            .unwrap();
            let req = provider
                .request(&client, "+14155550123", "012345")
                .build()
                .unwrap();
            assert_eq!(req.method(), reqwest::Method::POST);
            assert_eq!(req.url().host_str(), Some(host));
            assert!(req.url().query().is_none());
            assert!(req.headers().contains_key("authorization"));
            assert_eq!(provider.receipt(&receipt), Ok(()));
            assert_eq!(
                provider.receipt(&json!({"message":"private details"})),
                Err(Unavailable)
            );
        }
    }
}
