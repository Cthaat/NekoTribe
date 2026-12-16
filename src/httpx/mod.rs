// API v2 通用 HTTP 协议基础设施模块入口。
// 汇聚错误响应约定、JSON 快捷响应、Oracle 1-based 分页解析、敏感查询参数脱敏以及统一响应信封模型。

/// 统一错误模型 `ApiError` 与业务错误码约定。
pub mod errors;
/// 成功 JSON 响应快捷包装函数。
pub mod json;
/// 分页参数安全解析与 Oracle 1-based 行号区间计算。
pub mod pagination;
/// 请求查询参数敏感键识别与脱敏过滤工具。
pub mod request;
/// API v2 统一响应信封 `V2Response` 与分页元信息 `V2Meta`。
pub mod response;
