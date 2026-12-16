// 发帖与转发接口的请求体及路径 ID 解析模块。
// 负责将 JSON 对象或表单请求体按 JavaScript 兼容语义标准化为 `PostCreateInput`，
// 并执行可见性、引用互斥、投票/Markdown 适用范围及非空内容等前置校验。
// 上游由发帖与转发 HTTP 处理器调用，下游交由 `create_transaction` 落库，
// 同时向 `update_request` 暴露共享的底层字段解析函数。

use crate::{
    auth::{login::js_trim, sessions::percent_decode},
    httpx::errors::ApiError,
    posts::{
        markdown,
        polls::{parse_draft, Draft},
    },
};
use serde_json::value::RawValue;
use std::collections::BTreeMap;

/// JavaScript `Number.MAX_SAFE_INTEGER`（2^53 - 1），确保跨前后端 JSON 传递 ID 不丢失精度。
const MAX_SAFE_ID: u64 = 9_007_199_254_740_991;
/// 以 `RawValue` 保留原始 JSON 字面量映射，避免反序列化过早拒绝或改写 `1e400` 等合法数值 Token。
type RequestObject = BTreeMap<String, Box<RawValue>>;

/// 经过解析和基础合法性校验后的标准化发帖输入结构。
#[derive(Debug, Clone)]
pub struct PostCreateInput {
    /// 帖子正文文本。
    pub content: String,
    /// 可见性范围：`public`、`followers`、`mentioned` 或 `private`。
    pub visibility: String,
    /// 可选地理位置描述文本。
    pub location: String,
    /// 待关联的媒体资产 ID 列表（以有限浮点数承接 JS 数值输入，事务层再做去重与截断）。
    pub media_ids: Vec<f64>,
    /// 帖子话题标签名称列表（已去除前后 JS 空白并过滤空项）。
    pub tag_names: Vec<String>,
    /// 帖子中 @提及 的用户 ID 列表。
    pub mention_user_ids: Vec<f64>,
    /// 回复目标帖子 ID（与转发、引用 ID 互斥）。
    pub reply_to_post_id: Option<u64>,
    /// 转发目标帖子 ID（与回复、引用 ID 互斥）。
    pub repost_of_post_id: Option<u64>,
    /// 引用目标帖子 ID（与回复、转发 ID 互斥）。
    pub quoted_post_id: Option<u64>,
    /// 可选投票配置草稿（仅普通帖允许携带）。
    pub poll: Option<Draft>,
    /// 可选 Markdown 长文正文（仅普通帖允许携带）。
    pub markdown: Option<String>,
}

// 默认初始化为公开可见的空普通帖输入。
impl Default for PostCreateInput {
    fn default() -> Self {
        Self {
            content: String::new(),
            visibility: "public".into(),
            location: String::new(),
            media_ids: Vec::new(),
            tag_names: Vec::new(),
            mention_user_ids: Vec::new(),
            reply_to_post_id: None,
            repost_of_post_id: None,
            quoted_post_id: None,
            poll: None,
            markdown: None,
        }
    }
}

// 发帖输入的领域辅助方法。
impl PostCreateInput {
    /// 根据互斥的引用字段推导帖子类型字符串（`reply` / `repost` / `quote` / `post`）。
    pub fn post_type(&self) -> &'static str {
        if self.reply_to_post_id.is_some() {
            "reply"
        } else if self.repost_of_post_id.is_some() {
            "repost"
        } else if self.quoted_post_id.is_some() {
            "quote"
        } else {
            "post"
        }
    }
}

/// The caller passes an original URI segment, before percent decoding.
/// 解析并校验路径中的帖子 ID：先执行百分号解码，再校验其为无前导零的安全正整数。
pub fn parse_repost_id(raw: &str) -> Result<u64, ApiError> {
    let decoded = percent_decode(raw).ok_or_else(invalid_id)?;
    canonical_id(&decoded)
}

