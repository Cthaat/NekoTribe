// 全局搜索 v2 领域模块入口。
// 汇总历史持久化、HTTP 路由、查询与游标协议、多数据源权限检索以及热搜滑动窗口子模块，
// 并定义供跨子模块传递底层存储/缓存不可用状态的统一错误标记。

/// 用户搜索历史的 Oracle Schema 校验、幂等写入与键集分页。
pub mod history;
/// 全局搜索 v2 的 Axum HTTP 路由、鉴权与请求处理器。
pub(crate) mod http;
/// 搜索参数解析、Unicode NFC 规范化、HMAC 游标签发校验与高亮区间计算。
pub mod protocol;
/// 帖子/用户/群组/标签多源权限过滤、相关性排序、前缀补全与热搜回表复核。
pub mod sources;
/// 基于 Redis ZSET 的热搜事件记录与 24h/7d 滑动窗口读取。
pub mod trends;

/// 底层依赖（如 Redis 热搜存储）超时或连接异常时的不可用标记，由 HTTP 层映射为 503 响应。
#[derive(Debug)]
pub struct Unavailable;

// HTTP 层与协议层的模块内单元测试。
#[cfg(test)]
mod http_tests;
#[cfg(test)]
mod protocol_tests;
