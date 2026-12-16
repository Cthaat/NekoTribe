// 原生 Rust 后端认证会话核心与总路由装配模块。
// 职责：定义跨领域持久化抽象 `SessionRepository`、应用共享状态 `NativeState` 与全部 `/api/v2/*`、
// `/_ws` 路由及中间件栈，并实现当前令牌注销 (`logout`)、Refresh Token 原子轮换 (`refresh`)、
// 会话撤销 (`revoke`) 与 CORS 跨域校验。
// 关键不变量：Refresh 轮换依赖旧哈希的单行原子比对防重放；凭据提取遵循 Cookie 优先且防御
// `text/*` 简单跨站请求与重复表单参数；注销及撤销自身会话时强制清理双认证 Cookie。

use crate::{
    auth::{IssuedToken, TokenClaims, TokenCodec, TokenKind},
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::Body,
    extract::{MatchedPath, OriginalUri, State},
    http::{HeaderMap, HeaderValue, Request, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Json, Router,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, OnceLock},
};

/// 仓储层不可用错误；底层存储异常或测试桩未实现对应方法时返回，由路由层统一映射为服务端错误响应。
#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("session store unavailable")]
pub struct SessionStoreError;

/// 仓储异步接口的对象安全 `Future` 别名，支持以 `Arc<dyn SessionRepository>` 注入路由状态。
pub type StoreFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, SessionStoreError>> + Send + 'a>>;

