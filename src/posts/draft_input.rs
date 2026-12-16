// 帖子草稿载荷、列表查询条件与定时时间解析及校验模块。
// 核心流程：反序列化无标签 `DraftPayload`（按 `group_id` 为 `null` 或正整数区分普通帖与群组帖） -> 校验原始及规范化后字节上限、字段约束、Markdown 与投票结构 -> 在定时或发布时通过 `DraftPayload::post` 转换为正式发帖输入 `Post`。
// 关键不变量：所有外部 DTO 拒绝未知字段并拒绝在可选字段显式传 `null`；所有数字 ID 均限制在 JS 安全正整数范围内。

use super::{create_request::PostCreateInput, draft_store::contract, markdown, polls};
use crate::{auth::login::js_trim, group_post_write::PostInput, httpx::errors::ApiError};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// JavaScript `Number.MAX_SAFE_INTEGER` 上限，约束草稿中各类正整数 ID。
const MAX_ID: u64 = 9_007_199_254_740_991;

/// 经 `f64` 严格校验的安全正整数 ID 包装类型，拒绝小数、越界与非正数。
#[derive(Clone, Serialize, Deserialize)]
#[serde(try_from = "f64")]
struct JsonId(u64);

impl TryFrom<f64> for JsonId {
    type Error = &'static str;

    fn try_from(number: f64) -> Result<Self, Self::Error> {
        // 仅允许 `[1, 2^53 - 1]` 区间内的无小数整数值。
        if !(1.0..=MAX_ID as f64).contains(&number) || number.fract() != 0.0 {
            return Err("invalid id");
        }
        Ok(Self(number as u64))
    }
}

/// 自定义反序列化适配器：字段出现时必须为有效类型 `T`，用于拒绝在可选字段显式传入 `null`。
fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

/// 普通帖子草稿载荷结构；`group_id` 固定为 `()`（对应 JSON `null`）以和群组草稿互斥匹配。
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Regular {
    group_id: (),
    content: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    visibility: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    media_ids: Option<Vec<JsonId>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    tag_names: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    mention_user_ids: Option<Vec<JsonId>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    location: Option<String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    poll: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    markdown: Option<String>,
}

/// 群组帖子草稿载荷结构；`group_id` 必须为有效群组正整数 ID。
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Group {
    group_id: JsonId,
    content: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    media_urls: Option<Vec<String>>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    is_announcement: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    poll: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    markdown: Option<String>,
}

/// 无标签草稿载荷联合体，依据 `group_id` 是 `null` 还是正整数自动路由至普通草稿或群组草稿。
#[derive(Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum DraftPayload {
    Regular(Regular),
    Group(Group),
}

/// 经草稿转换后可直接提交发布的帖子输入结构，统一封装普通帖与群组帖两条发帖路径。
pub(super) enum Post {
    Regular(PostCreateInput),
    Group { group: u64, input: PostInput },
}

impl Post {
    /// 获取目标帖子附带的投票草稿（如有），用于定时校验截止时间与投票表就绪检查。
    pub(super) fn poll(&self) -> Option<&polls::Draft> {
        match self {
            Self::Regular(input) => input.poll.as_ref(),
            Self::Group { input, .. } => input.poll.as_ref(),
        }
    }

    /// 判断目标帖子是否携带 Markdown 长文，用于定时或发布前检查 Markdown 表就绪状态。
    pub(super) fn has_markdown(&self) -> bool {
        match self {
            Self::Regular(input) => input.markdown.is_some(),
            Self::Group { input, .. } => input.markdown.is_some(),
        }
    }
}

/// 构造统一的草稿载荷 400 参数错误。
fn invalid_payload() -> ApiError {
    ApiError::bad_request("草稿内容参数错误")
}

/// 解析并校验草稿 JSON 载荷；同时校验原始输入与规范化（含投票重写）后的字节长度不超过契约上限。
pub(super) fn parse_payload(raw: &[u8]) -> Result<DraftPayload, ApiError> {
    if raw.len() > contract().max_payload_bytes {
        return Err(invalid_payload());
    }
    let mut payload: DraftPayload = serde_json::from_slice(raw).map_err(|_| invalid_payload())?;
    payload.validate()?;
    // 投票字段在 `validate` 中会被规范化重写，此处二次检查重序列化后的体积上限。
    if serde_json::to_vec(&payload)
        .map_err(|_| invalid_payload())?
        .len()
        > contract().max_payload_bytes
    {
        return Err(invalid_payload());
    }
    Ok(payload)
}

