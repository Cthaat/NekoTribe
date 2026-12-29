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

#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("session store unavailable")]
pub struct SessionStoreError;
pub type StoreFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, SessionStoreError>> + Send + 'a>>;
pub trait SessionRepository: Send + Sync {
    fn summary_recipients(
        &self,
        _audience: crate::unread_events::Audience,
        _after: u64,
    ) -> StoreFuture<'_, Vec<u64>> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn unread_summary(
        &self,
        _viewer: u64,
        _accounts: String,
    ) -> StoreFuture<'_, Option<serde_json::Value>> {
        Box::pin(async { Err(SessionStoreError) })
    }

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
    fn send_direct_message_with_extras<'a>(
        &'a self,
        sender: u64,
        conversation: u64,
        input: crate::direct_send::Input,
        storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::direct_send::DirectSend> {
        Box::pin(async move {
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
    fn can_deliver_direct_read(
        &self,
        _user: u64,
        _conversation: u64,
        _reader: u64,
        _cursor: u64,
    ) -> StoreFuture<'_, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn can_read_chat_channel(&self, _user_id: u64, _channel_id: u64) -> StoreFuture<'_, bool> {
        Box::pin(async { Err(SessionStoreError) })
    }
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
    fn get_ui_preferences(
        &self,
        _user: u64,
    ) -> StoreFuture<'_, crate::users::ui_preferences::UiPreferencesRead> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn patch_ui_preferences<'a>(
        &'a self,
        _user: u64,
        _patch: &'a crate::users::ui_preferences::UiPreferencesPatch,
    ) -> StoreFuture<'a, crate::users::ui_preferences::UiPreferencesRead> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn write_group_post_bookmark(
        &self,
        _actor: u64,
        _group: u64,
        _post: u64,
        _bookmarked: bool,
    ) -> StoreFuture<'_, crate::group_post_bookmarks::WriteOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_my_group_bookmarks<'a>(
        &'a self,
        _viewer: u64,
        _page: crate::auth::session_list::SessionPage,
        _storage: &'a crate::auth::storage_urls::StorageUrlPolicy,
    ) -> StoreFuture<'a, crate::group_post_bookmarks::ListOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn create_user_feedback<'a>(
        &'a self,
        _user: u64,
        _input: &'a crate::users::feedback::ParsedFeedback,
    ) -> StoreFuture<'a, crate::users::feedback::FeedbackWriteOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn list_my_user_feedback(
        &self,
        _user: u64,
        _page: crate::auth::session_list::SessionPage,
    ) -> StoreFuture<'_, crate::users::feedback::FeedbackListOutcome> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn run_b31_oracle(
        &self,
        _op: crate::b31::oracle_store::B31OracleOp,
    ) -> StoreFuture<'_, crate::b31::oracle_store::B31OracleOutcome> {
        Box::pin(async { Ok(crate::b31::oracle_store::B31OracleOutcome::Fallback) })
    }
    fn preflight_private_media_upload(&self) -> StoreFuture<'_, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    fn preflight_media_preview_columns(&self) -> StoreFuture<'_, ()> {
        Box::pin(async { Err(SessionStoreError) })
    }
    // An error means the commit outcome may be unknown; callers must retain the object.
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
    fn touch<'a>(&'a self, claims: &'a TokenClaims) -> StoreFuture<'a, u64>;
    fn revoke<'a>(&'a self, user_id: u64, id: &'a str) -> StoreFuture<'a, u64>;
    fn revoke_others<'a>(&'a self, user_id: u64, current: &'a str) -> StoreFuture<'a, u64>;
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
    fn revoke_current<'a>(
        &'a self,
        _user_id: u64,
        _session: &'a str,
        _credential: &'a SessionCredential,
    ) -> StoreFuture<'a, u64> {
        Box::pin(async { Err(SessionStoreError) })
    }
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

pub enum SessionCredential {
    AccessJti(String),
    RefreshHash(String),
}

