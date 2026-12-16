//! B3.2 opt-in public OG/SEO meta & backend-isolated strong ETag.
// B3.2 公开 OG/SEO 元数据与后端隔离强 ETag 路由入口模块，按 `RUST_B32_ENABLE` 开关条件装配子路由并注入 CORS 策略。

/// 公开 OG 元数据与强 ETag 协商实现子模块。
pub(crate) mod og_etag;

use crate::auth::sessions::CorsPolicy;
use axum::Router;

/// 根据 B3.2 开关装配公开 OG 元数据路由并挂载给定 CORS 策略；开关关闭时返回空 `Router`。
pub(crate) fn router(cors: CorsPolicy) -> Router {
    if !og_etag::enabled() {
        return Router::new();
    }
    og_etag::router(cors)
}