/// 原生 HTTP 服务统一持久化仓储契约。
/// 除核心会话控制方法（`touch`、`revoke`、`revoke_others`）必须实现外，其余各领域方法均提供默认实现
/// （通常返回 `Err(SessionStoreError)`，少数附件读取方法提供空值降级），方便测试替身按需覆盖。
pub trait SessionRepository: Send + Sync {
    // --- 未读汇总与实时推送受众 ---
    fn summary_recipients(
        &self,
        _audience: crate::unread_events::Audience,
        _after: u64,
    ) -> StoreFuture<'_, Vec<u64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn unread_summary(&self, _viewer: u64, _accounts: String) -> StoreFuture<'_, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }

    // --- 第三方 OAuth、Passkey 与按 ID 查账号 ---
    fn github_oauth(
        &self,
        _operation: crate::auth::github_oauth::Operation,
    ) -> StoreFuture<'_, crate::auth::github_oauth::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }

    fn passkey(
        &self,
        _operation: crate::auth::passkey::Operation,
    ) -> StoreFuture<'_, crate::auth::passkey::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }

    fn login_account_by_id(
        &self,
        _user: u64,
    ) -> StoreFuture<'_, Option<crate::auth::login::LoginAccount>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 个人 AI 提供商配置 ---
    fn personal_ai_provider(
        &self,
        _user: u64,
        _operation: crate::ai::user_provider::Operation,
    ) -> StoreFuture<
        '_,
        Result<Option<crate::ai::user_provider::Record>, crate::ai::user_provider::Error>,
    > {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 审核队列、处置动作、举报与申诉管理 ---
    fn moderate_user(
        &self,
        _viewer: u64,
        _input: crate::moderation::user_actions::Input,
        _storage: crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'_, crate::moderation::user_actions::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn moderate_posts(
        &self,
        _viewer: u64,
        _input: crate::moderation::post_actions::Input,
        _storage: crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'_, crate::moderation::post_actions::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn moderation_sentiment_samples(
        &self,
        _viewer: u64,
        _ids: Vec<i64>,
    ) -> StoreFuture<'_, Vec<crate::moderation::content_queue::SentimentSample>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn moderation_content(
        &self,
        _viewer: u64,
        _filters: crate::moderation::content_queue::Filters,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn moderation_users(
        &self,
        _filters: crate::moderation::user_queue::Filters,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn moderation_dashboard(
        &self,
        _actor: u64,
        _operation: crate::moderation::dashboard::Operation,
    ) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn moderation_report(
        &self,
        _viewer: u64,
        _operation: crate::moderation::reports::Operation,
    ) -> StoreFuture<'_, crate::moderation::reports::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn moderation_appeal(
        &self,
        _viewer: u64,
        _operation: crate::moderation::appeals::Operation,
    ) -> StoreFuture<'_, crate::moderation::appeals::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 账户陈述、配额导出、主页置顶、AI 运维及用户发现 ---
    fn account_statements(
        &self,
        _actor: u64,
        _query: crate::users::statements::StatementQuery,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn account_resources(
        &self,
        _actor: u64,
        _query: crate::users::account_resources::ResourceQuery,
    ) -> StoreFuture<'_, Vec<crate::db::row::DbRow>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn profile_pin(
        &self,
        _actor: u64,
        _operation: crate::users::profile_pin::Operation,
    ) -> StoreFuture<'_, crate::users::profile_pin::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn ai_operations_data(
        &self,
    ) -> StoreFuture<'_, (Vec<crate::db::row::DbRow>, Vec<crate::db::row::DbRow>)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn write_account_statement(
        &self,
        _actor: u64,
        _target: u64,
        _write: crate::users::statements::StatementWrite,
    ) -> StoreFuture<'_, crate::users::statements::WriteOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn discover_users(
        &self,
        _viewer: u64,
        _query: crate::users::discovery::DiscoveryQuery,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn write_recommendation_feedback(
        &self,
        _actor: u64,
        _input: crate::recommendation_feedback::FeedbackInput,
    ) -> StoreFuture<'_, crate::recommendation_feedback::FeedbackOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 内容分析、点赞列表、关注关系与拉黑/静音可见性 ---
    fn read_content_analytics(
        &self,
        _viewer: u64,
        _id: u64,
        _kind: crate::content_analytics::AnalyticsKind,
    ) -> StoreFuture<'_, crate::content_analytics::AnalyticsOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_post_likers(
        &self,
        _viewer: u64,
        _post_id: u64,
        _page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, Option<(Vec<serde_json::Value>, i64)>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_user_follows(
        &self,
        _actor: u64,
        _target: u64,
        _kind: &'static str,
        _page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn write_user_follow(
        &self,
        _actor: u64,
        _target: u64,
        _remove: bool,
    ) -> StoreFuture<'_, crate::users::follow::FollowOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn prepare_follow_notification(
        &self,
        _actor: u64,
        _target: u64,
    ) -> StoreFuture<'_, Option<u64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_user_visibility(
        &self,
        _viewer: u64,
        _kind: crate::users::visibility::Kind,
        _page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, i64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn write_user_visibility(
        &self,
        _actor: u64,
        _target: u64,
        _kind: crate::users::visibility::Kind,
        _remove: bool,
        _expiry: Option<String>,
    ) -> StoreFuture<'_, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 群组邀请、治理、群帖/群评、动态流、设置与成员关系 ---
    fn respond_group_invite(
        &self,
        _viewer: u64,
        _invite: u64,
        _accept: bool,
    ) -> StoreFuture<'_, crate::group_invite_response::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn create_group_invite(
        &self,
        _viewer: u64,
        _group: u64,
        _input: crate::group_invite_create::Input,
    ) -> StoreFuture<'_, crate::group_invite_create::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_group_invites<'a>(
        &'a self,
        _viewer: u64,
        _request: crate::group_invite_reads::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_invite_reads::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn group_administration<'a>(
        &'a self,
        _viewer: u64,
        _group: u64,
        _operation: crate::group_admin::Operation,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_admin::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn write_group_comment<'a>(
        &'a self,
        _actor: u64,
        _input: crate::group_comment_write::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_comment_write::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn group_comment_recipients(
        &self,
        _actor: u64,
        _group: u64,
        _post: u64,
        _comment: u64,
    ) -> StoreFuture<'_, Vec<crate::group_post_write::Recipient>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn write_group_post<'a>(
        &'a self,
        _actor: u64,
        _input: crate::group_post_write::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_post_write::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn group_post_recipients(
        &self,
        _actor: u64,
        _group: u64,
        _post: u64,
    ) -> StoreFuture<'_, Vec<crate::group_post_write::Recipient>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_group_content<'a>(
        &'a self,
        _viewer: u64,
        _request: crate::group_content::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_content::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_group_activity<'a>(
        &'a self,
        _viewer: u64,
        _page: crate::auth::session_list::SessionPage,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_content::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn create_group<'a>(
        &'a self,
        _actor: u64,
        _input: crate::group_settings::Patch,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn patch_group_settings<'a>(
        &'a self,
        _viewer: u64,
        _group: u64,
        _patch: crate::group_settings::Patch,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_settings::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn dissolve_group(
        &self,
        _actor: u64,
        _group: u64,
    ) -> StoreFuture<'_, crate::group_dissolution::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn transfer_group_ownership(
        &self,
        _actor: u64,
        _group: u64,
        _target: u64,
    ) -> StoreFuture<'_, crate::group_ownership::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn manage_group_admission(
        &self,
        _viewer: u64,
        _group: u64,
        _target: u64,
        _action: crate::group_member_admission::Action,
    ) -> StoreFuture<'_, crate::group_member_admission::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_group_members<'a>(
        &'a self,
        _viewer: u64,
        _group: u64,
        _request: crate::group_member_list::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_member_list::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn change_group_membership(
        &self,
        _user: u64,
        _group: u64,
        _change: crate::group_membership::Change,
    ) -> StoreFuture<'_, crate::group_membership::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_groups<'a>(
        &'a self,
        _viewer: u64,
        _request: crate::group_list::Request,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_list::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn group_detail<'a>(
        &'a self,
        _viewer: u64,
        _key: crate::group_detail::GroupLookup,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_detail::GroupDetail> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 群聊成员、频道管理与频道消息读写 ---
    fn list_chat_members<'a>(
        &'a self,
        _user: u64,
        _group: u64,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, Option<Vec<serde_json::Value>>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn mutate_chat_message<'a>(
        &'a self,
        _user: u64,
        _id: u64,
        _change: crate::chat_message_mutation::Change,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_mutation::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn send_chat_message<'a>(
        &'a self,
        _user: u64,
        _channel: u64,
        _input: crate::chat_message_send::Input,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_send::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_chat_messages<'a>(
        &'a self,
        _user: u64,
        _channel: u64,
        _page: crate::auth::session_list::SessionPage,
        _search: crate::chat_message_search::Search,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::chat_message_history::History> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn set_chat_channel_status(
        &self,
        _user: u64,
        _channel: u64,
        _operation: crate::chat_channel_status::Operation,
    ) -> StoreFuture<'_, crate::chat_channel_status::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn write_chat_channel(
        &self,
        _user: u64,
        _id: u64,
        _change: crate::chat_channel_write::Change,
    ) -> StoreFuture<'_, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_chat_groups(
        &self,
        _viewer: u64,
        _page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, (Vec<serde_json::Value>, u64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_chat_channels(
        &self,
        _user: u64,
        _group: u64,
    ) -> StoreFuture<'_, Option<Vec<serde_json::Value>>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 私信会话、消息收发、已读游标与实时投递鉴权 ---
    fn list_direct_conversations<'a>(
        &'a self,
        _viewer: u64,
        _conversation: u64,
        _page: crate::auth::session_list::SessionPage,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn create_direct_conversation<'a>(
        &'a self,
        _viewer: u64,
        _target: u64,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_conversations::ConversationCreation> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn send_direct_message<'a>(
        &'a self,
        _sender: u64,
        _conversation: u64,
        _content: &'a str,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_send::DirectSend> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 发送带扩展属性（如回复/附件）的私信；默认降级实现仅接受纯文本并委托给 `send_direct_message`。
    fn send_direct_message_with_extras<'a>(
        &'a self,
        sender: u64,
        conversation: u64,
        input: crate::direct_send::Input,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_send::DirectSend> {
        Box::pin(async move {
            // 若调用包含默认实现无法处理的非纯文本负载，则回退为仓储不可用错误。
            let content = input.plain_content().ok_or(SessionStoreError)?;
            self.send_direct_message(sender, conversation, content, storage)
                .await
        })
    }
    fn direct_message_extras(
        &self,
        _viewer: u64,
        _conversation: u64,
        _message: u64,
        _operation: crate::direct_extras::Operation,
    ) -> StoreFuture<'_, crate::direct_extras::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn direct_notification(
        &self,
        _user: u64,
        _id: u64,
    ) -> StoreFuture<'_, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_direct_history(
        &self,
        _viewer: u64,
        _conversation: u64,
        _page: crate::auth::session_list::SessionPage,
        _mark_read: bool,
        _search: crate::chat_message_search::Search,
    ) -> StoreFuture<'_, crate::direct_history::DirectHistory> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn direct_read_status(
        &self,
        _user: u64,
        _conversation: u64,
        _cursor: Option<u64>,
    ) -> StoreFuture<'_, crate::direct_read::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn direct_typing_peer(&self, _user: u64, _conversation: u64) -> StoreFuture<'_, Option<u64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// WebSocket 推送私信已读回执前的接收权限校验，防止跨会话泄露已读游标。
    fn can_deliver_direct_read(
        &self,
        _user: u64,
        _conversation: u64,
        _reader: u64,
        _cursor: u64,
    ) -> StoreFuture<'_, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 校验用户是否具备订阅或读取指定群聊频道消息的权限。
    fn can_read_chat_channel(&self, _user_id: u64, _channel_id: u64) -> StoreFuture<'_, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// WebSocket 推送私信创建/撤回事件前的可见性校验，确保仅向合法会话参与者投递。
    fn can_deliver_direct_message(
        &self,
        _user: u64,
        _conversation: u64,
        _message: u64,
        _deleted: bool,
    ) -> StoreFuture<'_, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn delete_direct_message(
        &self,
        _user: u64,
        _conversation: u64,
        _message: u64,
    ) -> StoreFuture<'_, crate::direct_delete::DirectDelete> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 2FA 因子管理、账号注销、AI 对话与用户设置 ---
    fn apply_factor_mutation<'a>(
        &'a self,
        _user: u64,
        _mutation: &'a crate::auth::factor_management::FactorMutation,
    ) -> StoreFuture<'a, crate::auth::factor_management::FactorOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn account_credential(
        &self,
        _user: u64,
    ) -> StoreFuture<'_, Option<crate::auth::login::LoginAccount>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn delete_account_atomic<'a>(
        &'a self,
        _user: u64,
        _old: &'a str,
        _new: &'a str,
    ) -> StoreFuture<'a, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn ai_conversation(
        &self,
        _user: u64,
        _operation: crate::ai::conversation_store::AiOperation,
        _policy: crate::ai::conversation_store::ModerationPolicy,
    ) -> StoreFuture<'_, Result<serde_json::Value, crate::ai::conversation_store::Error>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn user_presence(&self, _user: u64) -> StoreFuture<'_, serde_json::Value> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn patch_user_settings<'a>(
        &'a self,
        _user: u64,
        _patch: &'a crate::users::settings_patch::SettingsPatch,
    ) -> StoreFuture<'a, crate::users::settings_read::SettingsRead> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn get_user_settings(
        &self,
        _user: u64,
    ) -> StoreFuture<'_, crate::users::settings_read::SettingsRead> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 媒体上传预检、原子落库、头像替换、私有媒体读取与 AI 视觉描述 ---
    fn preflight_private_media_upload(&self) -> StoreFuture<'_, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn preflight_media_preview_columns(&self) -> StoreFuture<'_, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // An error means the commit outcome may be unknown; callers must retain the object.
    /// 原子写入媒体元数据记录；若返回错误代表事务提交状态未知，调用方必须保留对象存储文件避免误删。
    fn create_media_atomic<'a>(
        &'a self,
        _input: &'a crate::media::upload_transaction::MediaUpload,
        _policy: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::media::upload_transaction::MediaUploadOutcome<serde_json::Value>>
    {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn replace_user_avatar(
        &self,
        _input: crate::users::avatar::AvatarUpload,
    ) -> StoreFuture<'_, crate::media::upload_transaction::MediaUploadOutcome<i64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn delete_media(
        &self,
        _user: u64,
        _id: f64,
    ) -> StoreFuture<'_, crate::media::delete::MediaDeleteOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn lookup_private_media(
        &self,
        _viewer_id: i64,
        _media_id: i64,
    ) -> StoreFuture<'_, crate::media::private_read::Lookup> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn owned_vision_image(
        &self,
        _viewer: i64,
        _media_id: i64,
    ) -> StoreFuture<'_, Option<crate::media::vision::Asset>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn update_media_alt_text(
        &self,
        _viewer: i64,
        _media_id: i64,
        _alt: Option<String>,
    ) -> StoreFuture<'_, crate::media::vision::AltTextUpdate> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 帖子原子写入与提及/回复通知构建 ---
    fn update_post_atomic<'a>(
        &'a self,
        _actor: u64,
        _id: u64,
        _input: &'a crate::posts::update_request::PostUpdateInput,
    ) -> StoreFuture<'a, crate::posts::update_transaction::PostUpdate> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn delete_post<'a>(
        &'a self,
        _user: u64,
        _id: u64,
    ) -> StoreFuture<'a, crate::posts::delete::PostDelete> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn create_post_atomic<'a>(
        &'a self,
        _actor: u64,
        _input: &'a crate::posts::create_request::PostCreateInput,
    ) -> StoreFuture<'a, crate::posts::create_transaction::PostCreation> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn post_create_actor_name(&self, _actor: u64) -> StoreFuture<'_, String> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn post_create_source_author(&self, _post: u64) -> StoreFuture<'_, Option<u64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn post_create_excerpt(&self, _post: u64) -> StoreFuture<'_, String> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn resolve_post_mention_recipient(&self, _user: f64) -> StoreFuture<'_, Option<u64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn store_post_create_notification<'a>(
        &'a self,
        _input: &'a crate::posts::create_notification::PostNoticeInput,
    ) -> StoreFuture<'a, Option<crate::auth::session_repository::StoredNotification>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 邮箱换绑、密码重置、新用户注册与 OTP 验证码状态机 ---
    fn email_in_use<'a>(&'a self, _user: u64, _email: &'a str) -> StoreFuture<'a, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn change_email_atomic<'a>(
        &'a self,
        _user: u64,
        _email: &'a str,
        _id: &'a str,
        _hash: &'a str,
    ) -> StoreFuture<'a, crate::users::email_change::EmailChange> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn reset_password_atomic<'a>(
        &'a self,
        _email: &'a str,
        _id: &'a str,
        _otp_hash: &'a str,
        _new_hash: &'a str,
    ) -> StoreFuture<'a, u64> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn registration_otp<'a>(&'a self, _email: &'a str, _id: &'a str) -> StoreFuture<'a, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn registration_exists<'a>(
        &'a self,
        _email: &'a str,
        _username: &'a str,
    ) -> StoreFuture<'a, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn registration_next_id<'a>(&'a self) -> StoreFuture<'a, u64> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn registration_insert<'a>(
        &'a self,
        _record: &'a crate::auth::registration::RegistrationRecord,
        _verification_id: &'a str,
    ) -> StoreFuture<'a, crate::auth::registration::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn otp_next_id<'a>(&'a self) -> StoreFuture<'a, u64> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn otp_insert<'a>(&'a self, _event: &'a crate::auth::otp::OtpEvent) -> StoreFuture<'a, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn otp_lookup<'a>(
        &'a self,
        _account: &'a str,
        _kind: &'a str,
        _id: &'a str,
    ) -> StoreFuture<'a, Option<String>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn otp_mark<'a>(&'a self, _id: &'a str) -> StoreFuture<'a, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn otp_verified_at<'a>(&'a self, _id: &'a str) -> StoreFuture<'a, Option<String>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 核心会话生命周期管理（`touch`/`revoke`/`revoke_others` 为必选实现）与登录/就绪检查 ---
    /// 校验 Access Token 对应的会话在存储中仍有效（未撤销且 `jti` 匹配）并刷新活跃时间；返回 1 表示有效。
    fn touch<'a>(&'a self, claims: &'a TokenClaims) -> StoreFuture<'a, u64>;
    /// 撤销指定用户的单个会话，返回受影响行数（0 表示会话不存在或无权操作）。
    fn revoke<'a>(&'a self, user_id: u64, id: &'a str) -> StoreFuture<'a, u64>;
    /// 撤销指定用户除 `current` 以外的所有其他活跃会话，返回被撤销会话数量。
    fn revoke_others<'a>(&'a self, user_id: u64, current: &'a str) -> StoreFuture<'a, u64>;
    /// 分页查询当前用户的活跃会话列表及其总数。
    fn list_sessions<'a>(
        &'a self,
        _user_id: u64,
        _page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'a, (Vec<crate::auth::session_list::SessionItem>, u64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_notifications<'a>(
        &'a self,
        _user: u64,
        _query: &'a crate::notifications::NotificationQuery,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 根据已验证的 Refresh 哈希或 Access `jti` 撤销当前会话，用于 `logout` 流程。
    fn revoke_current<'a>(
        &'a self,
        _user_id: u64,
        _session: &'a str,
        _credential: &'a SessionCredential,
    ) -> StoreFuture<'a, u64> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 原子轮换会话令牌：仅当 `old_refresh_hash` 匹配当前有效记录时写入新哈希与新 `access_jti`，返回 1 表示成功。
    fn rotate<'a>(&'a self, _rotation: &'a SessionRotation) -> StoreFuture<'a, u64> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn login_account<'a>(
        &'a self,
        _account: &'a str,
    ) -> StoreFuture<'a, Option<crate::auth::login::LoginAccount>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn login_two_factor<'a>(&'a self, _user: u64) -> StoreFuture<'a, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn media_readiness<'a>(&'a self) -> StoreFuture<'a, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn user_settings_readiness<'a>(&'a self) -> StoreFuture<'a, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn two_factor_readiness<'a>(&'a self) -> StoreFuture<'a, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn login_challenge<'a>(
        &'a self,
        _challenge: &'a crate::auth::login::LoginChallenge,
    ) -> StoreFuture<'a, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn login_insert_session<'a>(
        &'a self,
        _session: &'a crate::auth::login::LoginSession,
    ) -> StoreFuture<'a, Option<crate::auth::login::LoginHistory>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn record_login_alert<'a>(
        &'a self,
        _session: &'a crate::auth::login::LoginSession,
        _reason: &'static str,
    ) -> StoreFuture<'a, crate::auth::login::LoginAlertDelivery> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 资料编辑、单帖详情、投票/Markdown 附件与草稿 ---
    fn update_self_profile<'a>(
        &'a self,
        _user: u64,
        _fields: &'a std::collections::BTreeMap<String, String>,
    ) -> StoreFuture<'a, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_visible_post<'a>(
        &'a self,
        _viewer: Option<u64>,
        _id: u64,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    /// 批量加载帖子关联投票；默认实现返回与 `ids` 等长的 `None` 列表，保证未启用投票存储时帖子查询可平稳降级。
    fn read_attached_post_polls(
        &self,
        _viewer: Option<u64>,
        ids: Vec<u64>,
    ) -> StoreFuture<'_, crate::posts::polls::History> {
        Box::pin(async move {
            Ok(crate::posts::polls::History::Ready(
                ids.into_iter().map(|_| None).collect(),
            ))
        })
    }
    /// 批量加载帖子关联 Markdown 扩展正文；默认返回与 `ids` 等长的 `None` 列表以平滑降级。
    fn read_attached_post_markdown(
        &self,
        ids: Vec<u64>,
    ) -> StoreFuture<'_, crate::posts::markdown::History> {
        Box::pin(async move {
            Ok(crate::posts::markdown::History::Ready(
                ids.into_iter().map(|_| None).collect(),
            ))
        })
    }
    fn post_poll(
        &self,
        _viewer: Option<u64>,
        _target: crate::posts::polls::Target,
        _operation: crate::posts::polls::Operation,
    ) -> StoreFuture<'_, crate::posts::polls::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn post_draft<'a>(
        &'a self,
        _owner: u64,
        _operation: crate::posts::draft_store::Operation,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::posts::draft_store::Outcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 帖子互动（收藏/点赞/评论）、通知状态、信息流/标签读取与资料查询 ---
    fn set_post_bookmark<'a>(
        &'a self,
        _viewer: u64,
        _id: u64,
        _saved: bool,
    ) -> StoreFuture<'a, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn remove_post_like<'a>(&'a self, _viewer: u64, _id: u64) -> StoreFuture<'a, Option<f64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn add_post_like<'a>(
        &'a self,
        _viewer: u64,
        _id: u64,
    ) -> StoreFuture<'a, Option<crate::posts::like::PostLikeOutcome>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn prepare_post_like_notification<'a>(
        &'a self,
        _viewer: u64,
        _id: u64,
    ) -> StoreFuture<'a, Option<crate::posts::like::StoredLikeNotification>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn set_comment_like<'a>(
        &'a self,
        _viewer: u64,
        _id: u64,
        _liked: bool,
    ) -> StoreFuture<'a, Option<crate::posts::like::PostLikeOutcome>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn prepare_comment_like_notification<'a>(
        &'a self,
        _viewer: u64,
        _id: u64,
    ) -> StoreFuture<'a, Option<crate::posts::like::StoredLikeNotification>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_notification<'a>(
        &'a self,
        _user: u64,
        _id: u64,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_post_comments<'a>(
        &'a self,
        _user: u64,
        _id: u64,
        _query: &'a crate::posts::comments::CommentListQuery,
    ) -> StoreFuture<'a, Option<(Vec<serde_json::Value>, u64)>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn delete_post_comment<'a>(
        &'a self,
        _user: u64,
        _id: u64,
    ) -> StoreFuture<'a, crate::posts::comment_delete::CommentDelete> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn create_post_comment<'a>(
        &'a self,
        _user: u64,
        _post: u64,
        _content: &'a str,
        _parent: Option<u64>,
    ) -> StoreFuture<'a, crate::posts::comment_create::CommentCreation> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn comment_notice_context<'a>(
        &'a self,
        _actor: u64,
        _post: u64,
        _comment: u64,
    ) -> StoreFuture<'a, crate::posts::comment_create::CommentNoticeContext> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn comment_parent_notice<'a>(
        &'a self,
        _parent: u64,
        _post_author: Option<u64>,
    ) -> StoreFuture<'a, crate::posts::comment_create::CommentParentNotice> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn store_comment_notification<'a>(
        &'a self,
        _input: &'a crate::posts::comment_create::CommentNoticeInput,
    ) -> StoreFuture<'a, Option<crate::posts::comment_create::StoredCommentNotification>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn set_notification_read<'a>(
        &'a self,
        _user: u64,
        _id: u64,
        _read: bool,
    ) -> StoreFuture<'a, Option<crate::notifications::NotificationReadResult>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn set_notification_deleted<'a>(
        &'a self,
        _user: u64,
        _id: u64,
        _restore: bool,
    ) -> StoreFuture<'a, Option<Option<String>>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn batch_set_notification_read<'a>(
        &'a self,
        _user: u64,
        _ids: &'a [u64],
        _read: bool,
    ) -> StoreFuture<'a, u64> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_visible_posts<'a>(
        &'a self,
        _viewer: Option<u64>,
        _query: &'a crate::posts::list::PostListQuery,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_tags<'a>(
        &'a self,
        _query: &'a crate::tags::TagListQuery,
    ) -> StoreFuture<'a, (Vec<serde_json::Value>, u64)> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_tag_analytics<'a>(
        &'a self,
        _viewer: u64,
        _name: &'a str,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_post_author<'a>(
        &'a self,
        _viewer: Option<u64>,
        _id: u64,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_post_media<'a>(&'a self, _id: u64) -> StoreFuture<'a, Vec<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_post_tags<'a>(&'a self, _id: u64) -> StoreFuture<'a, Vec<String>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn read_post_mentions<'a>(
        &'a self,
        _viewer: Option<u64>,
        _id: u64,
    ) -> StoreFuture<'a, Vec<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn increment_post_views<'a>(&'a self, _id: u64) -> StoreFuture<'a, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn public_profile<'a>(
        &'a self,
        _viewer: u64,
        _target: u64,
    ) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn login_profile<'a>(&'a self, _user: u64) -> StoreFuture<'a, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // --- 2FA 挑战核验、TOTP 密钥与恢复码读取 ---
    fn challenge_lookup<'a>(
        &'a self,
        _id: &'a str,
    ) -> StoreFuture<'a, Option<crate::auth::login::ChallengeRow>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn two_factor_secret<'a>(
        &'a self,
        _user: u64,
    ) -> StoreFuture<'a, Option<crate::auth::login::EncryptedSecret>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn recovery_codes<'a>(
        &'a self,
        _user: u64,
    ) -> StoreFuture<'a, Vec<crate::auth::login::RecoveryCode>> {
        Box::pin(async { Err(SessionStoreError) })
    }
}

