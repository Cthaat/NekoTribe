// 帖子点赞 HTTP 处理与通知正文摘要（`excerpt_json`）工具模块。
// 核心流程：`add` 校验登录态与帖子 ID -> 仓储原子写入点赞记录 -> 仅在本次首次新增点赞时生成、回读水合并按推送偏好广播 `like` 通知 -> 返回附带 `Cache-Control: private, no-store` 的点赞计数响应。
// 关键不变量：`excerpt_json` 完整复刻旧版 JS 的空白折叠与 UTF-16 160 码元截断规则（包含对末尾孤立高代理项的 `\uXXXX` 转义保留），供点赞与发帖通知共用。

use crate::{
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    extract::{Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

/// 帖子或评论点赞状态写入后的返回结果。
#[derive(Clone, Debug, PartialEq)]
pub struct PostLikeOutcome {
    /// 变更后的最新点赞总数。
    pub count: f64,
    /// 本次操作是否实际插入了新点赞记录（`false` 表示重复点赞幂等命中或取消点赞）。
    pub inserted: bool,
}

/// 已落库的点赞通知定位信息，供后续回读水合与条件式实时推送使用。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredLikeNotification {
    /// 通知收件人（被点赞内容作者）用户 ID。
    pub recipient: u64,
    /// 新创建的通知主键 ID。
    pub id: u64,
    /// 收件人是否启用了实时推送。
    pub push_enabled: bool,
}

/// 判断字符是否属于 ECMAScript 规范空白或行终止符，保证与旧版 JS 正则 `\s+` 折叠行为一致。
fn js_whitespace(c: char) -> bool {
    matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}')
}

/// 将可选正文折叠为单行并按 UTF-16 码元上限 160 截断，返回可直接嵌入 JSON 元数据的字面量片段。
/// - `None` 或空串返回 `"null"`；
/// - 截断处若恰好切在代理对的前半部分（高代理项 `0xD800..=0xDBFF`），手动拼出 `\uXXXX...` 以与 JS `String.prototype.slice(0, 160)` 保持逐字符一致。
pub fn excerpt_json(content: Option<&str>) -> String {
    let Some(content) = content.filter(|s| !s.is_empty()) else {
        return "null".into();
    };
    // 跳过首尾空白并将内部连续 JS 空白字符折叠为单个 ASCII 空格。
    let mut compact = String::new();
    let mut space = false;
    for ch in content.chars() {
        if js_whitespace(ch) {
            space = !compact.is_empty();
            continue;
        }
        if space {
            compact.push(' ');
            space = false
        }
        compact.push(ch);
    }
    let units: Vec<u16> = compact.encode_utf16().collect();
    if units.len() <= 160 {
        return serde_json::to_string(&compact).expect("string encoding");
    }
    let head = &units[..160];
    // 第 160 个 UTF-16 码元为高代理项时无法构成合法 Rust UTF-8 串，需单独序列化前 159 码元再手工补全 `\uXXXX...`。
    if (0xd800..=0xdbff).contains(&head[159]) {
        let mut prefix =
            serde_json::to_string(&String::from_utf16(&head[..159]).expect("valid prefix"))
                .expect("string encoding");
        prefix.pop();
        return format!("{prefix}\\u{:04x}...\"", head[159]);
    }
    serde_json::to_string(&(String::from_utf16(head).expect("valid prefix") + "..."))
        .expect("string encoding")
}

/// 帖子点赞 HTTP 处理器：写入点赞状态、在首次点赞时触发点赞通知，并返回最新计数与防缓存头。
pub(crate) async fn add(
    State(state): State<NativeState>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let (viewer, id) = super::bookmark::interaction_identity(&state, &raw, &headers).await?;
    let result = state
        .repository
        .add_post_like(viewer, id)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .ok_or_else(|| ApiError::not_found("帖子不存在"))?;
    // 仅在首次成功插入点赞记录时准备并推送通知，重复点赞幂等跳过。
    if result.inserted {
        if let Some(stored) = state
            .repository
            .prepare_post_like_notification(viewer, id)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?
        {
            if let Some(mut notification) = state
                .repository
                .read_notification(stored.recipient, stored.id)
                .await
                .map_err(|_| ApiError::server_error("服务器内部错误"))?
            {
                // 水合触发者资料与头像地址，再按收件人推送偏好尝试广播实时事件。
                crate::notifications::hydrate_notification(
                    &state,
                    stored.recipient,
                    &mut notification,
                )
                .await?;
                if stored.push_enabled {
                    let mut data = Map::new();
                    data.insert("notification".into(), notification);
                    data.insert("notification_type".into(), Value::String("like".into()));
                    let sent = match &state.notification_publisher {
                        Some(publisher) => publisher
                            .publish(stored.recipient, "notification_created", &data)
                            .await
                            .is_ok(),
                        None => false,
                    };
                    if !sent {
                        eprintln!("notification delivery unavailable");
                    }
                }
            }
        }
    }
    let mut response = Json(V2Response::ok(
        json!({"post_id":id,"is_liked":true,"likes_count":result.count}),
    ))
    .into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, no-store"),
    );
    Ok(response)
}
