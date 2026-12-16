// 帖子局部编辑请求载荷定义与校验解析模块。
// 核心流程：复用 `create_request::request_object` 将原始 JSON 请求体解码为原始键值表 -> 仅填充请求中显式出现的字段（未出现保持 `None` 即不修改） -> 校验 `visibility` 白名单、`language` 规范格式，兼容解析 snake_case/camelCase 数组字段，并对 `markdown` 区分“省略 / 显式 null 清空 / 替换正文”三种状态。
// 关键不变量：`markdown` 使用 `Option<Option<String>>` 精确区分未修改（`None`）与清空（`Some(None)`）；`language` 裁剪空白后为空时自动回退为 `"zh"`。

use crate::httpx::errors::ApiError;
use serde::Serialize;

/// 帖子局部更新输入结构；各可选字段为 `None` 时表示该项在本次编辑中保持原值不变。
#[derive(Debug, Clone, Default, Serialize)]
pub struct PostUpdateInput {
    /// 可选替换的帖子正文内容。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// 可选替换的可见性范围（`public` / `followers` / `mentioned` / `private`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visibility: Option<String>,
    /// 可选替换的规范化小写语言标签（如 `zh`、`en-us`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    /// 可选替换的位置描述文本。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    /// 可选整体替换的媒体附件 ID 列表（保留原始浮点值交由事务层安全过滤）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_ids: Option<Vec<f64>>,
    /// 可选整体替换的话题标签名列表。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag_names: Option<Vec<String>>,
    /// 可选整体替换的 @ 提及用户 ID 列表。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mention_user_ids: Option<Vec<f64>>,
    /// 可选更新的 Markdown 长文：`None` 表示不改动、`Some(None)` 表示清除、`Some(Some(body))` 表示写入新正文。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub markdown: Option<Option<String>>,
}

/// 按 `Content-Type` 解析并校验帖子编辑请求 JSON 体，产出 `PostUpdateInput`。
pub fn parse_update_body(bytes: &[u8], content_type: &str) -> Result<PostUpdateInput, ApiError> {
    use crate::{
        auth::login::js_trim,
        posts::create_request::{array, field, number_array, request_object, scalar},
    };
    let body = request_object(bytes, content_type)?;
    // 仅当键存在于请求 JSON 中时提取其标量字符串值（显式 `null` 或非标量归一为空串，与旧版 JS 语义保持一致）。
    let text = |name: &str| {
        body.get(name)
            .map(|value| scalar(Some(value.as_ref())).unwrap_or_default())
    };
    let mut input = PostUpdateInput {
        content: text("content"),
        visibility: text("visibility"),
        ..Default::default()
    };
    if input
        .visibility
        .as_ref()
        .is_some_and(|v| !matches!(v.as_str(), "public" | "followers" | "mentioned" | "private"))
    {
        return Err(ApiError::bad_request("visibility 参数错误"));
    }
    // 校验 `language` 格式：裁剪空白后空串回退 `"zh"`，主语言码须为 2 位小写 ASCII 字母，可选连字符后缀须为 2..=7 位小写字母或数字。
    if let Some(value) = text("language") {
        let mut language = js_trim(&value).to_lowercase();
        if language.is_empty() {
            language = "zh".into()
        }
        let (prefix, suffix) = language
            .split_once('-')
            .map_or((language.as_str(), None), |(a, b)| (a, Some(b)));
        if prefix.len() != 2
            || !prefix.bytes().all(|c| c.is_ascii_lowercase())
            || suffix.is_some_and(|s| {
                !(2..=7).contains(&s.len())
                    || !s
                        .bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
            })
        {
            return Err(ApiError::bad_request("language 参数错误"));
        }
        input.language = Some(language);
    }
    input.location = text("location");
    // 兼容解析 snake_case 与 camelCase 数组字段，标签项裁剪 JS 空白并过滤空字符串。
    if let Some(value) = field(&body, "media_ids", "mediaIds") {
        input.media_ids = Some(number_array(Some(value)))
    }
    if let Some(value) = field(&body, "tag_names", "tagNames") {
        input.tag_names = Some(
            array(Some(value))
                .iter()
                .filter_map(|v| scalar(Some(v)))
                .map(|v| js_trim(&v).to_owned())
                .filter(|v| !v.is_empty())
                .collect(),
        )
    }
    if let Some(value) = field(&body, "mention_user_ids", "mentionUserIds") {
        input.mention_user_ids = Some(number_array(Some(value)))
    }
    // `markdown` 显式传 `null` 触发清空（`Some(None)`），否则按严格字符串规则校验非空及 16 KiB 上限。
    if let Some(raw) = body.get("markdown") {
        input.markdown = Some(if raw.get() == "null" {
            None
        } else {
            Some(super::markdown::parse_raw(raw.get())?)
        });
    }
    Ok(input)
}
