// 全局搜索 v2 协议层：负责查询参数白名单解析、Unicode NFC 规范化与大小写折叠键校验、
// 防篡改 HMAC-SHA256 上下文绑定游标编解码，以及搜索命中词的字符级高亮区间计算。
// 上游被 http.rs、sources.rs 与 trends.rs 共同复用，确保协议解析与校验口径全局一致。

use crate::auth::sessions::percent_decode;
use crate::httpx::errors::ApiError;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use chrono::{DateTime, SecondsFormat};
use hmac::{Hmac, Mac};
use icu_normalizer::ComposingNormalizerBorrowed;
use serde_json::{json, Value};
use sha2::Sha256;
use std::{collections::BTreeMap, fmt};

/// 全局搜索支持的实体分类常量；数组顺序同时作为跨分类聚合分页时的固定主排序优先级。
pub const TYPES: [&str; 4] = ["posts", "users", "groups", "tags"];

/// 构造统一的 400 参数无效错误，避免暴露具体校验失败分支。
pub fn invalid() -> ApiError {
    ApiError::bad_request("搜索参数无效")
}

/// 对输入文本执行 Unicode NFC 组合规范化，统一等价字符序列的字节表示以便匹配与去重。
pub fn nfc(s: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc()
        .normalize(s)
        .into_owned()
}

/// 清洗并校验原始查询词：去除首尾空白、执行 NFC 规范化，并限制字符数在 1..=100（匹配数据库 VARCHAR2(100 CHAR) 约束）。
pub fn query_text(raw: &str) -> Result<String, ApiError> {
    let text = nfc(raw.trim());
    (1..=100)
        .contains(&text.chars().count())
        .then_some(text)
        .ok_or_else(invalid)
}

