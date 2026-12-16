// 缓存与实时消息共享的 Redis 键空间常量、标签版本 TTL、Pub/Sub 频道定义及键规范化/哈希工具。
// 被 `api_cache`、`oracle_query_cache`、限流器及 WebSocket 广播模块共同引用，确保全栈键名协议一致。

/// 速率限制计数器的 Redis 键前缀。
pub const RATE_LIMIT_PREFIX: &str = "rate_limit";
/// API 响应缓存键结构版本号，升级此值可整体切换缓存命名空间。
pub const API_CACHE_SCHEMA_VERSION: &str = "1";
/// API 响应体缓存的 Redis 键前缀。
pub const API_CACHE_PREFIX: &str = "nt:api-cache";
/// API 缓存命中统计键的 Redis 前缀。
pub const API_CACHE_HIT_PREFIX: &str = "nt:api-cache-hits";
/// API 缓存失效标签版本号的 Redis 键前缀。
pub const API_CACHE_TAG_PREFIX: &str = "nt:api-cache-tag";
/// API 缓存标签版本号键的默认存活时间（7 天，秒）。
pub const API_CACHE_TAG_TTL_SECONDS: usize = 7 * 24 * 60 * 60;
/// Oracle 查询缓存键结构版本号。
pub const ORACLE_QUERY_CACHE_SCHEMA_VERSION: &str = "2";
/// Oracle 查询结果集缓存的 Redis 键前缀。
pub const ORACLE_QUERY_CACHE_PREFIX: &str = "nt:oracle-query-cache";
/// Oracle 查询缓存命中统计键的 Redis 前缀。
pub const ORACLE_QUERY_CACHE_HIT_PREFIX: &str = "nt:oracle-query-cache-hits";
/// Oracle 查询缓存标签版本号的 Redis 键前缀。
pub const ORACLE_QUERY_CACHE_TAG_PREFIX: &str = "nt:oracle-query-cache-tag";
/// Oracle 查询缓存标签版本号键的默认存活时间（7 天，秒）。
pub const ORACLE_QUERY_CACHE_TAG_TTL_SECONDS: usize = 7 * 24 * 60 * 60;

/// 跨实例 WebSocket 消息分发使用的 Redis Pub/Sub 频道及前缀集合。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RedisChannels {
    /// 全站广播频道。
    pub broadcast: &'static str,
    /// 定向推送至单个用户的频道前缀（后接用户 ID）。
    pub user_prefix: &'static str,
    /// 房间级事件频道前缀（后接房间 ID）。
    pub room_prefix: &'static str,
    /// 聊天频道级消息前缀（后接聊天频道 ID）。
    pub chat_channel_prefix: &'static str,
    /// 在线状态同步频道。
    pub presence: &'static str,
    /// 系统级控制与公告频道。
    pub system: &'static str,
}

/// 全局固定的 WebSocket Redis Pub/Sub 频道命名表。
pub const REDIS_CHANNELS: RedisChannels = RedisChannels {
    broadcast: "ws:broadcast",
    user_prefix: "ws:user:",
    room_prefix: "ws:room:",
    chat_channel_prefix: "ws:chat:channel:",
    presence: "ws:presence",
    system: "ws:system",
};

/// 将任意字符串标准化为安全的 Redis 键片段。
///
/// 统一转为小写 ASCII，保留字母数字与 `_`/`-`，将其余特殊字符与连续分隔符折叠为单个 `:` 并去除首尾冒号；
/// 若清洗后为空字符串则返回兜底标识 `"generic"`，防止拼出空键段。
pub fn normalize_key_part(input: &str) -> String {
    let mut normalized = String::with_capacity(input.len());
    let mut previous_colon = false;

    for ch in input.to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-') {
            normalized.push(ch);
            previous_colon = false;
        } else if ch == ':' {
            // 折叠连续冒号，保持键分段整洁。
            if !previous_colon {
                normalized.push(':');
            }
            previous_colon = true;
        } else if !previous_colon {
            // 将斜杠、空格及其他非安全字符统一映射为单冒号分隔符。
            normalized.push(':');
            previous_colon = true;
        }
    }

    let trimmed = normalized.trim_matches(':').to_string();
    if trimmed.is_empty() {
        "generic".to_string()
    } else {
        trimmed
    }
}

/// 计算输入 UTF-8 字符串的 SHA-256 摘要并返回小写十六进制字符串。
pub fn sha256_hex(input: &str) -> String {
    use sha2::{Digest, Sha256};

    hex::encode(Sha256::digest(input.as_bytes()))
}