/// 撤销当前会话时向仓储层传递的归属核验凭据。
/// `logout` 优先使用 Refresh Token 的 SHA-256 哈希，未携带 Refresh Token 时退回使用 Access Token 的 `jti`。
pub enum SessionCredential {
    /// Access Token 载荷中的唯一令牌标识（`jti`）。
    AccessJti(String),
    /// Refresh Token 原文的十六进制 SHA-256 摘要，避免明文落库比对。
    RefreshHash(String),
}

/// Refresh Token 原子轮换入参：通过 `old_refresh_hash` 实现单次消费校验，并同步替换新双令牌状态。
pub struct SessionRotation {
    pub user_id: u64,
    pub session_id: String,
    /// 客户端提交的旧 Refresh Token 的 SHA-256 摘要，用于仓储层 CAS 比对防重放。
    pub old_refresh_hash: String,
    /// 新签发 Refresh Token 的 SHA-256 摘要。
    pub refresh_hash: String,
    /// 新签发 Access Token 的唯一标识（`jti`），替换旧 Access 绑定。
    pub access_jti: String,
    /// 新 Access Token 的 RFC3339 毫秒级 UTC 过期时间。
    pub access_expires_at: String,
    /// 新 Refresh Token 的 RFC3339 毫秒级 UTC 过期时间。
    pub refresh_expires_at: String,
}

