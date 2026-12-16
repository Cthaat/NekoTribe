// 帖子（Posts）领域模块根索引。
// 统一聚合普通帖的列表与详情查询、创建/更新/删除事务、评论与点赞收藏互动、草稿箱与定时发布、投票、Markdown 长文以及 B2.1 编辑历史等子模块。

// 收藏、收藏夹分组筛选与点赞用户列表子模块。
pub(crate) mod bookmark;
pub(crate) mod bookmark_collections;
mod bookmark_filter;
pub(crate) mod bookmark_membership;
pub(crate) mod likers;
// 评论的创建、删除、点赞与列表查询子模块。
pub mod comment_create;
pub mod comment_delete;
pub mod comment_like;
pub mod comments;
// 发帖请求解析、原子建帖事务、通知派发、删帖与详情水合子模块。
pub(crate) mod create;
pub mod create_notification;
pub mod create_request;
pub mod create_transaction;
pub mod delete;
pub(crate) mod detail;
// 帖子草稿与定时发布（输入校验、事务存储、后台定时 worker 及 HTTP 路由）子模块。
pub mod draft_store;
pub mod draft_worker;
mod draft_input;
pub(crate) mod draft_http;
// 帖子点赞、列表查询、Markdown 长文与投票（领域逻辑及 HTTP 路由）子模块。
pub mod like;
pub mod list;
pub mod markdown;
pub mod polls;
pub(crate) mod poll_http;
// 帖子编辑（HTTP 入口、请求解析及原子更新事务）子模块。
pub(crate) mod update;
pub mod update_request;
pub mod update_transaction;

// B2.1 普通帖编辑历史查询与归档/保留/审批擦除生命周期子模块。
pub(crate) mod post_revisions;
pub mod post_revision_lifecycle;
