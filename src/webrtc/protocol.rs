// WebRTC 信令线协议模型与严格白名单编解码模块。
// 职责：定义通话模式、信令动作、客户端上行命令（`Command`）、通话元数据（`Metadata`）
//       以及 Pub/Sub 内部事件帧（`Event`）的解析与封装逻辑。
// 安全约束：对上行命令与下行事件均实施精确键数量校验、UUID 规范化检查及 SDP/ICE 大小上限约束，拒绝任意未知字段。

use super::contract;
use crate::notification_websocket::MAX_SOCKET_ID;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// 通话媒体模式（线协议固定小写 `"voice"` / `"video"`）。
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Voice,
    Video,
}

impl Mode {
    /// 返回用于 Redis Lua 脚本与线协议的小写模式字符串。
    pub(crate) fn wire(self) -> &'static str {
        match self {
            Self::Voice => "voice",
            Self::Video => "video",
        }
    }
}

/// WebRTC 通话状态机动作枚举：前 8 项可由客户端上行信令触发，`Expire` 与 `Disconnect` 仅由服务端内部生命周期触发。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Invite,
    Accept,
    Reject,
    Cancel,
    Offer,
    Answer,
    Ice,
    Hangup,
    Expire,
    Disconnect,
}

impl Action {
    /// 将客户端 WebSocket 消息 `type` 映射为合法的上行动作（刻意不暴露 `Expire`/`Disconnect` 给外部输入）。
    pub(crate) fn from_input(kind: &str) -> Option<Self> {
        Some(match kind {
            "call_invite" => Self::Invite,
            "call_accept" => Self::Accept,
            "call_reject" => Self::Reject,
            "call_cancel" => Self::Cancel,
            "call_sdp_offer" => Self::Offer,
            "call_sdp_answer" => Self::Answer,
            "call_ice" => Self::Ice,
            "call_hangup" => Self::Hangup,
            _ => return None,
        })
    }

    /// 返回传递至 Redis Lua 状态机脚本的动作名称。
    pub(crate) fn redis(self) -> &'static str {
        match self {
            Self::Invite => "invite",
            Self::Accept => "accept",
            Self::Reject => "reject",
            Self::Cancel => "cancel",
            Self::Offer => "offer",
            Self::Answer => "answer",
            Self::Ice => "ice",
            Self::Hangup => "hangup",
            Self::Expire => "expire",
            Self::Disconnect => "disconnect",
        }
    }
}

/// 严格校验规范的小写连字符 UUID 字符串（通过往返比对拒绝大写、无连字符或花括号变体）。
pub(crate) fn uuid(text: &str) -> bool {
    uuid::Uuid::parse_str(text).is_ok_and(|id| id.hyphenated().to_string() == text)
}

/// 校验 JSON 数值为 `1..=MAX_SOCKET_ID` 范围内的精确整数（防范小数或超出 JS 安全整数边界的 ID）。
pub(crate) fn id(value: &Value) -> Option<u64> {
    let value = value.as_f64()?;
    ((1.0..=MAX_SOCKET_ID as f64).contains(&value) && value.fract() == 0.0).then_some(value as u64)
}

/// 返回当前节点 UTC 毫秒时间戳（下限钳制为 0）。
pub(crate) fn timestamp_ms() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

/// 校验 SDP 载荷为非空字符串且字节长度不超过共享契约的 `max_sdp_bytes`。
fn sdp(data: &Map<String, Value>) -> Option<&Value> {
    data.get("sdp").filter(|value| {
        value
            .as_str()
            .is_some_and(|text| !text.is_empty() && text.len() <= contract().max_sdp_bytes)
    })
}

/// 校验 ICE `candidates` 批量载荷：数量在 `1..=max_ice_candidates` 内，每项仅允许
/// `candidate`（必填，字节数受限）、`sdp_mid`（可选，<=128 字符）与 `sdp_mline_index`（可选，0..=65535 整数）。
fn ice(data: &Map<String, Value>) -> Option<&Value> {
    let value = data.get("candidates")?;
    let candidates = value.as_array()?;
    if candidates.is_empty() || candidates.len() > contract().max_ice_candidates {
        return None;
    }
    for candidate in candidates {
        let fields = candidate.as_object()?;
        if fields
            .keys()
            .any(|key| !matches!(key.as_str(), "candidate" | "sdp_mid" | "sdp_mline_index"))
            || !fields.get("candidate")?.as_str().is_some_and(|text| {
                !text.is_empty() && text.len() <= contract().max_ice_candidate_bytes
            })
            || fields
                .get("sdp_mid")
                .is_some_and(|mid| mid.as_str().is_none_or(|value| value.chars().count() > 128))
            || fields.get("sdp_mline_index").is_some_and(|index| {
                index
                    .as_f64()
                    .is_none_or(|value| !(0.0..=65_535.0).contains(&value) || value.fract() != 0.0)
            })
        {
            return None;
        }
    }
    Some(value)
}

/// 经严格校验的客户端上行通话命令，字段借用自原始 JSON 载荷以避免无谓拷贝。
pub(crate) struct Command<'a> {
    pub action: Action,
    pub kind: &'a str,
    pub call_id: &'a str,
    pub conversation: u64,
    pub client: &'a str,
    pub mode: Option<Mode>,
    pub media: Option<(&'static str, &'a Value)>,
}

