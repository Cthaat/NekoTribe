// Axum HTTP 请求处理管道中间件集合。
// 由 `app::routes` 与原生认证路由按层级装配，分别负责响应缓存禁用、可观测性与脱敏日志、
// 基于 Redis 的分级准入限流、统一 500 兜底响应、全链路 RequestId 传播及安全响应头加固。

/// API 接口 `Cache-Control: private, no-store` 防缓存中间件。
pub mod cache;
/// 原生指标观测中间件与兼容代理脱敏访问日志中间件。
pub mod logging;
/// 基于 Redis Lua 固定窗口的分级准入限流中间件与配额响应头注入。
pub mod rate_limit;
/// 内部错误兜底响应（HTTP 500 / 业务码 50001）构造辅助。
pub mod recover;
/// `x-request-id` 校验、生成、task-local 传播与响应回传中间件。
pub mod request_id;
/// 浏览器安全响应头（防嗅探、防点击劫持、权限策略与 HSTS）注入中间件。
pub mod security_headers;
