// 应用装配与生命周期管理模块。
// 对外暴露 HTTP 路由总装、优雅停机信号监听及兼容模式共享状态，并将就绪探针实现封装在内部供路由层挂载。

/// `/api/ready` 就绪探针实现，仅在 `app` 模块内部由路由装配器调用。
mod readiness;
/// HTTP 路由总装、启动预检与后台清理任务编排。
pub mod routes;
/// 跨平台进程终止信号（SIGINT / SIGTERM）优雅停机监听。
pub mod shutdown;
/// 兼容代理模式（`BackendMode::Compat`）下共享的配置与 HTTP 客户端状态。
pub mod state;