/// 解析发帖或转发请求体并进行业务不变量校验。
///
/// 当 `repost` 为 `Some(id)` 时表示来自转发端点，此时直接绑定转发原帖 ID 并忽略媒体、标签、
/// 提及与其他引用字段；否则完整解析普通帖/回复/转发/引用参数。
pub fn parse_create_body(
    bytes: &[u8],
    content_type: &str,
    repost: Option<u64>,
) -> Result<PostCreateInput, ApiError> {
    let body = request_object(bytes, content_type)?;
    let mut input = PostCreateInput {
        content: scalar(body.get("content").map(Box::as_ref)).unwrap_or_default(),
        visibility: scalar(body.get("visibility").map(Box::as_ref))
            .unwrap_or_else(|| "public".into()),
        poll: body
            .get("poll")
            .map(|value| parse_draft(value.get()))
            .transpose()?,
        markdown: body
            .get("markdown")
            .map(|value| markdown::parse_raw(value.get()))
            .transpose()?,
        ..PostCreateInput::default()
    };
    // 校验可见性必须属于受支持的四个枚举值。
    if !matches!(
        input.visibility.as_str(),
        "public" | "followers" | "mentioned" | "private"
    ) {
        return Err(ApiError::bad_request("visibility 参数错误"));
    }
    // 转发专用端点快速分支：禁止附带投票或 Markdown，直接绑定路径中的原帖 ID 返回。
    if let Some(id) = repost {
        if input.poll.is_some() {
            return Err(ApiError::bad_request("只有普通帖可以附带投票"));
        }
        if input.markdown.is_some() {
            return Err(markdown::not_allowed());
        }
        input.repost_of_post_id = Some(id);
        return Ok(input);
    }
    // 兼容 snake_case 与 camelCase 双命名风格解析附件、标签、提及与引用关系字段。
    input.media_ids = number_array(field(&body, "media_ids", "mediaIds"));
    input.tag_names = array(field(&body, "tag_names", "tagNames"))
        .iter()
        .filter_map(|value| scalar(Some(value)))
        .map(|value| js_trim(&value).to_owned())
        .filter(|value| !value.is_empty())
        .collect();
    input.mention_user_ids = number_array(field(&body, "mention_user_ids", "mentionUserIds"));
    input.reply_to_post_id = reference(field(&body, "reply_to_post_id", "replyToPostId"))?;
    input.repost_of_post_id = reference(field(&body, "repost_of_post_id", "repostOfPostId"))?;
    input.quoted_post_id = reference(field(&body, "quoted_post_id", "quotedPostId"))?;
    input.location = scalar(body.get("location").map(Box::as_ref)).unwrap_or_default();
    // 回复、转发、引用三类引用字段互斥，最多允许同时存在一个。
    let reference_count = [
        input.reply_to_post_id,
        input.repost_of_post_id,
        input.quoted_post_id,
    ]
    .into_iter()
    .flatten()
    .count();
    if reference_count > 1 {
        return Err(ApiError::bad_request("引用字段只能传一个"));
    }
    // 仅普通帖（非回复/转发/引用）允许附带投票和 Markdown 长文。
    if input.poll.is_some() && input.post_type() != "post" {
        return Err(ApiError::bad_request("只有普通帖可以附带投票"));
    }
    if input.markdown.is_some() && input.post_type() != "post" {
        return Err(markdown::not_allowed());
    }
    // 非纯转发帖必须包含非空白正文或至少一个媒体附件。
    if input.repost_of_post_id.is_none()
        && js_trim(&input.content).is_empty()
        && input.media_ids.is_empty()
    {
        return Err(ApiError::bad_request("content 不能为空"));
    }
    Ok(input)
}

/// 将原始 HTTP 请求体解析为顶层 JSON 对象映射，大小上限 1 MiB。
///
/// 显式拒绝 `text/*` 类型；若为 `application/x-www-form-urlencoded`，则先经表单解析器
/// 转为等价 JSON 对象再统一按 `RawValue` 映射读取。
pub(super) fn request_object(bytes: &[u8], content_type: &str) -> Result<RequestObject, ApiError> {
    let bad = || ApiError::bad_request("请求体必须是 JSON 对象");
    if bytes.len() > 1024 * 1024 {
        return Err(bad());
    }
    let content_type = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if content_type.starts_with("text/") {
        return Err(bad());
    }
    if content_type == "application/x-www-form-urlencoded" {
        let mut headers = http::HeaderMap::new();
        headers.insert(
            http::header::CONTENT_TYPE,
            http::HeaderValue::from_static("application/x-www-form-urlencoded"),
        );
        let form = crate::auth::login::request_body(&headers, bytes)?;
        let json = serde_json::to_vec(&form).map_err(|_| bad())?;
        return serde_json::from_slice(&json).map_err(|_| bad());
    }
    // RawValue preserves valid JSON number tokens such as 1e400, which JS
    // converts to Infinity. from_slice still checks syntax and trailing data.
    serde_json::from_slice(bytes).map_err(|_| bad())
}

/// 从请求对象中优先按主字段名（snake_case）读取，缺失时回退到备用字段名（camelCase）。
pub(super) fn field<'a>(
    body: &'a RequestObject,
    primary: &str,
    fallback: &str,
) -> Option<&'a RawValue> {
    body.get(primary)
        .or_else(|| body.get(fallback))
        .map(Box::as_ref)
}

/// 按 JavaScript 标量字符串化规则提取字符串、布尔或数字字段；对象、数组与 `null` 返回 `None`。
pub(super) fn scalar(value: Option<&RawValue>) -> Option<String> {
    let raw = value?.get();
    match raw.as_bytes().first()? {
        b'"' => serde_json::from_str(raw).ok(),
        b't' | b'f' => Some(raw.to_owned()),
        b'-' | b'0'..=b'9' => {
            // 将 -0 归一化为 "0"，溢出的指数数值归一化为 Infinity/-Infinity，其余用 ryu_js 保持与 JS 一致的格式。
            let number = raw.parse::<f64>().ok()?;
            Some(if number == 0.0 {
                "0".into()
            } else if number == f64::INFINITY {
                "Infinity".into()
            } else if number == f64::NEG_INFINITY {
                "-Infinity".into()
            } else {
                ryu_js::Buffer::new().format(number).to_owned()
            })
        }
        _ => None,
    }
}