/// 令牌有效期与认证 Cookie 安全属性策略。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RefreshPolicy {
    /// Access Token 存活秒数（默认 900 秒，即 15 分钟）。
    pub access_seconds: u64,
    /// Refresh Token 存活秒数（默认 2,592,000 秒，即 30 天）。
    pub refresh_seconds: u64,
    /// 是否在 `Set-Cookie` 中追加 `Secure` 属性（生产 HTTPS 环境应开启）。
    pub cookie_secure: bool,
}
impl Default for RefreshPolicy {
    fn default() -> Self {
        Self {
            access_seconds: 900,
            refresh_seconds: 2_592_000,
            cookie_secure: false,
        }
    }
}

/// CORS 跨域允许策略，保存规范化后的白名单源与本地回环放行开关。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CorsPolicy {
    /// 经 `normalize_origin` 规范化并去重后的允许来源列表（`scheme://host[:port]`）。
    pub origins: Vec<String>,
    /// 为 `true` 时额外放行 `localhost`、`::1` 以及 `127.0.0.0/8` 环回地址。
    pub localhost: bool,
}

/// 原生 Axum 路由共享状态，在所有处理器间通过内部 `Arc` 廉价克隆复用。
#[derive(Clone)]
pub(crate) struct NativeState {
    /// JWT 签发与验签编解码器。
    pub(crate) codec: Arc<TokenCodec>,
    /// 统一持久化仓储实例。
    pub(crate) repository: Arc<dyn SessionRepository>,
    /// 可注入 Unix 秒级时钟闭包，便于单元测试确定性控制令牌过期与轮换时间。
    pub(crate) clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    /// 令牌有效期与 Cookie 安全标志配置。
    pub(crate) refresh_policy: RefreshPolicy,
    /// 私有/公开媒体存储 URL 生成与校验策略。
    pub(crate) storage_urls: crate::auth::storage_urls::StorageUrlPolicy,
    /// OTP 邮件发送器抽象（生产走 SMTP，测试可注入桩实现）。
    pub(crate) otp_mailer: Arc<dyn crate::auth::otp::OtpMailer>,
    /// CORS 校验策略，供处理器与 WebSocket 升级阶段复核来源。
    pub(crate) cors: CorsPolicy,
    /// 可选的实时通知事件订阅源（驱动 WebSocket 下行推送）。
    pub(crate) notification_source: Option<Arc<dyn crate::notification_source::NotificationSource>>,
    /// 可选的实时通知事件发布器（供写操作广播通知、未读变更与通话信令）。
    pub(crate) notification_publisher:
        Option<Arc<dyn crate::notification_events::NotificationPublisher>>,
    /// WebRTC 通话信令与会话生命周期运行时。
    pub(crate) calls: crate::webrtc::Runtime,
}

/// 构建原生 HTTP 路由（最简入口，使用默认刷新策略、存储策略、SMTP 配置且无实时通道）。
pub fn build_native_router(
    codec: TokenCodec,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
) -> Router {
    build_native_router_with_refresh(codec, repository, cors, clock, RefreshPolicy::default())
}

/// 构建原生 HTTP 路由并指定 `RefreshPolicy`，其余扩展依赖使用默认值。
pub fn build_native_router_with_refresh(
    codec: TokenCodec,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    refresh_policy: RefreshPolicy,
) -> Router {
    build_native_router_with_storage(
        codec,
        repository,
        cors,
        clock,
        refresh_policy,
        crate::auth::storage_urls::StorageUrlPolicy::default(),
    )
}

/// 构建原生 HTTP 路由并指定存储 URL 策略，邮件发送器默认使用 `SmtpConfig::default()`。
pub fn build_native_router_with_storage(
    codec: TokenCodec,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    refresh_policy: RefreshPolicy,
    storage_urls: crate::auth::storage_urls::StorageUrlPolicy,
) -> Router {
    build_native_router_with_mail(
        codec,
        repository,
        cors,
        clock,
        refresh_policy,
        storage_urls,
        Arc::new(crate::auth::otp::SmtpConfig::default()),
    )
}

/// 构建原生 HTTP 路由并注入自定义 `OtpMailer`，不启用实时通知订阅/发布通道。
pub fn build_native_router_with_mail(
    codec: TokenCodec,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    refresh_policy: RefreshPolicy,
    storage_urls: crate::auth::storage_urls::StorageUrlPolicy,
    otp_mailer: Arc<dyn crate::auth::otp::OtpMailer>,
) -> Router {
    build_native_router_with_realtime(
        codec,
        repository,
        cors,
        clock,
        refresh_policy,
        storage_urls,
        otp_mailer,
        None,
    )
}

/// 构建原生 HTTP 路由并注入可选实时通知订阅源（`notification_source`），不启用事件发布器。
pub fn build_native_router_with_realtime(
    codec: TokenCodec,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    refresh_policy: RefreshPolicy,
    storage_urls: crate::auth::storage_urls::StorageUrlPolicy,
    otp_mailer: Arc<dyn crate::auth::otp::OtpMailer>,
    notification_source: Option<Arc<dyn crate::notification_source::NotificationSource>>,
) -> Router {
    build_native_router_with_realtime_and_publisher(
        codec,
        repository,
        cors,
        clock,
        refresh_policy,
        storage_urls,
        otp_mailer,
        notification_source,
        None,
    )
}

