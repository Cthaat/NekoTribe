// AI 领域根模块声明文件。
// 统一组织会话接口与存储、知识库检索问答、群组文档与草稿、审核辅助与反馈、
// 模型配置路由、配额限流、传输客户端、写作/翻译/摘要以及运维监控与审计等子模块，
// 并通过 `pub` / `pub(crate)` / 私有 `mod` 明确对外契约与内部实现边界。

// 会话 HTTP 入口、持久化存储及群组/审核业务能力
pub mod conversation_http;
pub mod conversation_store;
pub mod group_draft;
pub mod moderation_advice;
mod moderation_feedback;
pub mod group_evidence;
// 知识库检索问答流水线（引用解析、会话、历史上下文、外部索引、来源水合、群组文档与轮次状态机）
pub mod knowledge_citations;
pub mod knowledge_conversation;
pub mod knowledge_context;
pub mod knowledge_history;
mod knowledge_index;
pub mod knowledge_search_body;
pub mod knowledge_source;
mod knowledge_document;
pub mod knowledge_service;
pub mod knowledge_turn;
// 多模态图片描述、情感分析及社区公开条款权威目录
pub(crate) mod media_description;
pub mod sentiment;
pub mod public_terms_source;
pub mod public_terms_authority;
// 技能注册表、模型路由配置、配额限流、流式响应、运维面板与模型传输层
pub mod skill_selection;
pub mod skill_config_store;
pub mod model_config;
pub mod model_quota;
pub(crate) mod stream_response;
pub(crate) mod operations;
mod model_source;
pub mod transport;
// 用户自定义提供商、写作辅助、实时翻译、群组文档管理及频道/帖子摘要能力
pub mod user_provider;
pub mod writing;
pub(crate) mod translation;
mod candidate_session;
pub(crate) mod group_docs;
mod group_docs_store;
mod group_docs_write;
pub(crate) mod channel_digest;
mod summary_output;
mod channel_digest_source;
pub(crate) mod post_summary;
mod post_summary_source;
mod translation_binding;
mod translation_cache;
mod translation_links;
// AI 运行链路统一审计日志
mod run_audit;
