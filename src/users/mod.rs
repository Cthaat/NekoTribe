// 用户领域（Users）模块总入口。
// 按职责拆分导出用户资料（公开/个人）、隐私与偏好设置、邮箱变更、账号注销、
// 可见性（屏蔽/静音）、关注关系、搜索与推荐发现、头像管理、处置陈述申诉、账号资源与主页置顶帖等子模块。

/// 查看他人公开用户资料。
pub(crate) mod public_profile;
/// 读取与更新当前登录用户个人资料。
pub(crate) mod self_profile;
/// 用户设置读取与事务底座（含 Schema 就绪校验与默认行确保）。
pub mod settings_read;
/// 用户设置局部更新解析、SQL 构造与在线状态变更广播。
pub mod settings_patch;
/// 邮箱换绑 HTTP 处理器与结果模型。
pub mod email_change;
/// 邮箱换绑原子事务（OTP 核销 + 邮箱更新）。
pub(crate) mod email_change_transaction;
/// 账号注销 HTTP 处理器。
pub(crate) mod account_deletion;
/// 账号注销原子事务实现。
pub(crate) mod account_deletion_transaction;
/// 用户屏蔽（Blocks）与静音（Mutes）管理及共享双锁/鉴权工具。
pub mod visibility;
/// 用户关注/粉丝/互关列表及关注关系写事务。
pub mod follow;
/// 用户搜索与推荐关注列表。
pub mod discovery;
/// 用户头像上传与更新。
pub mod avatar;
/// 账号合规处置陈述记录查询、状态确认与用户申诉。
pub mod statements;
/// 用户关联账号资源（收藏、草稿等）管理。
pub mod account_resources;
/// 个人主页置顶帖读写与路由装配。
pub mod profile_pin;
