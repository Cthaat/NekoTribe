// WebRTC 通话状态机存储抽象与 Redis 默认实现模块。
// 职责：定义通话阶段（`Stage`）、活跃记录（`Record`）、状态迁移请求（`Transition`）、结果枚举（`Outcome`）
//       以及 `Store` 抽象接口与 `RedisStore`。
// 路由机制：当 `durable::enabled()` 为真时，`RedisStore` 透明委托至 `durable` 模块（6 键 B22 持久化 Lua 脚本）；
//           否则执行来自共享契约的传统 3 键临时态 Lua 状态机脚本。

use super::{
    Action, Metadata, Mode, contract,
    protocol::{timestamp_ms, uuid},
};
use crate::notification_websocket::MAX_SOCKET_ID;
use serde::Deserialize;
use std::{future::Future, pin::Pin, sync::OnceLock, time::Duration};

/// WebRTC 通话四阶段有限状态机：响铃 -> 等待主叫 Offer -> 等待被叫 Answer -> 已建立协商连接。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Ringing,
    AwaitOffer,
    AwaitAnswer,
    Connected,
}

/// 存储在 Redis 中的活跃通话快照，包含双方元数据、当前阶段、超时毫秒时间戳及双端 WebSocket 连接绑定。
#[derive(Clone, Debug)]
pub struct Record {
    pub metadata: Metadata,
    pub stage: Stage,
    pub deadline: u64,
    pub caller_connection: String,
    pub callee_connection: Option<String>,
}

impl Record {
    /// 按用户 ID 查询其在该通话中绑定的 `(connection_id, client_id)`；被叫在接听前尚未绑定返回 `None`。
    pub(crate) fn connection(&self, user: u64) -> Option<(&str, &str)> {
        if user == self.metadata.caller_id {
            Some((&self.caller_connection, &self.metadata.caller_client_id))
        } else if user == self.metadata.callee_id {
            Some((
                self.callee_connection.as_deref()?,
                self.metadata.callee_client_id.as_deref()?,
            ))
        } else {
            None
        }
    }

    /// 从 Redis 存储的 JSON 反序列化并强校验通话记录。
    /// 强制验证十进制字符串 ID 范围、UUID、连接标识长度、`deadline` 边界，以及 `Stage` 与被叫绑定成对一致性。
    pub(super) fn decode(raw: &str) -> Result<Self, StoreError> {
        #[derive(Deserialize)]
        struct Raw {
            call_id: String,
            conversation_id: String,
            caller_id: String,
            callee_id: String,
            mode: Mode,
            caller_client_id: String,
            callee_client_id: Option<String>,
            caller_connection: String,
            callee_connection: Option<String>,
            stage: Stage,
            deadline: u64,
        }
        let raw: Raw = serde_json::from_str(raw).map_err(|_| StoreError)?;
        let safe = |text: &str| {
            text.parse::<u64>()
                .ok()
                .filter(|id| (1..=MAX_SOCKET_ID).contains(id))
                .ok_or(StoreError)
        };
        let caller_id = safe(&raw.caller_id)?;
        let callee_id = safe(&raw.callee_id)?;
        let conversation_id = safe(&raw.conversation_id)?;
        let valid_connection = |id: &str| !id.is_empty() && id.len() <= 256;
        if caller_id == callee_id
            || !uuid(&raw.call_id)
            || !uuid(&raw.caller_client_id)
            || !valid_connection(&raw.caller_connection)
            || raw.deadline == 0
            || raw.deadline > MAX_SOCKET_ID
        {
            return Err(StoreError);
        }
        // 核心不变量：响铃阶段不得存在被叫客户端或连接绑定；进入接听后阶段则二者必须成对存在且合法。
        match (&raw.callee_client_id, &raw.callee_connection, raw.stage) {
            (None, None, Stage::Ringing) => {}
            (Some(client), Some(connection), stage)
                if stage != Stage::Ringing && uuid(client) && valid_connection(connection) => {}
            _ => return Err(StoreError),
        }
        Ok(Self {
            metadata: Metadata {
                call_id: raw.call_id,
                conversation_id,
                caller_id,
                callee_id,
                mode: raw.mode,
                caller_client_id: raw.caller_client_id,
                callee_client_id: raw.callee_client_id,
            },
            stage: raw.stage,
            deadline: raw.deadline,
            caller_connection: raw.caller_connection,
            callee_connection: raw.callee_connection,
        })
    }
}

/// 提交至状态机存储的单次流转请求，携带动作、参与者配对及发起方客户端/连接绑定上下文。
#[derive(Clone)]
pub struct Transition {
    pub action: Action,
    pub call_id: String,
    pub conversation: u64,
    pub actor: u64,
    pub peer: u64,
    pub client: String,
    pub connection: String,
    pub mode: Option<Mode>,
}

/// 通话状态机单次流转的归一化结果。
pub enum Outcome {
    /// 流转成功并返回更新后的通话记录（含正常终结时的最后快照）。
    Ok(Record),
    /// 发起呼叫时主叫或被叫已处于其他活跃通话占线中。
    Busy,
    /// 响铃阶段超过 `ring_ms` 自动超时结算（对外广播 `call_timeout`）。
    Timeout(Record),
    /// 接听后的活跃/协商阶段超过 `active_ms` 自动超限结算（对外广播 `call_hangup`）。
    Expired(Record),
    /// 当前阶段不允许该动作或发起方连接/身份无操作权限。
    Denied,
    /// 目标 `call_id` 对应的活跃记录已不存在。
    Missing,
}
/// 底层状态机存储不可用、超时或返回脏数据时的统一错误标记。
#[derive(Debug)]
pub struct StoreError;
/// 对象安全的异步存储返回类型，供 `dyn Store` 统一承载。
pub type StoreFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, StoreError>> + Send + 'a>>;

