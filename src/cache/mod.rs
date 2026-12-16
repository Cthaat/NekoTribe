// 缓存子系统模块入口，统一导出 HTTP API 响应缓存策略、Oracle 查询缓存策略、
// 可降级异步 Redis 连接池以及共享键前缀/标签标准化工具。

/// `/api/v2/` HTTP 响应缓存键、TTL 分层策略与失效标签推导。
pub mod api_cache;
/// Oracle 数据库查询结果缓存资格判定、表名提取与键构造。
pub mod oracle_query_cache;
/// 支持优雅降级与指标上报的异步 Redis 连接池封装。
pub mod redis;
/// 缓存与 WebSocket 共用的 Redis 键前缀、版本常量与哈希/标准化工具。
pub mod tags;
