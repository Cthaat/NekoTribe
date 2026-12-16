// NekoTribe Rust 后端库 crate 根模块。
// 统一注册并组织所有对外暴露的业务域与基础设施模块，以及仅限 crate 内部协作的私有子模块，
// 供可执行入口 `src/main.rs` 与集成测试套件引用。

// 核心平台、应用路由、认证与基础设施模块
pub mod ai;
pub mod app;
pub mod auth;
pub mod b31;
pub mod b32;
pub mod cache;
// 聊天频道与群聊消息域模块
pub mod chat_channel_status;
pub mod chat_channel_write;
pub mod chat_channels;
pub mod chat_groups;
pub mod chat_members;
pub mod chat_message_history;
pub mod chat_message_mutation;
pub mod chat_message_search;
pub mod chat_message_send;
// 聊天室内部投递、子话题、可见性过滤及全局搜索协作模块（仅 crate 内可见）
mod chat_room_delivery;
mod chat_thread;
mod chat_visibility;
mod chat_global_search;
// 配置、内容分析与数据库连接层
pub mod config;
pub mod content_analytics;
pub mod db;
// 一对一私信会话与消息收发域模块
pub mod direct_conversations;
pub mod direct_delete;
pub mod direct_extras;
pub mod direct_history;
pub mod direct_read;
pub mod direct_send;
// 群组治理、成员关系、邀请及群内容读写域模块
pub mod group_admin;
pub mod group_comment_write;
pub mod group_content;
pub mod group_create;
pub mod group_detail;
pub mod group_dissolution;
pub mod group_invite_create;
pub mod group_invite_reads;
pub mod group_invite_response;
pub mod group_list;
pub mod group_member_admission;
pub mod group_member_list;
pub mod group_membership;
pub mod group_ownership;
pub mod group_post_write;
pub mod group_settings;
// 首页信息流 SQL 契约（内部专用）
mod home_feed;
// HTTP 协议封装、安全外链预览与本地实时事件枢纽
pub mod httpx;
pub mod link_preview;
pub mod local_presence;
// 媒体处理、请求中间件与内容审核域模块
pub mod media;
pub mod middleware;
pub mod moderation;
// 通知推送、WebSocket 与未读计数聚合模块
pub mod notification_events;
pub mod notification_source;
pub mod notification_websocket;
pub mod notifications;
mod unread_summary;
pub mod unread_events;
// 可观测性指标（内部专用）、反向代理、推荐反馈与通用领域模块
mod observability;
pub mod proxy;
pub mod recommendation_feedback;
mod sentiment_retirement;
pub mod tags;
pub mod users;
pub mod webrtc;

// 帖子主域、对象存储与全文搜索模块
pub mod posts;
pub mod storage;
pub mod search;