/// 完整装配原生 Axum 路由器：合并所有子路由、注册业务与认证端点、附加流式/限流/缓存/CORS 中间件并绑定 `NativeState`。
pub fn build_native_router_with_realtime_and_publisher(
    codec: TokenCodec,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    refresh_policy: RefreshPolicy,
    storage_urls: crate::auth::storage_urls::StorageUrlPolicy,
    otp_mailer: Arc<dyn crate::auth::otp::OtpMailer>,
    notification_source: Option<Arc<dyn crate::notification_source::NotificationSource>>,
    notification_publisher: Option<Arc<dyn crate::notification_events::NotificationPublisher>>,
) -> Router {
    // 基于可选通知发布器初始化 WebRTC 通话信令运行时。
    let calls = crate::webrtc::Runtime::new(notification_publisher.as_deref());
    Router::new()
        // 1. 合并各独立功能模块子路由（AI 辅助、OAuth/Passkey、投票/草稿、未读汇总、书签、修订历史、聊天线程/全局搜索、通话历史）
        .merge(crate::ai::translation::router())
        .merge(crate::ai::post_summary::router())
        .merge(crate::ai::channel_digest::router())
        .merge(crate::ai::group_docs::router())
        .merge(crate::auth::github_oauth::router())
        .merge(crate::auth::passkey::router())
        .merge(crate::posts::poll_http::router())
        .merge(crate::posts::draft_http::router())
        .merge(crate::unread_summary::router())
        .merge(crate::users::profile_pin::router())
        .merge(crate::posts::bookmark_collections::router())
        .merge(crate::posts::bookmark_membership::router())
        .merge(crate::posts::post_revisions::router())
        .merge(crate::b31::router())
        .merge(crate::chat_thread::router())
        .merge(crate::chat_global_search::router())
        .merge(crate::webrtc::history::router())
        // 2. 链接预览、群组动态、WebRTC ICE 配置与 AI 对话管理
        .route("/api/v2/links/preview", get(crate::link_preview::route))
        .route("/api/v2/feed/groups", get(crate::group_content::activity))
        .route("/api/v2/calls/ice-servers", get(crate::webrtc::ice::get))
        .route(
            "/api/v2/ai/availability",
            get(crate::ai::conversation_http::availability),
        )
        .route(
            "/api/v2/ai/conversations",
            post(crate::ai::conversation_http::create)
                .get(crate::ai::conversation_http::list_owned),
        )
        .route(
            "/api/v2/ai/conversations/{id}",
            get(crate::ai::conversation_http::read).delete(crate::ai::conversation_http::remove),
        )
        .route(
            "/api/v2/ai/conversations/{id}/messages",
            get(crate::ai::conversation_http::list).post(crate::ai::conversation_http::append),
        )
        // AI 流式生成端点：单独挂接 `stream_response` 中间件，避免 SSE 流式头被常规缓存/响应逻辑破坏
        .route(
            "/api/v2/ai/conversations/{id}/generate",
            post(crate::ai::conversation_http::generate).layer(middleware::from_fn(
                crate::ai::stream_response::stream_response,
            )),
        )
        .route(
            "/api/v2/ai/conversations/{id}/knowledge-generate",
            post(crate::ai::conversation_http::generate_knowledge).layer(middleware::from_fn(
                crate::ai::stream_response::stream_response,
            )),
        )
        .route(
            "/api/v2/ai/conversations/{id}/group-generate",
            post(crate::ai::conversation_http::generate_group).layer(middleware::from_fn(
                crate::ai::stream_response::stream_response,
            )),
        )
        .route(
            "/api/v2/ai/conversations/{id}/moderation-generate",
            post(crate::ai::conversation_http::generate_moderation).layer(middleware::from_fn(
                crate::ai::stream_response::stream_response,
            )),
        )
        .route(
            "/api/v2/ai/conversations/{id}/messages/{message_id}/moderation-feedback",
            axum::routing::put(crate::ai::conversation_http::save_moderation_feedback),
        )
        // 3. 健康检查、媒体上传/私有内容读取与头像更新
        .route(
            "/api/health",
            get(|| async { Json(json!({"status":"ok","service":"nekotribe"})) }),
        )
        .route("/api/v2/auth/sessions/others", delete(revoke))
        .route(
            "/api/v2/ai/media/describe",
            post(crate::ai::media_description::describe),
        )
        .route(
            "/api/v2/media/{id}",
            delete(crate::media::delete::remove).patch(crate::media::vision::patch_alt_text),
        )
        .route(
            crate::media::private_read::CONTENT_ROUTE,
            get(crate::media::private_read::read).head(crate::media::private_read::read),
        )
        // 仅在启用媒体预览/直传特性开关时暴露分片直传初始化与完成接口
        .merge(if crate::media::preview::enabled() {
            Router::new().route("/api/v2/media/uploads/init",post(crate::media::direct_upload::init))
                .route("/api/v2/media/uploads/{upload_id}/complete",post(crate::media::complete::complete))
        }else{Router::new()})
        .route("/api/v2/media", post(crate::media::upload::upload))
        .route(
            crate::media::upload::PRIVATE_UPLOAD_ROUTE,
            post(crate::media::upload::upload_private),
        )
        .route(
            "/api/v2/users/me/avatar",
            axum::routing::put(crate::users::avatar::upload),
        )
        // 4. 当前用户陈述、配额导出与内容/用户审核及举报申诉后台
        .route(
            "/api/v2/users/me/account-statements",
            get(crate::users::statements::list),
        )
        .route(
            "/api/v2/users/me/usage",
            get(crate::users::account_resources::usage),
        )
        .route(
            "/api/v2/users/me/export",
            get(crate::users::account_resources::export),
        )
        .route(
            "/api/v2/users/me/account-statements/{id}",
            patch(crate::users::statements::write),
        )
        .route(
            "/api/v2/users/me/account-statements/{id}/appeals",
            post(crate::users::statements::write),
        )
        .route(
            "/api/v2/moderation/appeals",
            get(crate::moderation::appeals::list),
        )
        .route(
            "/api/v2/moderation/appeals/{appeal_id}",
            patch(crate::moderation::appeals::decide),
        )
        .route(
            "/api/v2/moderation/reports",
            get(crate::moderation::reports::list),
        )
        .route(
            "/api/v2/moderation/stats",
            get(crate::moderation::dashboard::stats),
        )
        .route(
            "/api/v2/moderation/ai/operations",
            get(crate::ai::operations::read),
        )
        .route(
            "/api/v2/moderation/users",
            get(crate::moderation::user_queue::list),
        )
        .route(
            "/api/v2/moderation/users/{user_id}/actions",
            post(crate::moderation::user_actions::handle),
        )
        .route(
            "/api/v2/moderation/content",
            get(crate::moderation::content_queue::list),
        )
        .route(
            "/api/v2/moderation/content/{post_id}/actions",
            post(crate::moderation::post_actions::single),
        )
        .route(
            "/api/v2/moderation/content/bulk-actions",
            post(crate::moderation::post_actions::bulk),
        )
        .route(
            "/api/v2/moderation/settings",
            get(crate::moderation::dashboard::settings).patch(crate::moderation::dashboard::update),
        )
        .route("/api/v2/reports", post(crate::moderation::reports::submit))
        .route(
            "/api/v2/moderation/reports/{report_id}",
            patch(crate::moderation::reports::update),
        )
        // 5. 认证与会话生命周期端点（会话查询/撤销、登录、OTP、密码重置、注册、2FA 挑战、令牌轮换/注销）
        .route(
            "/api/v2/auth/sessions",
            get(crate::auth::session_list::list_sessions),
        )
        .route("/api/v2/auth/sessions/{id}", delete(revoke))
        .route("/api/v2/auth/tokens", post(crate::auth::login::login))
        .route(
            "/api/v2/auth/otp/verification",
            post(crate::auth::otp::verify_otp),
        )
        .route("/api/v2/auth/otp", post(crate::auth::otp::create_otp))
        .route(
            "/api/v2/auth/password-reset",
            post(crate::auth::password_reset::password_reset),
        )
        .route(
            "/api/v2/auth/registration",
            post(crate::auth::registration::register),
        )
        .route(
            "/api/v2/auth/two-factor/challenges",
            post(crate::auth::login::complete_challenge),
        )
        .route(
            "/api/v2/auth/two-factor/challenges/{id}",
            post(crate::auth::login::complete_challenge),
        )
        .route("/api/v2/auth/tokens/current", patch(refresh).delete(logout))
        // 6. 帖子 CRUD、评论、点赞/收藏、内容分析、推荐反馈与已退役情感流兜底接口
        .route(
            "/api/v2/posts/trending",
            get(crate::posts::list::list_posts),
        )
        .route(
            "/api/v2/posts/{id}",
            get(crate::posts::detail::get_post)
                .delete(crate::posts::delete::remove)
                .patch(crate::posts::update::edit)
                .put(crate::posts::update::edit),
        )
        .route(
            "/api/v2/posts/{id}/comments",
            get(crate::posts::comments::list_comments).post(crate::posts::comment_create::create),
        )
        .route(
            "/api/v2/posts/{id}/analytics",
            get(crate::content_analytics::read),
        )
        .route(
            "/api/v2/recommendations/feedback",
            post(crate::recommendation_feedback::write),
        )
        .route(
            "/api/v2/integrations/sentiment-flow",
            axum::routing::any(crate::sentiment_retirement::handle),
        )
        .route(
            "/api/v2/integrations/sentiment-flow/{*path}",
            axum::routing::any(crate::sentiment_retirement::handle),
        )
        .route(
            "/api/v2/users/{id}/analytics",
            get(crate::content_analytics::read),
        )
        .route(
            "/api/v2/users/{id}/analytics/daily",
            get(crate::content_analytics::read),
        )
        .route(
            "/api/v2/comments/{id}",
            axum::routing::delete(crate::posts::comment_delete::remove),
        )
        .route(
            "/api/v2/comments/{id}/likes",
            post(crate::posts::comment_like::add).delete(crate::posts::comment_like::remove),
        )
        .route(
            "/api/v2/posts/{id}/bookmarks",
            post(crate::posts::bookmark::save).delete(crate::posts::bookmark::remove),
        )
        .route(
            "/api/v2/posts/{id}/likes",
            get(crate::posts::likers::list)
                .post(crate::posts::like::add)
                .delete(crate::posts::bookmark::remove_like),
        )
        .route(
            "/api/v2/posts",
            get(crate::posts::list::list_posts).post(crate::posts::create::create),
        )
        // 7. 通知列表、私信会话/消息/已读回执与群聊频道/消息交互
        .route("/api/v2/notifications", get(crate::notifications::list))
        .route(
            "/api/v2/chat/direct-conversations/{conversation_id}/messages",
            get(crate::direct_history::list).post(crate::direct_send::send),
        )
        .route(
            "/api/v2/chat/direct-conversations/{conversation_id}/read-status",
            get(crate::direct_read::get).put(crate::direct_read::put),
        )
        .route(
            "/api/v2/chat/direct-conversations/{conversation_id}/messages/{message_id}",
            get(crate::direct_extras::get).delete(crate::direct_delete::remove),
        )
        .route(
            "/api/v2/chat/direct-conversations/{conversation_id}/messages/{message_id}/reactions",
            post(crate::direct_extras::react).delete(crate::direct_extras::react),
        )
        .route(
            "/api/v2/chat/direct-conversations",
            get(crate::direct_conversations::list).post(crate::direct_conversations::create),
        )
        .route(
            "/api/v2/chat/groups/{id}/channels",
            get(crate::chat_channels::list).post(crate::chat_channel_write::create),
        )
        .route(
            "/api/v2/chat/channels/{channel_id}",
            patch(crate::chat_channel_write::update).delete(crate::chat_channel_write::remove),
        )
        .route(
            "/api/v2/chat/channels/{channel_id}/read-status",
            axum::routing::put(crate::chat_channel_status::read),
        )
        .route(
            "/api/v2/chat/channels/{channel_id}/mute-status",
            axum::routing::put(crate::chat_channel_status::mute),
        )
        .route(
            "/api/v2/chat/channels/{channel_id}/messages",
            get(crate::chat_message_history::list).post(crate::chat_message_send::send),
        )
        .route(
            "/api/v2/chat/messages/{message_id}",
            patch(crate::chat_message_mutation::edit).delete(crate::chat_message_mutation::remove),
        )
        .route(
            "/api/v2/chat/messages/{message_id}/pin-status",
            axum::routing::put(crate::chat_message_mutation::pin),
        )
        .route(
            "/api/v2/chat/messages/{message_id}/reactions",
            post(crate::chat_message_mutation::react).delete(crate::chat_message_mutation::unreact),
        )
        .route("/api/v2/chat/groups", get(crate::chat_groups::list))
        .route(
            "/api/v2/chat/groups/{id}/members",
            get(crate::chat_members::list),
        )
        // 8. 群组发现、配置/解散、群帖评论、通知偏好、审计日志及成员/邀请/权限管理
        .route(
            "/api/v2/groups/{id}",
            get(crate::group_detail::by_id)
                .patch(crate::group_settings::patch)
                .delete(crate::group_dissolution::delete),
        )
        .route(
            "/api/v2/groups",
            get(crate::group_list::discover).post(crate::group_create::create),
        )
        .route(
            "/api/v2/groups/{id}/posts",
            get(crate::group_content::posts).post(crate::group_post_write::create),
        )
        .route(
            "/api/v2/groups/{id}/posts/{post_id}",
            get(crate::group_content::detail).delete(crate::group_post_write::delete),
        )
        .route(
            "/api/v2/groups/{id}/posts/{post_id}/pin-status",
            axum::routing::put(crate::group_post_write::pin),
        )
        .route(
            "/api/v2/groups/{id}/posts/{post_id}/likes",
            axum::routing::post(crate::group_post_write::like)
                .delete(crate::group_post_write::like),
        )
        .route(
            "/api/v2/groups/{id}/posts/{post_id}/comments",
            get(crate::group_content::comments).post(crate::group_comment_write::create),
        )
        .route(
            "/api/v2/groups/{id}/posts/{post_id}/comments/{comment_id}",
            axum::routing::delete(crate::group_comment_write::delete),
        )
        .route(
            "/api/v2/groups/{id}/posts/{post_id}/comments/{comment_id}/likes",
            axum::routing::post(crate::group_comment_write::like)
                .delete(crate::group_comment_write::like),
        )
        .route(
            "/api/v2/groups/{id}/notification-preference",
            get(crate::group_admin::get_preference).put(crate::group_admin::put_preference),
        )
        .route(
            "/api/v2/groups/{id}/audit-logs",
            get(crate::group_admin::audit_logs),
        )
        .route("/api/v2/groups/popular", get(crate::group_list::popular))
        .route(
            "/api/v2/groups/{id}/members/current",
            post(crate::group_membership::join).delete(crate::group_membership::leave),
        )
        .route(
            "/api/v2/groups/{id}/members",
            get(crate::group_member_list::list),
        )
        .route(
            "/api/v2/groups/{id}/invites",
            get(crate::group_invite_reads::list).post(crate::group_invite_create::create),
        )
        .route(
            "/api/v2/users/me/group-invites",
            get(crate::group_invite_reads::inbox),
        )
        .route(
            "/api/v2/groups/invites/{invite_id}/responses",
            post(crate::group_invite_response::respond),
        )
        .route(
            "/api/v2/groups/invite-codes/{code}",
            get(crate::group_invite_reads::preview),
        )
        .route(
            "/api/v2/groups/{id}/ownership",
            axum::routing::put(crate::group_ownership::transfer),
        )
        .route(
            "/api/v2/groups/{id}/members/{member_id}/approval-status",
            axum::routing::put(crate::group_member_admission::approve),
        )
        .route(
            "/api/v2/groups/{id}/members/{user_id}",
            delete(crate::group_member_admission::remove),
        )
        .route(
            "/api/v2/groups/{id}/members/{user_id}/role",
            patch(crate::group_member_admission::role),
        )
        .route(
            "/api/v2/groups/{id}/members/{user_id}/roles",
            patch(crate::group_member_admission::role),
        )
        .route(
            "/api/v2/groups/{id}/members/{user_id}/mute-status",
            axum::routing::put(crate::group_member_admission::mute)
                .delete(crate::group_member_admission::unmute),
        )
        .route("/api/v2/users/me/groups", get(crate::group_list::mine))
        .route(
            "/api/v2/groups/by-slug/{slug}",
            get(crate::group_detail::by_slug),
        )
        // 9. 通知状态写操作、WebSocket 实时推送升级 (`/_ws`) 与标签接口
        .route(
            "/api/v2/notifications/{id}",
            axum::routing::delete(crate::notifications::delete_notification),
        )
        .route(
            "/api/v2/notifications/{id}/restore-status",
            axum::routing::put(crate::notifications::restore_notification),
        )
        .route(
            "/api/v2/notifications/read-status",
            axum::routing::put(crate::notifications::set_batch_read),
        )
        .route(
            "/api/v2/notifications/{id}/read-status",
            axum::routing::put(crate::notifications::set_read),
        )
        .route("/_ws", get(crate::notification_websocket::upgrade))
        .route("/api/v2/tags", get(crate::tags::list_tags))
        .route("/api/v2/tags/trending", get(crate::tags::list_tags))
        .route(
            "/api/v2/tags/{name}/analytics",
            get(crate::tags::tag_analytics),
        )
        // 10. 用户个人与公开视图、关系管理（关注/拉黑/静音）、设置、邮箱变更与 2FA 因子管理
        .route(
            "/api/v2/users/me/posts",
            get(crate::posts::list::list_posts),
        )
        .route(
            "/api/v2/users/me/bookmarks",
            get(crate::posts::list::list_posts),
        )
        .route(
            "/api/v2/users/me/likes",
            get(crate::posts::list::list_posts),
        )
        .route(
            "/api/v2/users/{id}/posts",
            get(crate::posts::list::scoped_posts),
        )
        .route(
            "/api/v2/tags/{name}/posts",
            get(crate::posts::list::scoped_posts),
        )
        .route(
            "/api/v2/posts/{id}/replies",
            get(crate::posts::list::scoped_posts),
        )
        .route(
            "/api/v2/posts/{id}/retweets",
            get(crate::posts::list::scoped_posts).post(crate::posts::create::retweet),
        )
        .route(
            "/api/v2/users/{id}",
            get(crate::users::public_profile::get_public),
        )
        .route("/api/v2/users", get(crate::users::discovery::list))
        .route(
            "/api/v2/users/recommendations",
            get(crate::users::discovery::list),
        )
        .route(
            "/api/v2/users/me",
            get(crate::users::self_profile::get_me)
                .patch(crate::users::self_profile::patch_me)
                .delete(crate::users::account_deletion::delete),
        )
        .route(
            "/api/v2/users/me/ai-provider",
            get(crate::ai::user_provider::connection)
                .put(crate::ai::user_provider::connection)
                .delete(crate::ai::user_provider::connection),
        )
        .route(
            "/api/v2/users/me/ai-provider/test",
            post(crate::ai::user_provider::test_connection),
        )
        .route(
            "/api/v2/users/me/settings",
            get(crate::users::settings_read::get).patch(crate::users::settings_patch::patch),
        )
        .route(
            "/api/v2/users/me/blocks",
            get(crate::users::visibility::list),
        )
        .route(
            "/api/v2/users/me/mutes",
            get(crate::users::visibility::list),
        )
        .route(
            "/api/v2/users/me/blocks/{target_id}",
            post(crate::users::visibility::write).delete(crate::users::visibility::write),
        )
        .route(
            "/api/v2/users/me/mutes/{target_id}",
            post(crate::users::visibility::write).delete(crate::users::visibility::write),
        )
        .route(
            "/api/v2/users/{id}/followers",
            get(crate::users::follow::handle)
                .post(crate::users::follow::handle)
                .delete(crate::users::follow::handle),
        )
        .route(
            "/api/v2/users/{id}/following",
            get(crate::users::follow::handle),
        )
        .route(
            "/api/v2/users/{id}/mutual-following",
            get(crate::users::follow::handle),
        )
        .route(
            "/api/v2/users/me/email",
            patch(crate::users::email_change::change_email),
        )
        .route(
            "/api/v2/users/me/two-factor/setup",
            post(crate::auth::factor_management::setup),
        )
        .route(
            "/api/v2/users/me/two-factor/confirm",
            post(crate::auth::factor_management::confirm),
        )
        .route(
            "/api/v2/users/me/two-factor",
            delete(crate::auth::factor_management::disable),
        )
        // --- 全局与路由级中间件链（Axum 按洋葱模型由外向内执行请求、由内向外处理响应）---
        // 最内层：仅当启用未读汇总且存在发布器时注入事件作用域，自动聚合单请求内的未读变更广播
        .layer(middleware::from_fn_with_state(
            (
                notification_publisher
                    .clone()
                    .filter(|_| crate::unread_summary::enabled()),
                repository.clone(),
            ),
            crate::unread_events::scope,
        ))
        // 仅作用于已命中路由的限流中间件（不消耗 404 fallback 流量）
        .route_layer(middleware::from_fn(crate::middleware::rate_limit::admit))
        // 未匹配任何路由时返回统一 V2 格式 404 错误，仍受外层缓存与 CORS 中间件保护
        .fallback(|| async { ApiError::route_not_found() })
        // 为 API 响应附加 `Cache-Control: no-store` 防敏感响应被代理缓存
        .layer(middleware::from_fn(crate::middleware::cache::api_no_store))
        // 最外层 CORS 中间件：率先拦截 OPTIONS 预检，并为所有响应（含 404/429）补齐 CORS 与 Vary 头
        .layer(middleware::from_fn_with_state(
            cors.clone(),
            cors_middleware,
        ))
        .with_state(NativeState {
            codec: Arc::new(codec),
            repository,
            clock,
            refresh_policy,
            storage_urls,
            otp_mailer,
            cors,
            notification_source,
            notification_publisher,
            calls,
        })
}