/// 校验可选数组字段长度不超过 `max` 且所有元素满足 `test` 断言。
fn validate_items<T>(values: Option<&Vec<T>>, max: usize, test: impl Fn(&T) -> bool) -> bool {
    values.is_none_or(|values| values.len() <= max && values.iter().all(test))
}

/// 将可选的原始 JSON 投票字段解析为规范化的 `polls::Draft`。
fn poll(value: Option<&Value>) -> Result<Option<polls::Draft>, ApiError> {
    value
        .map(|value| polls::parse_draft(&value.to_string()))
        .transpose()
}

impl DraftPayload {
    /// 返回草稿归属的群组 ID；普通帖草稿返回 `None`。
    pub(super) fn group_id(&self) -> Option<u64> {
        match self {
            Self::Regular(_) => None,
            Self::Group(group) => Some(group.group_id.0),
        }
    }

    /// 校验普通帖或群组帖草稿的所有字段约束，并原地将投票 JSON 规范化为标准格式。
    fn validate(&mut self) -> Result<(), ApiError> {
        let (poll_value, markdown_body) = match self {
            Self::Regular(input) => {
                // 普通草稿约束：正文 <= 4000 字节、可见性枚举合法、媒体 <= 4、标签 <= 20（单项 <= 100 字节）、提及 <= 50、位置 <= 100 字节。
                if input.content.len() > 4000
                    || !input.visibility.as_deref().is_none_or(|value| {
                        matches!(value, "public" | "followers" | "mentioned" | "private")
                    })
                    || !validate_items(input.media_ids.as_ref(), 4, |_| true)
                    || !validate_items(input.tag_names.as_ref(), 20, |tag| tag.len() <= 100)
                    || !validate_items(input.mention_user_ids.as_ref(), 50, |_| true)
                    || !input
                        .location
                        .as_ref()
                        .is_none_or(|location| location.len() <= 100)
                {
                    return Err(invalid_payload());
                }
                (&mut input.poll, input.markdown.as_deref())
            }
            Self::Group(input) => {
                // 群组草稿约束：正文 <= 4000 字节、媒体 URL <= 4 且单条不含逗号（底层以逗号拼接落库，总长度 <= 2000 字节）。
                if input.content.len() > 4000
                    || !validate_items(input.media_urls.as_ref(), 4, |url| {
                        url.len() <= 2000 && !url.contains(',')
                    })
                    || input
                        .media_urls
                        .as_ref()
                        .is_some_and(|urls| urls.join(",").len() > 2000)
                {
                    return Err(invalid_payload());
                }
                (&mut input.poll, input.markdown.as_deref())
            }
        };
        if let Some(body) = markdown_body {
            markdown::validate(body)?;
        }
        // 将解析并规范化（去空白、UTC 毫秒时间）后的投票对象写回载荷，确保持久化格式一致。
        if let Some(draft) = poll(poll_value.as_ref())? {
            *poll_value = Some(serde_json::to_value(draft).map_err(|_| invalid_payload())?);
        }
        Ok(())
    }

