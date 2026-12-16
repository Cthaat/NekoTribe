// 兼容代理模式（`BackendMode::Compat`）下的共享应用状态定义。
// 为旧版反向代理处理器集中提供只读环境配置与支持连接池复用的 `reqwest::Client`。

use crate::config::env::AppConfig;

/// 兼容模式路由共享状态，通过 Axum `State` 注入到反向代理与健康检查链路中。
#[derive(Clone, Debug)]
pub struct AppState {
    /// 全局只读应用配置（含旧版上游地址与安全头开关）。
    pub config: AppConfig,
    /// 跨请求复用的异步 HTTP 客户端，避免每次反向代理重复建立连接池。
    pub http_client: reqwest::Client,
}

impl AppState {
    /// 基于给定应用配置初始化兼容模式共享状态与默认 HTTP 客户端。
    pub fn new(config: AppConfig) -> Self {
        Self {
            config,
            http_client: reqwest::Client::new(),
        }
    }
}