/// 校验规范化折叠搜索键（先 NFC 再 ASCII 小写折叠）的合法性，用于游标和热搜事件防脏数据过滤。
///
/// A stored key is ASCII folding *after* NFC. Folding can make a starter
/// composable (e.g. J + caron), so normalizing the key again changes its bytes.
pub fn valid_folded_key(key: &str) -> bool {
    // 排除含首尾空白、长度越界或残留未折叠 ASCII 大写字母的键。
    if key.trim() != key
        || !(1..=100).contains(&key.chars().count())
        || key.bytes().any(|b| b.is_ascii_uppercase())
    {
        return false;
    }
    let nfc = ComposingNormalizerBorrowed::new_nfc();
    // 快速路径：折叠后本身仍满足 NFC 规范化，无需逐段反推原像。
    if nfc.is_normalized(key) {
        return true;
    }
    // 每个 ASCII 小写字母都会开启新的组合起始段；只有当各非 NFC 分段将首字母还原为大写后满足 NFC，
    // 才能证明该键确实是由合法 NFC 文本经 ASCII 折叠得到的原像。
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

/// 严格解析后的 URL 查询参数集合，拒绝未知参数、空值及重复键。
pub struct Params(BTreeMap<String, String>);

impl Params {
    /// 按允许的参数白名单 `allowed` 严格解析原始 query 字符串。
    pub fn parse(query: Option<&str>, allowed: &[&str]) -> Result<Self, ApiError> {
        let mut values = BTreeMap::new();
        // 严格百分号解码器：显式拒绝残缺或非十六进制的 `%xx` 转义，再按表单规范将 `+` 还原为空格。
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
            // 每个字段必须包含 `=`，且参数名必须在白名单内、值非全空白、同一参数不得重复提交。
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

    /// 获取指定参数名对应的已解码字符串值。
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(String::as_str)
    }

    /// 解析并校验分页条数 `limit`：缺省为 20，仅接受纯 ASCII 无符号整数且限定在 1..=50 之间。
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

/// 用于签发和验签分页游标的 32 字节（256 位）HMAC-SHA256 密钥。
#[derive(Clone, PartialEq, Eq)]
pub struct CursorKey([u8; 32]);
impl fmt::Debug for CursorKey {
    // 对密钥实现脱敏 Debug 输出，避免意外写入诊断日志或 panic 信息。
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CursorKey [redacted]")
    }
}
impl CursorKey {
    /// 从无填充 URL-safe Base64 字符串解析 32 字节密钥，并反向重编码比对以确保规范 Base64 表示。
    pub fn parse(s: &str) -> Option<Self> {
        let bytes = B64.decode(s).ok()?;
        (B64.encode(&bytes) == s).then_some(Self(bytes.try_into().ok()?))
    }
    /// 为编码后的游标载荷段构造 HMAC-SHA256 校验上下文。
    fn mac(&self, segment: &str) -> Hmac<Sha256> {
        let mut mac = Hmac::new_from_slice(&self.0).expect("32-byte key");
        mac.update(segment.as_bytes());
        mac
    }
}

/// 游标绑定上下文：将游标锚点与资源类型、访问者身份、查询词、分类及页大小强绑定，防止跨请求重放。
pub struct Binding<'a> {
    pub resource: &'a str,
    pub viewer: String,
    pub term: &'a str,
    pub kind: &'a str,
    pub limit: usize,
}
impl Binding<'_> {
    /// 组装协议版本为 1 的固定槽位 JSON 数组载荷，用于签发及验签后的全字段等值校验。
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
    /// 将当前上下文与末条锚点 `last` 编码并签名，生成 `<payload_b64>.<mac_b64>` 格式游标。
    pub fn issue(&self, key: &CursorKey, last: &Value) -> String {
        let segment = B64.encode(self.payload(last).to_string());
        format!(
            "{}.{}",
            segment,
            B64.encode(key.mac(&segment).finalize().into_bytes())
        )
    }
    /// 验证客户端传入游标的签名、上下文绑定关系及锚点格式，通过后返回解包出的 `last` 位置数组。
    pub fn consume(&self, key: &CursorKey, token: &str) -> Result<Value, ApiError> {
        // 限制游标总长度上限，防止畸形超长输入消耗 Base64/JSON 解析资源。
        if token.len() > 2048 {
            return Err(invalid());
        }
        // 先验证 HMAC 签名再反序列化 JSON，避免对未认证输入执行结构解析。
        let (s, tag) = token.split_once('.').ok_or_else(invalid)?;
        key.mac(s)
            .verify_slice(&B64.decode(tag).map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
        let payload: Value = serde_json::from_slice(&B64.decode(s).map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
        // 提取索引 6 处的锚点 `last`，并通过重构完整载荷比对一次性校验版本号及所有上下文绑定字段。
        let last = payload.get(6).ok_or_else(invalid)?;
        if self.payload(last) != payload {
            return Err(invalid());
        }
        let fields = last.as_array().ok_or_else(invalid)?;
        // 按资源类型校验锚点字段结构与不变量，防止构造非法位置绕过分页边界。
        let valid = match (self.resource, fields.as_slice()) {
            ("search", [kind, class, id]) => {
                // 搜索游标锚点：[实体类型, 匹配等级(0..=2), 规范化 ID]；标签需 NFC 且无前导 `#`，其余为规范正整数。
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
                // 历史游标锚点：[UTC 微秒级 RFC3339 时间戳, 合法折叠搜索键]。
                DateTime::parse_from_rfc3339(at)
                    .is_ok_and(|d| d.to_utc().to_rfc3339_opts(SecondsFormat::Micros, true) == at)
                    && valid_folded_key(term)
            }),
            _ => false,
        };
        valid.then(|| last.clone()).ok_or_else(invalid)
    }
}

/// 在展示文本 `label` 中计算已小写折叠关键词 `term` 的所有非重叠命中区间，
/// 返回按 Unicode 标量字符索引（左闭右开）表示的 `[{"start": .., "end": ..}]` JSON 数组。
pub fn highlights(label: &str, term: &str) -> Value {
    // ASCII 小写折叠保持 UTF-8 字节长度与字符边界一一对应，因此可在折叠串上检索字节索引再增量换算为字符偏移。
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