/// 登出接口处理器：吊销当前请求关联的登录会话并清空浏览器认证 Cookie。
/// 优先使用 `refresh_token` 定位并按哈希吊销会话，若未携带则回退使用 `access_token` 的 JTI；
/// 即使令牌缺失或已失效仍返回 200 并下发过期的 Set-Cookie（幂等登出），仅数据库异常时返回 500。
async fn logout(
    State(state): State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let headers = parts.headers;
    let refresh = refresh_credential(&headers, body).await.unwrap_or_default();
    // 延迟提取访问令牌（Cookie 优先，其次 Authorization Bearer），仅在无刷新令牌时调用
    let access = || {
        if let Some(cookie) =
            named_cookie(&headers, "access_token").filter(|value| !value.is_empty())
        {
            return cookie;
        }
        static BEARER: OnceLock<regex::Regex> = OnceLock::new();
        let value = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        BEARER
            .get_or_init(|| {
                regex::Regex::new(r"(?i)^Bearer\s+(\S+)$").expect("static bearer regex")
            })
            .captures(value)
            .and_then(|captures| captures.get(1))
            .map(|capture| capture.as_str().to_owned())
            .unwrap_or_default()
    };
    let now = (state.clock)();
    // 校验有效令牌并构造对应的持久化吊销凭据（刷新令牌 SHA-256 哈希或访问令牌 JTI）
    let verified = if !refresh.is_empty() {
        state
            .codec
            .verify_for_rotation(&refresh, now)
            .ok()
            .map(|claims| {
                (
                    claims,
                    SessionCredential::RefreshHash(hex::encode(Sha256::digest(refresh.as_bytes()))),
                )
            })
    } else {
        let token = access();
        state
            .codec
            .verify(&token, TokenKind::Access, now)
            .ok()
            .map(|claims| {
                let credential = SessionCredential::AccessJti(claims.jti.clone());
                (claims, credential)
            })
    };
    // 仅在令牌通过签名与时效校验时执行仓储层吊销
    if let Some((claims, credential)) = verified {
        state
            .repository
            .revoke_current(claims.user_id, &claims.session_id, &credential)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    }
    let mut response = Json(V2Response::null("logout success")).into_response();
    // 无论后端是否命中活跃会话，均主动下发 Max-Age=0 清空客户端认证 Cookie
    for value in [
        "access_token=; Max-Age=0; Path=/",
        "refresh_token=; Max-Age=0; Path=/",
    ] {
        response
            .headers_mut()
            .append("set-cookie", HeaderValue::from_static(value));
    }
    Ok(response)
}