pub struct SessionRotation {
    pub user_id: u64,
    pub session_id: String,
    pub old_refresh_hash: String,
    pub refresh_hash: String,
    pub access_jti: String,
    pub access_expires_at: String,
    pub refresh_expires_at: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RefreshPolicy {
    pub access_seconds: u64,
    pub refresh_seconds: u64,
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
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CorsPolicy {
    pub origins: Vec<String>,
    pub localhost: bool,
}
#[derive(Clone)]
pub(crate) struct NativeState {
    pub(crate) codec: Arc<TokenCodec>,
    pub(crate) repository: Arc<dyn SessionRepository>,
    pub(crate) clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    pub(crate) refresh_policy: RefreshPolicy,
    pub(crate) storage_urls: crate::auth::storage_urls::StorageUrlPolicy,
    pub(crate) otp_mailer: Arc<dyn crate::auth::otp::OtpMailer>,
    pub(crate) cors: CorsPolicy,
    pub(crate) notification_source: Option<Arc<dyn crate::notification_source::NotificationSource>>,
    pub(crate) notification_publisher:
        Option<Arc<dyn crate::notification_events::NotificationPublisher>>,
    pub(crate) calls: crate::webrtc::Runtime,
}
pub fn build_native_router(
    codec: TokenCodec,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
) -> Router {
    build_native_router_with_refresh(codec, repository, cors, clock, RefreshPolicy::default())
}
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
    // Standalone repository-injected routers have no deployment Redis client.
    build_native_router_with_admission(
        codec,
        repository,
        cors,
        clock,
        refresh_policy,
        storage_urls,
        otp_mailer,
        notification_source,
        notification_publisher,
        None,
    )
}

pub(crate) fn build_native_router_with_admission(
    codec: TokenCodec,
    repository: Arc<dyn SessionRepository>,
    cors: CorsPolicy,
    clock: Arc<dyn Fn() -> u64 + Send + Sync>,
    refresh_policy: RefreshPolicy,
    storage_urls: crate::auth::storage_urls::StorageUrlPolicy,
    otp_mailer: Arc<dyn crate::auth::otp::OtpMailer>,
    notification_source: Option<Arc<dyn crate::notification_source::NotificationSource>>,
    notification_publisher: Option<Arc<dyn crate::notification_events::NotificationPublisher>>,
    admission: Option<crate::middleware::rate_limit::Admission>,
) -> Router {
    let calls = crate::webrtc::Runtime::new(notification_publisher.as_deref());
    let mut inference = Router::new()
        .merge(crate::ai::translation::router())
        .merge(crate::ai::post_summary::router())
        .merge(crate::ai::channel_digest::router());
    if admission.is_none() {
        // These operations require admission even on a standalone injected router.
        inference = inference.layer(middleware::from_fn(crate::middleware::rate_limit::admit));
    }
    let routes = inference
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
        .merge(if crate::media::preview::enabled() {
            Router::new()
                .route(
                    "/api/v2/media/uploads/init",
                    post(crate::media::direct_upload::init),
                )
                .route(
                    "/api/v2/media/uploads/{upload_id}/complete",
                    post(crate::media::complete::complete),
                )
        } else {
            Router::new()
        })
        .route("/api/v2/media", post(crate::media::upload::upload))
        .route(
            crate::media::upload::PRIVATE_UPLOAD_ROUTE,
            post(crate::media::upload::upload_private),
        )
        .route(
            "/api/v2/users/me/avatar",
            axum::routing::put(crate::users::avatar::upload),
        )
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
            get(crate::chat_message_history::list)
                .post(crate::chat_message_send::send)
                .layer(axum::Extension(
                    crate::chat_message_send::idempotency::Local::default(),
                )),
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
            "/api/v2/groups/{id}/posts/{post_id}/bookmarks",
            axum::routing::post(crate::group_post_bookmarks::toggle)
                .delete(crate::group_post_bookmarks::toggle),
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
            "/api/v2/users/me/ui-preferences",
            get(crate::users::ui_preferences::get).patch(crate::users::ui_preferences::patch),
        )
        .route(
            "/api/v2/users/me/group-bookmarks",
            get(crate::group_post_bookmarks::list_mine),
        )
        .route(
            "/api/v2/feedback",
            axum::routing::post(crate::users::feedback::create),
        )
        .route(
            "/api/v2/users/me/feedback",
            get(crate::users::feedback::list_mine),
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
        .layer(middleware::from_fn_with_state(
            (
                notification_publisher
                    .clone()
                    .filter(|_| crate::unread_summary::enabled()),
                repository.clone(),
            ),
            crate::unread_events::scope,
        ));
    let routes = match admission {
        Some(store) => routes
            .route_layer(middleware::from_fn(crate::middleware::rate_limit::admit))
            .layer(axum::Extension(store)),
        None => routes,
    };
    routes
        .fallback(|| async { ApiError::route_not_found() })
        .layer(middleware::from_fn(crate::middleware::cache::api_no_store))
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

async fn logout(
    State(state): State<NativeState>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let headers = parts.headers;
    let refresh = refresh_credential(&headers, body).await.unwrap_or_default();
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
    if let Some((claims, credential)) = verified {
        state
            .repository
            .revoke_current(claims.user_id, &claims.session_id, &credential)
            .await
            .map_err(|_| ApiError::server_error("服务器内部错误"))?;
    }
    let mut response = Json(V2Response::null("logout success")).into_response();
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
    let claims = state
        .codec
        .verify_for_rotation(&token, now)
        .map_err(|_| unauthorized())?;
    let policy = state.refresh_policy;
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
    if count != 1 {
        return Err(unauthorized());
    }
    let mut response = Json(V2Response::ok(json!({
        "session_id": claims.session_id, "access_token": access, "refresh_token": refresh,
        "access_token_expires_at": access_date, "refresh_token_expires_at": refresh_date,
    })))
    .into_response();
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
    let bytes = axum::body::to_bytes(body, 1024 * 1024).await.ok()?;
    if media_type == "application/x-www-form-urlencoded" {
        let text = std::str::from_utf8(&bytes).ok()?;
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
    if state.repository.touch(&claims).await.unwrap_or(0) != 1 {
        return Err(ApiError::unauthorized("Token无效或已过期"));
    }
    // OriginalUri preserves opaque encoding; Axum Path would percent-decode it.
    let id = uri
        .path()
        .strip_prefix("/api/v2/auth/sessions/")
        .unwrap_or_default();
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

pub const ALLOWED_HEADERS:&str="authorization,content-type,accept,origin,x-requested-with,x-request-id,traceparent,x-client-platform,x-client-route,x-client-component,x-client-source,x-client-referer,x-device-fingerprint,x-device-info";
pub const ALLOWED_METHODS: &str = "GET,POST,PUT,PATCH,DELETE,OPTIONS";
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
pub(crate) async fn cors_middleware(
    State(policy): State<CorsPolicy>,
    request: Request<Body>,
    next: Next,
) -> Response {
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
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(MatchedPath::as_str);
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
                || (route == Some("/api/v2/chat/channels/{channel_id}/messages")
                    && name == "idempotency-key"
                    && h.get("access-control-request-method")
                        .is_some_and(|m| m == "POST"))
                || crate::ai::conversation_http::document_capability_header(route, &name);
            if !requested.contains(&name) {
                requested.push(name)
            }
        }
    }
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
                    "content-length,content-type,RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset,Retry-After,content-range,accept-ranges,content-disposition,x-request-id,traceparent"
                } else if public_storage {
                    "content-length,content-type,RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset,Retry-After,content-range,accept-ranges,x-request-id,traceparent"
                } else {
                    "content-length,content-type,RateLimit-Limit,RateLimit-Remaining,RateLimit-Reset,Retry-After,x-request-id,traceparent"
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
    if private_media && preflight {
        response.headers_mut().insert(
            axum::http::header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
    }
    merge_vary(response.headers_mut());
    response
}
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