/// WebRTC 通话状态机存储抽象，便于生产接入 `RedisStore` 并在单元测试中替换为内存桩实现。
pub trait Store: Send + Sync {
    /// 原子执行一次状态流转（新建、推进、终结或超时结算）。
    fn transition(&self, request: Transition) -> StoreFuture<'_, Outcome>;
    /// 按 `call_id` 读取当前活跃通话快照，用于下行投递门禁校验。
    fn current<'a>(&'a self, call_id: &'a str) -> StoreFuture<'a, Option<Record>>;
}

/// 基于 Redis 的默认通话状态存储实现。
pub(crate) struct RedisStore(pub redis::Client);

/// 惰性加载并拼接传统 3 键非持久化模式的共享 Redis Lua 状态机脚本（来自 `webrtc-call-state.json`）。
fn redis_script() -> &'static str {
    #[derive(Deserialize)]
    struct Spec {
        lines: Vec<String>,
    }
    static SCRIPT: OnceLock<String> = OnceLock::new();
    SCRIPT.get_or_init(|| {
        serde_json::from_str::<Spec>(include_str!(
            "../../contracts/requirements/webrtc-call-state.json"
        ))
        .expect("valid shared WebRTC call state script")
        .lines
        .join("\n")
    })
}

/// 依据共享契约前缀构造传统模式下的 `call:{id}` 或 `user:{id}` Redis 键名。
fn redis_key(namespace: &str, id: impl std::fmt::Display) -> String {
    format!("{}{namespace}:{id}", &contract().redis_key_prefix)
}

impl Store for RedisStore {
    fn transition(&self, request: Transition) -> StoreFuture<'_, Outcome> {
        Box::pin(async move {
            // 持久化开关开启时优先路由至 B22 6 键状态机（含服务端时钟与终态队列）。
            if super::durable::enabled() {
                return super::durable::transition(&self.0, request).await;
            }
            // 回退路径：在 1500ms 超时内执行 3 键临时态 Lua 脚本（KEYS: call, actor_user, peer_user）。
            let (status, raw): (String, String) =
                tokio::time::timeout(Duration::from_millis(1500), async {
                    let mut connection = self.0.get_multiplexed_async_connection().await?;
                    redis::cmd("EVAL")
                        .arg(redis_script())
                        .arg(3)
                        .arg(redis_key("call", &request.call_id))
                        .arg(redis_key("user", request.actor))
                        .arg(redis_key("user", request.peer))
                        .arg(request.action.redis())
                        .arg(&request.call_id)
                        .arg(request.conversation)
                        .arg(request.actor)
                        .arg(request.peer)
                        .arg(&request.client)
                        .arg(&request.connection)
                        .arg(request.mode.map(Mode::wire).unwrap_or_default())
                        .arg(timestamp_ms())
                        .arg(contract().ring_ms)
                        .arg(contract().active_ms)
                        .query_async(&mut connection)
                        .await
                })
                .await
                .map_err(|_| StoreError)?
                .map_err(|_: redis::RedisError| StoreError)?;
            match status.as_str() {
                "ok" | "timeout" => {
                    let record = Record::decode(&raw)?;
                    // 二次核验脚本返回的记录确实归属本次请求的 `call_id`、会话及参与者对。
                    if record.metadata.call_id != request.call_id
                        || record.metadata.conversation_id != request.conversation
                        || record.metadata.peer(request.actor) != Some(request.peer)
                    {
                        return Err(StoreError);
                    }
                    Ok(if status == "ok" {
                        Outcome::Ok(record)
                    } else {
                        Outcome::Timeout(record)
                    })
                }
                "busy" => Ok(Outcome::Busy),
                "not_found" => Ok(Outcome::Missing),
                "invalid_state" | "forbidden" => Ok(Outcome::Denied),
                _ => Err(StoreError),
            }
        })
    }

    fn current<'a>(&'a self, call_id: &'a str) -> StoreFuture<'a, Option<Record>> {
        Box::pin(async move {
            // 持久化模式经由 `durable::current` 使用 Redis 服务端时钟过滤过期通话。
            if super::durable::enabled() {
                return super::durable::current(&self.0, call_id).await;
            }
            let raw: Option<String> = tokio::time::timeout(Duration::from_millis(1500), async {
                let mut connection = self.0.get_multiplexed_async_connection().await?;
                redis::cmd("GET")
                    .arg(redis_key("call", call_id))
                    .query_async(&mut connection)
                    .await
            })
            .await
            .map_err(|_| StoreError)?
            .map_err(|_: redis::RedisError| StoreError)?;
            let record = raw.as_deref().map(Record::decode).transpose()?;
            // 校验取回记录中的 `call_id` 与查询键一致，防止键数据错位。
            if record
                .as_ref()
                .is_some_and(|record| record.metadata.call_id != call_id)
            {
                return Err(StoreError);
            }
            Ok(record)
        })
    }
}
