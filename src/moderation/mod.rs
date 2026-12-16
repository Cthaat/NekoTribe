// 审核子系统模块入口，统一组织申诉、内容/用户队列、处置执行、仪表盘、举报、发布合规校验与封禁到期恢复。
// 各子模块基于 contracts/requirements/moderation-*.json 契约驱动 SQL 与参数校验，并通过 NativeState 仓储层暴露给 HTTP 路由。

/// 申诉列表查询、裁决及审核子系统通用的权限校验与防缓存响应封装。
pub mod appeals;
/// 内容审核队列（帖子维度）筛选分页、附件/举报聚合与可选情感分析信号增强。
pub mod content_queue;
/// 单帖与批量帖子审核处置（通过/驳回/标记/移除/恢复/领取/释放）及通用 ID 解析。
pub mod post_actions;
/// 审核仪表盘统计指标汇总与全局审核配置的读取/批量更新。
pub mod dashboard;
/// 举报提交（reports/create）、举报列表筛选及举报状态流转。
pub mod reports;
/// 用户审核列表查询、累计被举报数聚合及生效中限制状态展示。
pub mod user_queue;
/// 用户账号处置动作（封禁/解封/禁言/解禁/备注）、会话吊销与限制管理。
pub mod user_actions;
/// 内容发布前的账号活跃态与有效禁言限制加锁校验。
pub mod publish_policy;
/// 到期临时封禁的按需解封与后台定时批量巡检恢复。
pub(crate) mod ban_expiry;
