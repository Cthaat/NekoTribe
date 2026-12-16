//! B3.1 routes (enabled by default; set RUST_B31_ENABLE=0 to disable).
// B3.1 功能批次总入口模块，聚合异步导出、帖子串联与列表、推送订阅及通知偏好三大子模块，
// 并由环境变量 `RUST_B31_ENABLE` 统一控制是否将相关路由挂载到原生 Axum 应用。

/// 账号数据异步导出子模块。
pub mod async_exports;
/// 帖子串联与自定义用户列表子模块。
pub mod lists_threads;
/// Web Push 订阅与通知偏好设置子模块。
pub mod push_prefs;

use crate::auth::sessions::NativeState;
use axum::Router;

/// 检查 B3.1 功能开关是否开启；默认启用，仅在 `RUST_B31_ENABLE=0` 时关闭。
pub fn enabled() -> bool {
    std::env::var("RUST_B31_ENABLE").as_deref() != Ok("0")
}

/// 组装并合并 B3.1 全部子路由；当功能开关关闭时返回空 `Router`。
pub(crate) fn router() -> Router<NativeState> {
    if !enabled() {
        return Router::new();
    }
    push_prefs::router()
        .merge(lists_threads::router())
        .merge(async_exports::router())
}