/// 解析并校验客户端上行信令 JSON：
/// - 顶层必须仅含 `type` 与 `data` 两键；
/// - `data` 必须含 `call_id`、`client_id`、`conversation_id` 及对应动作的专属载荷，拒绝任何额外未定义字段。
pub(crate) fn command(value: &Value) -> Option<Command<'_>> {
    if value.as_object()?.len() != 2 {
        return None;
    }
    let kind = value.get("type")?.as_str()?;
    let action = Action::from_input(kind)?;
    let data = value.get("data")?.as_object()?;
    let call_id = data.get("call_id")?.as_str().filter(|value| uuid(value))?;
    let client = data
        .get("client_id")?
        .as_str()
        .filter(|value| uuid(value))?;
    let conversation = id(data.get("conversation_id")?)?;
    // 按动作类型提取并校验专属负载：Invite 取 mode，Offer/Answer 取 sdp，Ice 取 candidates。
    let (mode, media) = match action {
        Action::Invite => (
            Some(serde_json::from_value(data.get("mode")?.clone()).ok()?),
            None,
        ),
        Action::Offer | Action::Answer => (None, Some(("sdp", sdp(data)?))),
        Action::Ice => (None, Some(("candidates", ice(data)?))),
        _ => (None, None),
    };
    // 精确核对 `data` 键个数（3 个基础键 + 0 或 1 个动作专属键），拦截未知字段注入。
    if data.len() != 3 + usize::from(mode.is_some() || media.is_some()) {
        return None;
    }
    Some(Command {
        action,
        kind,
        call_id,
        conversation,
        client,
        mode,
        media,
    })
}

/// 通话核心元数据，贯穿状态存储与下行信令帧；被叫接听前 `callee_client_id` 为 `None` 且不参与序列化。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Metadata {
    pub call_id: String,
    pub conversation_id: u64,
    pub caller_id: u64,
    pub callee_id: u64,
    pub mode: Mode,
    pub caller_client_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callee_client_id: Option<String>,
}

impl Metadata {
    /// 若 `user` 为本通话的主叫或被叫，则返回其对端用户 ID；非参与者返回 `None`。
    pub(crate) fn peer(&self, user: u64) -> Option<u64> {
        if self.caller_id == user {
            Some(self.callee_id)
        } else if self.callee_id == user {
            Some(self.caller_id)
        } else {
            None
        }
    }

    /// 将元数据封装为标准下行/Pub/Sub JSON 信令帧，按需附加媒体载荷及来源节点 `server_id`。
    pub(crate) fn frame(
        &self,
        kind: &str,
        media: Option<(&str, &Value)>,
        server_id: Option<&str>,
    ) -> Value {
        let mut data = json!(self);
        if let Some((key, value)) = media {
            data[key] = value.clone();
        }
        if let Some(server_id) = server_id.filter(|value| !value.is_empty()) {
            data["server_id"] = server_id.into();
        }
        json!({"type":kind,"timestamp":timestamp_ms(),"data":data})
    }
}

/// 经白名单解析后的 Pub/Sub 下行通话事件，用于频道入口过滤与连接投递门禁校验。
pub(crate) struct Event {
    pub metadata: Metadata,
    pub kind: String,
}

impl Event {
    /// 严格解析并验证来自 Redis Pub/Sub 通道的事件字节流。
    /// 校验顶层三键结构、事件类型白名单、主被叫非同人、必填/可选字段配对及媒体载荷合法性。
    pub(crate) fn parse(body: &[u8]) -> Option<Self> {
        let value: Value = serde_json::from_slice(body).ok()?;
        if value.as_object()?.len() != 3 {
            return None;
        }
        let kind = value.get("type")?.as_str()?;
        // 下行事件类型仅允许 8 种常规通话信令或服务端产生的 `call_timeout`。
        if Action::from_input(kind).is_none() && kind != "call_timeout" {
            return None;
        }
        let timestamp = value.get("timestamp")?.as_f64()?;
        if !(0.0..=MAX_SOCKET_ID as f64).contains(&timestamp) || timestamp.fract() != 0.0 {
            return None;
        }
        let data = value.get("data")?.as_object()?;
        let uuid_field = |name| {
            data.get(name)?
                .as_str()
                .filter(|value| uuid(value))
                .map(str::to_owned)
        };
        let caller_id = id(data.get("caller_id")?)?;
        let callee_id = id(data.get("callee_id")?)?;
        if caller_id == callee_id {
            return None;
        }
        let callee_client_id = if data.contains_key("callee_client_id") {
            Some(uuid_field("callee_client_id")?)
        } else {
            None
        };
        let has_server_id = if let Some(value) = data.get("server_id") {
            if value.as_str().is_none_or(str::is_empty) {
                return None;
            }
            true
        } else {
            false
        };
        let media = match kind {
            "call_sdp_offer" | "call_sdp_answer" => {
                sdp(data)?;
                true
            }
            "call_ice" => {
                ice(data)?;
                true
            }
            _ => false,
        };
        // 接听确认与所有媒体协商帧均已越过响铃阶段，必须携带合法的 `callee_client_id`。
        if (media || kind == "call_accept") && callee_client_id.is_none() {
            return None;
        }
        // 精确比对 `data` 字段总数（6 个固定元数据键 + 可选 callee_client_id / server_id / 媒体键），防多余字段混入。
        if data.len()
            != 6 + usize::from(callee_client_id.is_some())
                + usize::from(has_server_id)
                + usize::from(media)
        {
            return None;
        }
        Some(Self {
            kind: kind.to_owned(),
            metadata: Metadata {
                call_id: uuid_field("call_id")?,
                conversation_id: id(data.get("conversation_id")?)?,
                caller_id,
                callee_id,
                mode: serde_json::from_value(data.get("mode")?.clone()).ok()?,
                caller_client_id: uuid_field("caller_client_id")?,
                callee_client_id,
            },
        })
    }

    /// 判断事件是否为点对点 WebRTC 媒体协商帧（SDP Offer/Answer 或 ICE 候选）。
    pub(crate) fn media(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "call_sdp_offer" | "call_sdp_answer" | "call_ice"
        )
    }
}