    /// 在定时或真正发布草稿前执行可发布性校验（例如正文/媒体不可同时为空），并转换为正式发帖输入 `Post`。
    pub(super) fn post(self) -> Result<Post, ApiError> {
        let ids = |values: Option<Vec<JsonId>>| {
            values
                .unwrap_or_default()
                .into_iter()
                .map(|value| value.0 as f64)
                .collect()
        };
        match self {
            Self::Regular(input) => {
                // 普通帖允许纯媒体无正文，但正文（按 JS 空白裁剪）与媒体列表不可同时为空。
                if js_trim(&input.content).is_empty()
                    && input.media_ids.as_ref().is_none_or(Vec::is_empty)
                {
                    return Err(ApiError::bad_request("content 不能为空"));
                }
                Ok(Post::Regular(PostCreateInput {
                    content: input.content,
                    visibility: input.visibility.unwrap_or_else(|| "public".into()),
                    media_ids: ids(input.media_ids),
                    tag_names: input.tag_names.unwrap_or_default(),
                    mention_user_ids: ids(input.mention_user_ids),
                    location: input.location.unwrap_or_default(),
                    poll: poll(input.poll.as_ref())?,
                    markdown: input.markdown,
                    ..PostCreateInput::default()
                }))
            }
            Self::Group(input) => {
                // 群组帖要求裁剪后的正文非空且不超过 4000 字节，同时过滤空白 URL 并以逗号拼接为存储格式。
                let content = js_trim(&input.content);
                if content.is_empty() || content.len() > 4000 {
                    return Err(ApiError::bad_request("content 参数错误"));
                }
                let urls = input.media_urls.unwrap_or_default();
                let media = urls
                    .iter()
                    .map(|url| js_trim(url))
                    .filter(|url| !url.is_empty())
                    .collect::<Vec<_>>()
                    .join(",");
                if media.len() > 2000 {
                    return Err(ApiError::bad_request("media_urls 参数错误"));
                }
                Ok(Post::Group {
                    group: input.group_id.0,
                    input: PostInput {
                        content: content.into(),
                        media,
                        announcement: input.is_announcement.unwrap_or(false),
                        poll: poll(input.poll.as_ref())?,
                        markdown: input.markdown,
                    },
                })
            }
        }
    }
}

/// 草稿列表游标分页与范围过滤查询参数。
#[derive(Debug, PartialEq, Eq)]
pub struct ListQuery {
    /// 向前翻页游标（返回 `draft_id < before_id` 的记录）。
    pub(super) before_id: Option<u64>,
    /// 归属过滤：`None` 表示全部、`Some(0)` 表示仅普通帖草稿、`Some(id)` 表示指定群组草稿。
    pub(super) group_scope: Option<u64>,
    /// 单页返回条数上限。
    pub(super) limit: usize,
}

/// 解析草稿列表 URL 查询参数，拒绝重复的 `before_id`/`group_id`/`limit` 及越界页大小。
pub(super) fn parse_query(raw: &str) -> Result<ListQuery, ApiError> {
    let url = reqwest::Url::parse(&format!("http://localhost/?{raw}")).expect("fixed URL");
    let mut query = ListQuery {
        before_id: None,
        group_scope: None,
        limit: contract().default_list_limit,
    };
    let mut limit_seen = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "before_id" if query.before_id.is_none() => {
                query.before_id = Some(parse_id(&value, "before_id")?)
            }
            "group_id" if query.group_scope.is_none() => {
                // `group_id=0` 为契约约定的哨兵值，表示仅查询无群组归属的普通帖草稿。
                query.group_scope = Some(if value == "0" {
                    0
                } else {
                    parse_id(&value, "group_id")?
                });
            }
            "limit" if !limit_seen => {
                let limit = parse_id(&value, "limit")?;
                if limit > contract().max_list_limit as u64 {
                    return Err(ApiError::bad_request("limit 参数错误"));
                }
                query.limit = limit as usize;
                limit_seen = true;
            }
            // 已知参数重复出现视为非法请求，其余未知参数静默忽略。
            "before_id" | "group_id" | "limit" => {
                return Err(ApiError::bad_request(format!("{key} 参数错误")))
            }
            _ => {}
        }
    }
    Ok(query)
}

/// 复用群组内容模块的正整数 ID 解析器，确保路径与查询 ID 格式一致。
pub(super) fn parse_id(raw: &str, key: &str) -> Result<u64, ApiError> {
    crate::group_content::parse_content_id(raw, key)
}

/// 解析定时发布请求 JSON 中的 `scheduled_at` 字段，并规范化为 UTC 毫秒级 RFC3339 时间字符串。
pub(super) fn parse_schedule(raw: &[u8]) -> Result<String, ApiError> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Schedule {
        scheduled_at: String,
    }

    let invalid = || ApiError::bad_request("scheduled_at 参数错误");
    let schedule: Schedule = serde_json::from_slice(raw).map_err(|_| invalid())?;
    polls::utc_milliseconds(&schedule.scheduled_at).ok_or_else(invalid)
}