/// 令牌刷新（轮换）接口处理器：校验旧 `refresh_token` 后签发全新一对访问/刷新令牌，
/// 并通过数据库原子比对旧哈希（CAS）完成会话轮换，防止旧刷新令牌被重放或并发复用。
async fn refresh(
    State(state): State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let headers = parts.headers;
    let token = refresh_credential(&headers, body).await.unwrap_or_default();
    let unauthorized = || ApiError::unauthorized("未认证或 token 无效");
    if token.is_empty() {
        return Err(unauthorized());
    }
    let now = (state.clock)();
    // 使用轮换专用校验确保令牌类型为 Refresh 且未过期
    let claims = state
        .codec
        .verify_for_rotation(&token, now)
        .map_err(|_| unauthorized())?;
    let policy = state.refresh_policy;
    // 防溢出计算新一对令牌的过期 Unix 时间戳及毫秒级 RFC3339 字符串
    let access_expiry = now
        .checked_add(policy.access_seconds)
        .ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
    let refresh_expiry = now
        .checked_add(policy.refresh_seconds)
        .ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
    let iso = |time: u64| {
        chrono::DateTime::from_timestamp(i64::try_from(time).ok()?, 0)
            .map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    };
    let access_date = iso(access_expiry).ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
    let refresh_date =
        iso(refresh_expiry).ok_or_else(|| ApiError::server_error("服务器内部错误"))?;
    // 沿用原 `session_id` 签发带全新随机 `jti` 的访问令牌与刷新令牌
    let access_jti = uuid::Uuid::new_v4().to_string();
    let issue = |kind, expires_at, jti| IssuedToken {
        user_id: claims.user_id,
        user_name: claims.user_name.clone().unwrap_or_default(),
        session_id: claims.session_id.clone(),
        kind,
        issued_at: now,
        expires_at,
        jti,
    };
    let access = state
        .codec
        .sign(&issue(TokenKind::Access, access_expiry, access_jti.clone()))
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    let refresh = state
        .codec
        .sign(&issue(
            TokenKind::Refresh,
            refresh_expiry,
            uuid::Uuid::new_v4().to_string(),
        ))
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    // 数据库仅存储刷新令牌的 SHA-256 哈希，结合 `old_refresh_hash` 实现单次使用语义
    let hash = |s: &str| hex::encode(Sha256::digest(s.as_bytes()));
    let rotation = SessionRotation {
        user_id: claims.user_id,
        session_id: claims.session_id.clone(),
        old_refresh_hash: hash(&token),
        refresh_hash: hash(&refresh),
        access_jti,
        access_expires_at: access_date.clone(),
        refresh_expires_at: refresh_date.clone(),
    };
    let count = state
        .repository
        .rotate(&rotation)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    // 影响行数不为 1 说明会话已被吊销、过期或已被并发轮换，统一按未认证拒绝
    if count != 1 {
        return Err(unauthorized());
    }
    let mut response = Json(V2Response::ok(json!({
        "session_id": claims.session_id, "access_token": access, "refresh_token": refresh,
        "access_token_expires_at": access_date, "refresh_token_expires_at": refresh_date,
    })))
    .into_response();
    // 同步写入 HttpOnly + SameSite=Lax Cookie（生产环境按策略附加 Secure 属性）
    for (name, value, max_age) in [
        ("access_token", &access, policy.access_seconds),
        ("refresh_token", &refresh, policy.refresh_seconds),
    ] {
        let secure = if policy.cookie_secure { "; Secure" } else { "" };
        let cookie =
            format!("{name}={value}; Max-Age={max_age}; Path=/; HttpOnly; SameSite=Lax{secure}");
        response.headers_mut().append(
            "set-cookie",
            HeaderValue::from_str(&cookie).map_err(|_| ApiError::server_error("服务器内部错误"))?,
        );
    }
    Ok(response)
}

/// 从请求中提取 `refresh_token` 凭据。
/// 解析优先级：非空 `refresh_token` Cookie > 表单体（`application/x-www-form-urlencoded`）> JSON 请求体；
/// 对纯文本媒体类型（`text/*`）直接忽略，对含分号或重复键的表单体按畸形输入拒绝。
async fn refresh_credential(headers: &HeaderMap, body: Body) -> Option<String> {
    use crate::auth::login::js_trim;

    if let Some(value) = named_cookie(headers, "refresh_token").filter(|value| !value.is_empty()) {
        return Some(js_trim(&value).to_owned());
    }
    let media_type = headers
        .get("content-type")
        .and_then(|h| h.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if media_type.starts_with("text/") {
        return None;
    }
    // 限制请求体最大 1 MiB，防止恶意超大载荷占用内存
    let bytes = axum::body::to_bytes(body, 1024 * 1024).await.ok()?;
    if media_type == "application/x-www-form-urlencoded" {
        let text = std::str::from_utf8(&bytes).ok()?;
        // 拒绝分号分隔符与重复 `refresh_token` 参数，防止参数污染歧义
        if text.contains(';') {
            return None;
        }
        let mut token = None;
        for entry in text.split('&') {
            let (key, value) = entry.split_once('=').unwrap_or((entry, ""));
            let key = percent_decode(&key.replace('+', " "))?;
            let value = percent_decode(&value.replace('+', " "))?;
            if key == "refresh_token" && token.replace(js_trim(&value).to_owned()).is_some() {
                return None;
            }
        }
        return token;
    }
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| {
            v.get("refresh_token")
                .and_then(|v| v.as_str())
                .map(js_trim)
                .map(str::to_owned)
        })
}

/// 从所有 `Cookie` 请求头中按出现顺序查找指定名称的首个 Cookie 值。
/// 会剥离外层可选双引号，并尽量做 UTF-8 百分号解码（解码失败则回退保留原值）。
pub(crate) fn named_cookie(headers: &HeaderMap, target: &str) -> Option<String> {
    headers
        .get_all("cookie")
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|raw| raw.split(';'))
        .find_map(|cookie| {
            let (name, value) = cookie.trim_start().split_once('=')?;
            if name.trim() != target {
                return None;
            }
            let value = value.trim();
            let value = value
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .unwrap_or(value);
            Some(percent_decode(value).unwrap_or_else(|| value.to_owned()))
        })
}
/// 会话吊销接口处理器（`DELETE /api/v2/auth/sessions/{id}` 与 `/others`）。
/// 校验当前访问令牌并刷新会话活跃时间后，按路径段吊销其它所有会话或指定单个会话；
/// 若吊销的是当前会话自身，则在响应中同步清空认证 Cookie。
async fn revoke(
    State(state): State<NativeState>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let token = access_token(&headers);
    if token.is_empty() {
        return Err(ApiError::unauthorized("请先登录"));
    }
    let claims = state
        .codec
        .verify(&token, TokenKind::Access, (state.clock)())
        .map_err(|_| ApiError::unauthorized("Token无效或已过期"))?;
    // 通过 `touch` 确认该会话在数据库中仍处于有效活跃态并刷新最后访问时间
    if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    // OriginalUri preserves opaque encoding; Axum Path would percent-decode it.
    let id = uri
        .path()
        .strip_prefix("/api/v2/auth/sessions/")
        .unwrap_or_default();
    // 特殊保留路径 `others`：一次性踢出除当前会话外的全部其它设备会话
    if id == "others" {
        let n = state
            .repository
            .revoke_others(claims.user_id, &claims.session_id)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
        return Ok(Json(V2Response::ok_with_message(
            json!({"revoked_count":n}),
            "other sessions revoked",
        ))
        .into_response());
    }
    let n = state
        .repository
        .revoke(claims.user_id, id)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    if n == 0 {
        return Err(ApiError::not_found("会话不存在"));
    }
    let mut response = Json(V2Response::null("session revoked")).into_response();
    // 若用户主动吊销的是当前正在使用的会话，同时使客户端 Cookie 立即失效
    if id == claims.session_id {
        for value in [
            "access_token=; Max-Age=0; Path=/",
            "refresh_token=; Max-Age=0; Path=/",
        ] {
            response
                .headers_mut()
                .append("set-cookie", HeaderValue::from_static(value));
        }
    }
    Ok(response)
}
/// 从请求头中提取 `access_token`（Cookie 优先，空值或缺失时回退至 `Authorization: Bearer`）。
/// 被全站鉴权提取器与会话相关接口共享。
pub(crate) fn access_token(headers: &HeaderMap) -> String {
    // Repeated Cookie fields are ordered like one semicolon-joined value.
    // Select the first matching name across every field, including empty values,
    // before deciding whether Authorization is the fallback.
    let cookie = headers
        .get_all("cookie")
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|raw| raw.split(';'))
        .find_map(|cookie| {
            let (name, value) = cookie.trim().split_once('=')?;
            if name.trim() != "access_token" {
                return None;
            }
            let value = value.trim();
            Some(
                value
                    .strip_prefix('"')
                    .and_then(|v| v.strip_suffix('"'))
                    .unwrap_or(value),
            )
        });
    if let Some(value) = cookie.filter(|v| !v.is_empty()) {
        return percent_decode(value).unwrap_or_else(|| value.to_owned());
    }
    let header = headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .unwrap_or_default();
    static BEARER: OnceLock<regex::Regex> = OnceLock::new();
    BEARER
        .get_or_init(|| regex::Regex::new(r"(?i)^Bearer\s+").expect("static bearer regex"))
        .replace(header, "")
        .trim()
        .to_owned()
}
/// 严格执行 URL 百分号解码并校验结果是否为合法 UTF-8。
/// 遇到不完整转义、非十六进制字符或非法 UTF-8 字节序列时返回 `None`。
pub(crate) fn percent_decode(value: &str) -> Option<String> {
    let mut out = Vec::new();
    let b = value.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let pair = value.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(pair, 16).ok()?);
            i += 3
        } else {
            out.push(b[i]);
            i += 1
        }
    }
    String::from_utf8(out).ok()
}

