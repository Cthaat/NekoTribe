//! Token codecs and native session revocation with persisted session checks.
// 文件职责：原生认证域根模块，聚合登录、多因素认证、OAuth/Passkey、OTP 限流、注册、密码重置、会话管理及数据库 Schema 就绪检查子模块。
// 上下游交互：供主路由与各业务模块引用认证端点、会话守卫及存储策略；统一重导出 `tokens` 中的核心 JWT 类型。
// 登录、第三方 OAuth 与认证方式子模块。
pub mod login;
pub mod github_oauth;
mod login_methods;
pub mod factor_management;
pub(crate) mod factor_management_transaction;
pub(crate) mod input;
pub mod otp;
mod login_write;
// OTP 发送/尝试限流、Passkey 与密码重置子模块。
pub mod otp_attempt_limit;
pub mod otp_send_limit;
pub mod passkey;
pub mod password_reset;
mod password_reset_transaction;
// Oracle Schema 就绪检测、注册、会话仓储与公共资源 URL 策略子模块。
pub mod readiness;
pub(crate) mod readiness_b23;
pub mod registration;
pub mod session_list;
pub mod session_repository;
pub mod sessions;
pub mod storage_urls;
pub mod tokens;

// 对外重导出高频使用的 JWT 令牌编解码类型，避免调用方穿透子模块路径。
pub use tokens::{IssuedToken, TokenClaims, TokenCodec, TokenError, TokenKind};
