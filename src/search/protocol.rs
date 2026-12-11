use crate::auth::sessions::percent_decode;
use crate::httpx::errors::ApiError;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use chrono::{DateTime, SecondsFormat};
use hmac::{Hmac, Mac};
use icu_normalizer::ComposingNormalizerBorrowed;
use serde_json::{json, Value};
use sha2::Sha256;
use std::{collections::BTreeMap, fmt};

pub const TYPES: [&str; 4] = ["posts", "users", "groups", "tags"];
pub fn invalid() -> ApiError {
    ApiError::bad_request("搜索参数无效")
}

pub fn nfc(s: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc()
        .normalize(s)
        .into_owned()
}

pub fn query_text(raw: &str) -> Result<String, ApiError> {
    let text = nfc(raw.trim());
    (1..=100)
        .contains(&text.chars().count())
        .then_some(text)
        .ok_or_else(invalid)
}

/// A stored key is ASCII folding *after* NFC. Folding can make a starter
/// composable (e.g. J + caron), so normalizing the key again changes its bytes.
pub fn valid_folded_key(key: &str) -> bool {
    if key.trim() != key
        || !(1..=100).contains(&key.chars().count())
        || key.bytes().any(|b| b.is_ascii_uppercase())
    {
        return false;
    }
    let nfc = ComposingNormalizerBorrowed::new_nfc();
    if nfc.is_normalized(key) {
        return true;
    }
    // Each ASCII letter begins a new normalization segment. For a key to
    // have an NFC preimage, each such span must be NFC in one original case.
    let mut start = 0;
    for end in key
        .char_indices()
        .skip(1)
        .filter_map(|(i, c)| c.is_ascii_lowercase().then_some(i))
        .chain(std::iter::once(key.len()))
    {
        let span = &key[start..end];
        if !nfc.is_normalized(span) {
            if !span.as_bytes()[0].is_ascii_lowercase() {
                return false;
            }
            let mut original = span.to_owned();
            original[..1].make_ascii_uppercase();
            if !nfc.is_normalized(&original) {
                return false;
            }
        }
        start = end;
    }
    true
}

pub struct Params(BTreeMap<String, String>);

impl Params {
    pub fn parse(query: Option<&str>, allowed: &[&str]) -> Result<Self, ApiError> {
        let mut values = BTreeMap::new();
        let decode = |s: &str| {
            if s.as_bytes().iter().enumerate().any(|(i, &b)| {
                b == b'%'
                    && !s
                        .as_bytes()
                        .get(i + 1..i + 3)
                        .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
            }) {
                return Err(invalid());
            }
            percent_decode(&s.replace('+', " ")).ok_or_else(invalid)
        };
        for field in query
            .filter(|q| !q.is_empty())
            .into_iter()
            .flat_map(|q| q.split('&'))
        {
            let (name, value) = field.split_once('=').ok_or_else(invalid)?;
            let name = decode(name)?;
            let value = decode(value)?;
            if !allowed.contains(&name.as_str())
                || value.trim().is_empty()
                || values.insert(name, value).is_some()
            {
                return Err(invalid());
            }
        }
        Ok(Self(values))
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(String::as_str)
    }

    pub fn limit(&self) -> Result<usize, ApiError> {
        let raw = self.get("limit").unwrap_or("20");
        if !raw.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid());
        }
        raw.parse()
            .ok()
            .filter(|n| (1..=50).contains(n))
            .ok_or_else(invalid)
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct CursorKey([u8; 32]);
impl fmt::Debug for CursorKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CursorKey [redacted]")
    }
}
impl CursorKey {
    pub fn parse(s: &str) -> Option<Self> {
        let bytes = B64.decode(s).ok()?;
        (B64.encode(&bytes) == s).then_some(Self(bytes.try_into().ok()?))
    }
    fn mac(&self, segment: &str) -> Hmac<Sha256> {
        let mut mac = Hmac::new_from_slice(&self.0).expect("32-byte key");
        mac.update(segment.as_bytes());
        mac
    }
}
pub struct Binding<'a> {
    pub resource: &'a str,
    pub viewer: String,
    pub term: &'a str,
    pub kind: &'a str,
    pub limit: usize,
}
impl Binding<'_> {
    fn payload(&self, last: &Value) -> Value {
        json!([
            1,
            self.resource,
            self.viewer,
            self.term,
            self.kind,
            self.limit,
            last
        ])
    }
    pub fn issue(&self, key: &CursorKey, last: &Value) -> String {
        let segment = B64.encode(self.payload(last).to_string());
        format!(
            "{}.{}",
            segment,
            B64.encode(key.mac(&segment).finalize().into_bytes())
        )
    }
    pub fn consume(&self, key: &CursorKey, token: &str) -> Result<Value, ApiError> {
        if token.len() > 2048 {
            return Err(invalid());
        }
        let (s, tag) = token.split_once('.').ok_or_else(invalid)?;
        key.mac(s)
            .verify_slice(&B64.decode(tag).map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
        let payload: Value = serde_json::from_slice(&B64.decode(s).map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
        let last = payload.get(6).ok_or_else(invalid)?;
        if self.payload(last) != payload {
            return Err(invalid());
        }
        let fields = last.as_array().ok_or_else(invalid)?;
        let valid = match (self.resource, fields.as_slice()) {
            ("search", [kind, class, id]) => {
                kind.as_str().zip(id.as_str()).is_some_and(|(t, id)| {
                    TYPES.contains(&t)
                        && (self.kind == "all" || self.kind == t)
                        && class.as_u64().is_some_and(|v| v <= 2)
                        && if t == "tags" {
                            !id.is_empty() && !id.starts_with('#') && nfc(id) == id
                        } else {
                            id.parse::<u64>()
                                .is_ok_and(|v| v > 0 && v.to_string() == id)
                        }
                })
            }
            ("history", [at, term]) => at.as_str().zip(term.as_str()).is_some_and(|(at, term)| {
                DateTime::parse_from_rfc3339(at)
                    .is_ok_and(|d| d.to_utc().to_rfc3339_opts(SecondsFormat::Micros, true) == at)
                    && valid_folded_key(term)
            }),
            _ => false,
        };
        valid.then(|| last.clone()).ok_or_else(invalid)
    }
}

pub fn highlights(label: &str, term: &str) -> Value {
    let folded = label.to_ascii_lowercase();
    let mut end_byte = 0;
    let mut end_scalar = 0;
    let width = term.chars().count();
    let ranges = folded
        .match_indices(term)
        .map(|(i, _)| {
            let start = end_scalar + label[end_byte..i].chars().count();
            end_scalar = start + width;
            end_byte = i + term.len();
            json!({"start":start,"end":end_scalar})
        })
        .collect::<Vec<_>>();
    Value::Array(ranges)
}