/// 将可选的原始 JSON 值解析为原始元素数组；缺失或非数组时回退为空数组。
pub(super) fn array(value: Option<&RawValue>) -> Vec<Box<RawValue>> {
    value
        .and_then(|value| serde_json::from_str(value.get()).ok())
        .unwrap_or_default()
}

/// 从 JSON 数组中提取有限数值列表，兼容 JSON 数字与数字字符串元素，过滤无效项与非有限值。
pub(super) fn number_array(value: Option<&RawValue>) -> Vec<f64> {
    array(value)
        .iter()
        .filter_map(|value| {
            let raw = value.get();
            let number = if raw.starts_with('"') {
                let text: String = serde_json::from_str(raw).ok()?;
                if text.is_empty() {
                    return None;
                }
                string_number(js_trim(&text))?
            } else {
                raw.parse::<f64>().ok()?
            };
            number.is_finite().then_some(number)
        })
        .collect()
}

/// 按 JavaScript `Number(text)` 语义解析十进制及 `0x`/`0o`/`0b` 非十进制数字字符串。
pub(crate) fn string_number(text: &str) -> Option<f64> {
    if text.is_empty() {
        return Some(0.0);
    }
    let bits = if text.starts_with("0x") || text.starts_with("0X") {
        Some(4)
    } else if text.starts_with("0o") || text.starts_with("0O") {
        Some(3)
    } else if text.starts_with("0b") || text.starts_with("0B") {
        Some(1)
    } else {
        None
    };
    match bits {
        Some(bits) => radix_number(&text[2..], bits),
        None => text.parse().ok(),
    }
}

// All JS nondecimal string radices are powers of two. Keep 53 significant
// bits plus guard/sticky bits so arbitrarily long IDs round once, to nearest
// even, instead of accumulating floating-point rounding per digit.
/// 将 2 的幂次进制（二/八/十六进制）数字串精确舍入为 IEEE-754 `f64`（最近偶数舍入）。
fn radix_number(digits: &str, bits_per_digit: u32) -> Option<f64> {
    if digits.is_empty() {
        return None;
    }
    let mut significand = 0_u64;
    let mut bit_count = 0_i32;
    let mut guard = false;
    let mut sticky = false;
    for digit in digits.chars() {
        let digit = digit.to_digit(1 << bits_per_digit)?;
        for shift in (0..bits_per_digit).rev() {
            let bit = (digit >> shift) & 1;
            // 跳过前导零位，仅从最高有效 1 位开始累计 53 位尾数与 guard/sticky 位。
            if bit_count == 0 && bit == 0 {
                continue;
            }
            bit_count += 1;
            match bit_count {
                1..=53 => significand = (significand << 1) | u64::from(bit),
                54 => guard = bit != 0,
                _ => sticky |= bit != 0,
            }
        }
    }
    // 按 IEEE-754 最近偶数规则决定是否向尾数进位。
    if guard && (sticky || significand & 1 != 0) {
        significand += 1;
    }
    Some(significand as f64 * 2_f64.powi((bit_count - 53).max(0)))
}

/// 解析可选的帖子引用 ID 字段。
///
/// 缺失、`null` 或空字符串视为未引用（`Ok(None)`）；非空字符串需满足规范 ID 格式，
/// 数值类型需为 `1..=MAX_SAFE_ID` 范围内的有限整数，否则返回 400 错误。
fn reference(value: Option<&RawValue>) -> Result<Option<u64>, ApiError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let raw = value.get();
    if raw == "null" {
        return Ok(None);
    }
    if raw.starts_with('"') {
        let text: String = serde_json::from_str(raw).map_err(|_| invalid_id())?;
        return if text.is_empty() {
            Ok(None)
        } else {
            canonical_id(&text).map(Some)
        };
    }
    let number = raw.parse::<f64>().map_err(|_| invalid_id())?;
    if number.is_finite() && number >= 1.0 && number <= MAX_SAFE_ID as f64 && number.fract() == 0.0
    {
        Ok(Some(number as u64))
    } else {
        Err(invalid_id())
    }
}

/// 校验字符串是否为规范正整数 ID：无前导零、全 ASCII 数字且处于 `1..=MAX_SAFE_ID` 内。
fn canonical_id(text: &str) -> Result<u64, ApiError> {
    if text.is_empty() || text.starts_with('0') || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid_id());
    }
    text.parse::<u64>()
        .ok()
        .filter(|id| *id > 0 && *id <= MAX_SAFE_ID)
        .ok_or_else(invalid_id)
}

/// 构造统一的 ID 参数错误响应。
fn invalid_id() -> ApiError {
    ApiError::bad_request("id 参数错误")
}