/// 全局 CORS 允许的标准及业务自定义请求头白名单（小写逗号分隔）。
pub const ALLOWED_HEADERS:&str="authorization,content-type,accept,origin,x-requested-with,x-request-id,x-client-platform,x-client-route,x-client-component,x-client-source,x-client-referer,x-device-fingerprint,x-device-info";
/// 默认 API 路由允许的跨域 HTTP 方法集合。
pub const ALLOWED_METHODS: &str = "GET,POST,PUT,PATCH,DELETE,OPTIONS";
/// 校验并规范化 Origin 字符串。
/// 仅接受 `http` / `https` 协议，且要求输入与 `Url::origin().ascii_serialization()` 完全一致，
/// 从而拒绝包含路径、尾斜杠、多余默认端口或非标准格式的伪造 Origin。
fn normalize_origin(origin: &str) -> Option<String> {
    let url = reqwest::Url::parse(origin).ok()?;
    let serialized = url.origin().ascii_serialization();
    if matches!(url.scheme(), "http" | "https") && origin == serialized {
        Some(serialized)
    } else {
        None
    }
}
impl CorsPolicy {
    /// 通过配置查找回调构造 CORS 策略。
    /// 合并 `CORS_ALLOWED_ORIGINS` 与 `NUXT_CORS_ALLOWED_ORIGINS` 白名单并去重；
    /// 本机回环源放行开关显式配置优先，未配置时仅在 `NODE_ENV=development` 下默认开启。
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Self {
        let mut policy = Self::default();
        for key in ["CORS_ALLOWED_ORIGINS", "NUXT_CORS_ALLOWED_ORIGINS"] {
            for raw in get(key).unwrap_or_default().split(',') {
                if let Some(origin) = normalize_origin(raw.trim()) {
                    if !policy.origins.contains(&origin) {
                        policy.origins.push(origin)
                    }
                }
            }
        }
        let local = get("NUXT_CORS_ALLOW_LOCALHOST_ORIGINS")
            .or_else(|| get("CORS_ALLOW_LOCALHOST_ORIGINS"));
        policy.localhost = local.as_deref() == Some("true")
            || (local.is_none() && get("NODE_ENV").as_deref() == Some("development"));
        policy
    }
    /// 判断指定 `origin` 是否在当前 CORS 策略允许范围内。
    /// 先验证格式规范，再依次匹配显式白名单与本机回环主机（`localhost`、`::1`、`127.0.0.0/8`）。
    pub(crate) fn allows(&self, origin: &str) -> bool {
        if normalize_origin(origin).is_none() {
            return false;
        };
        if self.origins.iter().any(|o| o == origin) {
            return true;
        };
        if !self.localhost {
            return false;
        };
        let url = reqwest::Url::parse(origin).expect("normalized URL");
        let host = url.host_str().unwrap_or_default();
        host == "localhost"
            || host == "[::1]"
            || host == "::1"
            || host
                .parse::<std::net::Ipv4Addr>()
                .is_ok_and(|ip| ip.octets()[0] == 127)
    }
}
/// 最外层 CORS 中间件：统一处理跨域预检（OPTIONS）与实际响应的 CORS/Vary 响应头。
/// 针对私有媒体流接口与 `/storage/` 公共静态资源，收窄允许方法为 `GET,HEAD,OPTIONS`
/// 并按需放行 `range` 请求头及暴露分片传输相关响应头（`content-range`、`accept-ranges` 等）。
pub(crate) async fn cors_middleware(
    State(policy): State<CorsPolicy>,
    request: Request<Body>,
    next: Next,
) -> Response {
    // 识别当前请求是否命中私有媒体读取或公共对象存储路由，以差异化控制方法与暴露头
    let private_media = request
        .extensions()
        .get::<MatchedPath>()
        .is_some_and(|path| path.as_str() == crate::media::private_read::CONTENT_ROUTE);
    let public_storage = request
        .uri()
        .path()
        .strip_prefix("/storage/")
        .is_some_and(|key| !key.is_empty());
    let media_read = private_media || public_storage;
    let route = request.extensions().get::<MatchedPath>().map(MatchedPath::as_str);
    let allowed_methods = if media_read {
        "GET,HEAD,OPTIONS"
    } else {
        ALLOWED_METHODS
    };
    let h = request.headers();
    let origin = h
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let mut allowed = policy.allows(origin);
    let preflight = request.method() == axum::http::Method::OPTIONS;
    // 预检阶段进一步校验浏览器声明的目标方法与自定义请求头是否全部在白名单内
    if let Some(method) = h.get("access-control-request-method").filter(|_| preflight) {
        allowed &= method
            .to_str()
            .is_ok_and(|m| allowed_methods.split(',').any(|v| v == m))
    }
    let mut requested = Vec::new();
    if let Some(headers) = h
        .get("access-control-request-headers")
        .filter(|_| preflight)
    {
        for name in headers.to_str().unwrap_or_default().split(',') {
            let name = name.trim().to_ascii_lowercase();
            allowed &= ALLOWED_HEADERS.split(',').any(|v| v == name)
                || (media_read && name == "range")
                || crate::ai::conversation_http::document_capability_header(route, &name);
            if !requested.contains(&name) {
                requested.push(name)
            }
        }
    }
    // 仅在源及预检约束均通过时构造回显式 CORS 响应头（携带凭证模式下禁止使用 `*`）
    let cors = if allowed {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("access-control-allow-origin", origin.to_owned()),
            ("access-control-allow-credentials", "true".into()),
            ("access-control-allow-methods", allowed_methods.into()),
            (
                "access-control-allow-headers",
                match (requested.is_empty(), media_read) {
                    (true, true) => format!("{ALLOWED_HEADERS},range"),
                    (true, false) => ALLOWED_HEADERS.into(),
                    (false, _) => requested.join(","),
                },
            ),
            (
                "access-control-expose-headers",
                if private_media {
                    "content-length,content-type,RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset,Retry-After,content-range,accept-ranges,content-disposition,x-request-id"
                } else if public_storage {
                    "content-length,content-type,RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset,Retry-After,content-range,accept-ranges,x-request-id"
                } else {
                    "content-length,content-type,RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset,Retry-After,x-request-id"
                }
                .into(),
            ),
            ("access-control-max-age", "86400".into()),
        ] {
            if let Ok(value) = HeaderValue::from_str(&value) {
                headers.insert(axum::http::header::HeaderName::from_static(name), value);
            }
        }
        headers
    } else {
        HeaderMap::new()
    };
    // OPTIONS 预检短路响应：无 Origin 或已放行返回 204，非法跨域预检直接拒绝 403
    let mut response = if preflight {
        if origin.is_empty() || allowed {
            StatusCode::NO_CONTENT.into_response()
        } else {
            ApiError::forbidden("Forbidden").into_response()
        }
    } else {
        next.run(request).await
    };
    response.headers_mut().extend(cors);
    // 私有媒体预检不经由内层业务处理器，需在此显式补齐禁止代理缓存头
    if private_media && preflight {
        response.headers_mut().insert(
            axum::http::header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
    }
    merge_vary(response.headers_mut());
    response
}
/// 幂等合并响应的 `Vary` 头，确保 CDN/代理按跨域协商维度隔离缓存。
/// 若响应已包含 `Vary: *` 则保留通配语义，否则去重追加 `Origin`、`Access-Control-Request-Method` 与 `Access-Control-Request-Headers`。
fn merge_vary(headers: &mut HeaderMap) {
    let existing = headers
        .get_all("vary")
        .iter()
        .filter_map(|h| h.to_str().ok())
        .collect::<Vec<_>>()
        .join(",");
    let mut values: Vec<String> = existing
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    if !values.iter().any(|v| v == "*") {
        for value in [
            "Origin",
            "Access-Control-Request-Method",
            "Access-Control-Request-Headers",
        ] {
            if !values.iter().any(|v| v.eq_ignore_ascii_case(value)) {
                values.push(value.to_owned())
            }
        }
    };
    if let Ok(v) = HeaderValue::from_str(&values.join(", ")) {
        headers.insert("vary", v);
    }
}
