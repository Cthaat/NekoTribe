// AI 会话体系的统一 HTTP 处理器模块。
// 负责挂载于 `/api/v2/ai/...` 下的能力探测、知识问答生成、群运营草稿、审核建议及反馈、写作生成，
// 以及会话 CRUD 与消息分页；内部通过 `CancelOnDrop` 将客户端断连转化为后台取消信号，
// 并对受保护群组知识文档请求执行实时会话校验与 `Cache-Control: private, no-store` 响应保护。

use super::knowledge_source::ScopeName;
use crate::{
    ai::conversation_store::{self, AiOperation, Error, Input, ModerationPolicy},
    auth::sessions::NativeState,
    httpx::{errors::ApiError, response::V2Response},
    posts::bookmark::interaction_actor,
};
use axum::{
    Extension, Json,
    body::{Body, to_bytes},
    extract::{OriginalUri, Path, State},
    http::{Request, StatusCode},
    response::{IntoResponse, Response},
};
use std::sync::Arc;

/// 供 Axum Extension 注入的知识库只读存储运行时句柄。
#[derive(Clone)]
pub struct KnowledgeRuntime(pub Arc<dyn crate::ai::knowledge_service::KnowledgeStore>);

/// 查询当前用户可用的 AI 功能开关、技能列表、推理服务就绪态与模型配置修订号。
pub(crate) async fn availability(
    State(state): State<NativeState>,
    models: Option<Extension<crate::ai::writing::Settings>>,
    personal: Option<Extension<super::user_provider::Settings>>,
    request: Request<Body>,
) -> Response {
    async {
        let (parts, _) = request.into_parts();
        let actor = interaction_actor(&state, &parts.headers).await?;
        let mut value = state
            .repository
            .ai_conversation(
                actor,
                AiOperation::Availability,
                ModerationPolicy::new("", ""),
            )
            .await
            .map_err(|_| {
                ApiError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    50301,
                    "服务暂不可用，请稍后重试。",
                )
            })?
            .map_err(|_| {
                ApiError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    50301,
                    "服务暂不可用，请稍后重试。",
                )
            })?;
        let enabled = |feature: &str| value[feature].as_bool().unwrap_or(false);
        let flags = super::skill_selection::UserAvailability {
            knowledge: enabled("knowledge"),
            writing: enabled("writing"),
            group: enabled("group"),
            moderation: enabled("moderation"),
        };
        if let Some(data) = value.as_object_mut() {
            data.insert("skills".into(), serde_json::json!(flags.skills()));
            let settings = models
                .map(|Extension(settings)| settings)
                .unwrap_or_default();
            // 若用户开启了写作功能，优先探测其是否配置了个人模型供应商；未配置时回落到服务端默认推理检查。
            let personal_inference = if flags.writing {
                match super::user_provider::writing_connection(
                    state.repository.as_ref(),
                    super::user_provider::configured(personal.as_ref()),
                    actor,
                )
                .await
                {
                    Ok(Some(_)) => Some(true),
                    Ok(None) => None,
                    Err(_) => Some(false),
                }
            } else {
                None
            };
            let (inference, revision) =
                inference_availability(&settings, flags, personal_inference).await;
            data.insert("inference".into(), inference);
            data.insert("model_config_revision".into(), serde_json::json!(revision));
        }
        Ok::<_, ApiError>(Json(V2Response::ok(value)))
    }
    .await
    .into_response()
}

/// 结合服务端模型路由配置、各角色 API Key 环境变量健康度与个人写作覆盖态，计算各 AI 角色推理可用性。
async fn inference_availability(
    settings: &crate::ai::writing::Settings,
    flags: super::skill_selection::UserAvailability,
    personal_writing: Option<bool>,
) -> (serde_json::Value, Option<u64>) {
    use super::model_config::ModelRouter;
    let router = settings
        .configuration()
        .await
        .filter(|raw| raw.len() <= 65536)
        .and_then(|raw| ModelRouter::from_json(&raw).ok());
    // 以 `knowledge` 角色路由的配置修订号作为全局基线版本。
    let revision = router
        .as_ref()
        .and_then(|router| router.select("knowledge", &[]).ok())
        .map(|model| model.configuration_revision)
        .filter(|revision| *revision <= 999_999_999_999_999);
    // 校验目标角色已配置且其声明的密钥环境变量存在、非空且仅含可见 ASCII 字符。
    let configured = |role: &str| {
        router
            .as_ref()
            .and_then(|router| router.select(role, &[]).ok())
            .is_some_and(|model| {
                revision.is_some()
                    && model.api_key_env.is_none_or(|reference| {
                        std::env::var(reference).is_ok_and(|key| {
                            !key.is_empty() && key.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
                        })
                    })
            })
    };
    let inference = serde_json::json!({
        "knowledge": flags.knowledge && configured("knowledge"),
        "writing": flags.writing && personal_writing.unwrap_or_else(|| configured("writing")),
        "group": flags.group && configured("agent"),
        "moderation": flags.moderation && configured("moderation")
    });
    (inference, revision)
}

/// 审核权限策略的环境变量配置载体。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ModerationSettings {
    pub allow_all: String,
    pub accounts: String,
}
impl ModerationSettings {
    /// 从环境变量读取函数构造审核配置。
    pub fn from_lookup(get: &impl Fn(&str) -> Option<String>) -> Self {
        Self {
            allow_all: get("MODERATION_ALLOW_ALL").unwrap_or_default(),
            accounts: get("MODERATION_ADMIN_ACCOUNTS").unwrap_or_default(),
        }
    }
    /// 转换为仓储层使用的 `ModerationPolicy`。
    pub(crate) fn policy(&self) -> ModerationPolicy {
        ModerationPolicy::new(&self.allow_all, &self.accounts)
    }
}
/// 若响应涉及受保护群组知识文档，则强制附加 `Cache-Control: private, no-store` 防止代理或浏览器缓存敏感正文。
fn private_document_response(mut response: Response, documents: bool) -> Response {
    if documents {
        response.headers_mut().insert(axum::http::header::CACHE_CONTROL,
            axum::http::HeaderValue::from_static("private, no-store"));
    }
    response
}

/// 判断给定路由与请求头名是否属于允许透传的群组知识文档能力协商头（供 CORS/中间件放行判断）。
pub(crate) fn document_capability_header(path: Option<&str>, header: &str) -> bool {
    super::knowledge_document::read_enabled()
        && header == super::knowledge_document::CAPABILITY_HEADER
        && matches!(path, Some("/api/v2/ai/conversations/{id}/messages" | "/api/v2/ai/conversations/{id}/knowledge-generate"))
}

/// 知识问答生成 HTTP 处理器：按客户端能力头区分常规知识问答与受保护群组知识文档问答路径。
pub(crate) async fn generate_knowledge(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    writing: Option<Extension<crate::ai::writing::Settings>>,
    knowledge: Option<Extension<KnowledgeRuntime>>,
    quota: Option<Extension<super::model_quota::AiModelQuota>>,
    pool: Option<Extension<crate::db::pool::OraclePool>>,
    request: Request<Body>,
) -> Response {
    let (sender, signal) = tokio::sync::watch::channel(false);
    let _cancel = CancelOnDrop(sender);
    async {
        use crate::ai::{
            knowledge_conversation::Error as KnowledgeError, knowledge_turn::TurnError,
        };
        let (parts, body) = request.into_parts();
        // 当功能开关允许且客户端显式携带文档能力头时，切换为受保护文档会话校验路径。
        let selected_documents = super::knowledge_document::selection_requested()
            && super::knowledge_document::client_supports_documents(&parts.headers);
        let document_session = selected_documents
            .then(|| super::candidate_session::claims(&state, &crate::auth::sessions::access_token(&parts.headers)))
            .transpose()?;
        let actor = if let Some(ref session) = document_session {
            let Extension(pool) = pool.ok_or_else(super::translation::unavailable)?;
            super::candidate_session::current(&pool, session).await?;
            if !super::knowledge_document::selection_enabled() {
                return Err(super::translation::unavailable());
            }
            session.user_id
        } else {
            interaction_actor(&state, &parts.headers).await?
        };
        if !conversation_store::valid_uuid(&id) {
            return Err(ApiError::not_found("会话不存在"));
        }
        let bytes = to_bytes(body, 4096)
            .await
            .map_err(|_| ApiError::bad_request("知识检索参数错误"))?;
        let input = crate::ai::knowledge_search_body::parse(&bytes)
            .map_err(|_| ApiError::bad_request("知识检索参数错误"))?;
        let unavailable = || {
            ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                50301,
                "服务暂不可用，请稍后重试。",
            )
        };
        let runtime = knowledge.ok_or_else(unavailable)?.0;
        let config = writing.map(|Extension(s)| s).unwrap_or_default();
        let configuration = config.configuration().await.ok_or_else(unavailable)?;
        let policy = settings.map(|Extension(s)| s).unwrap_or_default().policy();
        let document_requested = document_session.is_some();
        let result = crate::ai::knowledge_conversation::generate_for_http(
            state.repository.as_ref(),
            runtime.0.as_ref(),
            actor,
            &id,
            policy,
            &configuration,
            Some(signal),
            &input,
            quota.as_ref().map(|Extension(value)| value),
            document_session,
        )
        .await;
        // 细粒度映射领域错误：受保护文档请求下将 Forbidden 折叠为 404 以隐藏私密群存在性。
        let result = match result {
            Ok(message) => message,
            Err(KnowledgeError::Knowledge(TurnError::Quota(quota_error))) => {
                return Ok(quota_error.into_response());
            }
            Err(KnowledgeError::Knowledge(TurnError::Session)) => return Err(super::candidate_session::denied()),
            Err(KnowledgeError::Knowledge(TurnError::SourceChanged)) if document_requested => {
                return Err(error(Error::Conflict));
            }
            Err(KnowledgeError::Knowledge(TurnError::Hidden)) => return Err(error(Error::NotFound)),
            Err(KnowledgeError::Store(Error::Forbidden) | KnowledgeError::Knowledge(TurnError::Forbidden))
                if document_requested => return Err(error(Error::NotFound)),
            Err(KnowledgeError::Knowledge(TurnError::Forbidden)) => {
                return Err(error(Error::Forbidden));
            }
            Err(KnowledgeError::Store(e)) => return Err(error(e)),
            Err(KnowledgeError::Repository) => {
                return Err(ApiError::server_error("服务器内部错误"));
            }
            Err(
                KnowledgeError::Context
                | KnowledgeError::Knowledge(TurnError::InvalidSource | TurnError::ContextTooLarge),
            ) => {
                return Err(ApiError::bad_request("知识会话上下文不可用"));
            }
            Err(_) => return Err(unavailable()),
        };
        let status = if result.is_some() {
            "generated"
        } else {
            "insufficient_evidence"
        };
        let response = Json(V2Response::ok(
            serde_json::json!({"status":status,"message":result}),
        )).into_response();
        Ok::<_, ApiError>(private_document_response(response, document_requested))
    }
    .await
    .into_response()
}
/// RAII 取消守卫：当 Axum 请求 Future 因客户端断连被丢弃时，通过 `watch` 通道通知下游中止推理。
struct CancelOnDrop(tokio::sync::watch::Sender<bool>);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.send_replace(true);
    }
}
/// 群运营草稿生成 HTTP 处理器：解析请求、透传可选情绪客户端与取消守卫，返回生成结果或证据不足状态。
pub(crate) async fn generate_group(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    writing: Option<Extension<crate::ai::writing::Settings>>,
    quota: Option<Extension<super::model_quota::AiModelQuota>>,
    sentiment: Option<Extension<super::sentiment::SentimentFlow>>,
    request: Request<Body>,
) -> Response {
    let (sender, signal) = tokio::sync::watch::channel(false);
    let _cancel = CancelOnDrop(sender);
    async {
        let (parts, body) = request.into_parts();
        let actor = interaction_actor(&state, &parts.headers).await?;
        if !conversation_store::valid_uuid(&id) {
            return Err(ApiError::not_found("会话不存在"));
        }
        let bytes = to_bytes(body, 4096)
            .await
            .map_err(|_| ApiError::bad_request("群运营草稿参数错误"))?;
        let request = crate::ai::group_draft::Request::parse(&bytes)
            .ok_or_else(|| ApiError::bad_request("群运营草稿参数错误"))?;
        let policy = settings
            .map(|Extension(value)| value)
            .unwrap_or_default()
            .policy();
        let config = writing.map(|Extension(value)| value).unwrap_or_default();
        let result = crate::ai::group_draft::generate(
            state.repository.as_ref(),
            actor,
            &id,
            policy,
            &config,
            request,
            Some(signal),
            quota.as_ref().map(|Extension(value)| value),
            sentiment
                .as_ref()
                .map(|Extension(value)| value)
                .or_else(|| super::sentiment::configured()),
        )
        .await;
        let result = match result {
            Ok(message) => message,
            Err(crate::ai::group_draft::Error::Quota(quota_error)) => {
                return Ok(quota_error.into_response());
            }
            Err(crate::ai::group_draft::Error::Store(Error::Invalid)) => {
                return Err(ApiError::bad_request("群运营草稿参数错误"));
            }
            Err(crate::ai::group_draft::Error::Store(e)) => return Err(error(e)),
            Err(crate::ai::group_draft::Error::Unavailable) => {
                return Err(error(Error::SchemaUnavailable));
            }
        };
        let status = if result.is_some() {
            "generated"
        } else {
            "insufficient_evidence"
        };
        Ok::<_, ApiError>(
            Json(V2Response::ok(
                serde_json::json!({"status": status, "message": result}),
            ))
            .into_response(),
        )
    }
    .await
    .into_response()
}
/// 审核建议生成 HTTP 处理器：支持本地存储媒体取证，按 `moderation_advice` 编排并返回建议消息。
pub(crate) async fn generate_moderation(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    model: Option<Extension<crate::ai::writing::Settings>>,
    quota: Option<Extension<super::model_quota::AiModelQuota>>,
    storage: Option<Extension<crate::storage::local_http::LocalStorageConfig>>,
    request: Request<Body>,
) -> Response {
    use crate::ai::moderation_advice as review;
    let (sender, signal) = tokio::sync::watch::channel(false);
    let _cancel = CancelOnDrop(sender);
    async {
        let (parts, body) = request.into_parts();
        let actor = interaction_actor(&state, &parts.headers).await?;
        if !conversation_store::valid_uuid(&id) {
            return Err(ApiError::not_found("会话不存在"));
        }
        let bytes = to_bytes(body, 4096)
            .await
            .map_err(|_| ApiError::bad_request("审核建议参数错误"))?;
        let input = review::Request::parse(&bytes)
            .ok_or_else(|| ApiError::bad_request("审核建议参数错误"))?;
        let policy = settings
            .map(|Extension(value)| value)
            .unwrap_or_default()
            .policy();
        let config = model.map(|Extension(value)| value).unwrap_or_default();
        let result = review::generate(
            state.repository.as_ref(),
            actor,
            &id,
            policy,
            &config,
            input,
            Some(signal),
            quota.as_ref().map(|Extension(value)| value),
            storage.map(|Extension(value)| value),
        )
        .await;
        let result = match result {
            Ok(message) => message,
            Err(review::Error::Quota(quota_error)) => return Ok(quota_error.into_response()),
            Err(review::Error::Store(Error::Invalid)) => {
                return Err(ApiError::bad_request("审核建议参数错误"));
            }
            Err(review::Error::Store(e)) => return Err(error(e)),
            Err(review::Error::Unavailable) => return Err(error(Error::SchemaUnavailable)),
        };
        let status = if result.is_some() {
            "generated"
        } else {
            "insufficient_evidence"
        };
        Ok::<_, ApiError>(
            Json(V2Response::ok(
                serde_json::json!({"status":status,"message":result}),
            ))
            .into_response(),
        )
    }
    .await
    .into_response()
}
/// 审核建议反馈保存 HTTP 处理器：校验会话与消息 UUID 及评分载荷后落盘。
pub(crate) async fn save_moderation_feedback(
    State(state): State<NativeState>,
    Path((id, message_id)): Path<(String, String)>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    async {
        let (parts, body) = request.into_parts();
        let actor = interaction_actor(&state, &parts.headers).await?;
        if !conversation_store::valid_uuid(&id) || !conversation_store::valid_uuid(&message_id) {
            return Err(error(Error::NotFound));
        }
        let invalid = || ApiError::bad_request("审核反馈参数错误");
        let bytes = to_bytes(body, 4096).await.map_err(|_| invalid())?;
        let rating = super::moderation_feedback::parse_rating(&bytes).ok_or_else(invalid)?;
        let policy = settings
            .map(|Extension(value)| value)
            .unwrap_or_default()
            .policy();
        let result = state
            .repository
            .ai_conversation(
                actor,
                AiOperation::ModerationFeedbackSave {
                    id,
                    message_id,
                    rating,
                },
                policy,
            )
            .await
            .map_err(|_| error(Error::SchemaUnavailable))?
            .map_err(|failure| match failure {
                Error::Invalid => invalid(),
                Error::Store => error(Error::SchemaUnavailable),
                other => error(other),
            })?;
        Ok::<_, ApiError>(Json(V2Response::ok(result)))
    }
    .await
    .into_response()
}

/// 写作辅助生成 HTTP 处理器：结合服务端配置或用户个人模型供应商执行写作推理并保存助手回复。
pub(crate) async fn generate(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    writing: Option<Extension<crate::ai::writing::Settings>>,
    quota: Option<Extension<super::model_quota::AiModelQuota>>,
    personal: Option<Extension<super::user_provider::Settings>>,
    request: Request<Body>,
) -> Response {
    let (sender, signal) = tokio::sync::watch::channel(false);
    let _cancel = CancelOnDrop(sender);
    async {
        let (parts, body) = request.into_parts();
        let actor = interaction_actor(&state, &parts.headers).await?;
        if !conversation_store::valid_uuid(&id) {
            return Err(ApiError::not_found("会话不存在"));
        }
        let policy = settings.map(|Extension(s)| s).unwrap_or_default().policy();
        let config = writing.map(|Extension(s)| s).unwrap_or_default();
        use crate::ai::writing::{self, Error as WritingError};
        let bytes = to_bytes(body, 4096)
            .await
            .map_err(|_| ApiError::bad_request("写作生成参数错误"))?;
        let input = writing::parse_request(&bytes)
            .ok_or_else(|| ApiError::bad_request("写作生成参数错误"))?;
        let result = writing::generate(
            state.repository.as_ref(),
            actor,
            &id,
            policy,
            &config,
            Some(signal),
            quota.as_ref().map(|Extension(value)| value),
            input,
            super::user_provider::configured(personal.as_ref()),
        )
        .await;
        let value = match result {
            Ok(value) => value,
            Err(WritingError::Quota(quota_error)) => return Ok(quota_error.into_response()),
            Err(WritingError::Store(e)) => return Err(error(e)),
            Err(WritingError::Repository) => return Err(ApiError::server_error("服务器内部错误")),
            Err(WritingError::Context) => {
                return Err(ApiError::bad_request("会话内容无法用于生成"));
            }
            Err(WritingError::Unavailable) => return Err(error(Error::SchemaUnavailable)),
        };
        Ok::<_, ApiError>(Json(V2Response::ok(value)).into_response())
    }
    .await
    .into_response()
}
/// 将 `conversation_store::Error` 映射为统一的客户端可读 HTTP 错误响应。
fn error(error: Error) -> ApiError {
    match error {
        Error::Invalid => ApiError::bad_request("会话参数错误"),
        Error::NotFound => ApiError::not_found("会话不存在"),
        Error::Session => super::candidate_session::denied(),
        Error::Forbidden => ApiError::forbidden("权限不足"),
        Error::Conflict => ApiError::conflict("会话已变更，请重试"),
        Error::SchemaUnavailable => ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        ),
        Error::Store => ApiError::server_error("服务器内部错误"),
    }
}
/// 解析会话消息序列号游标分页参数：`after_sequence` 与 `before_sequence` 互斥，拒绝重复键与前导零。
fn page(query: &str) -> Result<(i64, i64, i64), ApiError> {
    let url = reqwest::Url::parse(&format!("http://localhost/?{query}"))
        .map_err(|_| ApiError::bad_request("分页参数错误"))?;
    let (mut after, mut before, mut limit) = (None, None, None);
    for (key, value) in url.query_pairs() {
        let (target, max) = match key.as_ref() {
            "after_sequence" => (&mut after, 9_999_999_999),
            "before_sequence" => (&mut before, 10_000_000_000),
            "limit" => (&mut limit, 50),
            _ => continue,
        };
        let s = value.as_ref();
        if target.is_some()
            || s.is_empty()
            || (s.len() > 1 && s.starts_with('0'))
            || !s.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(ApiError::bad_request("分页参数错误"));
        }
        let n = s
            .parse::<i64>()
            .map_err(|_| ApiError::bad_request("分页参数错误"))?;
        if n > max {
            return Err(ApiError::bad_request("分页参数错误"));
        }
        *target = Some(n);
    }
    let limit = limit.unwrap_or(20);
    // `before_sequence` 不能为 0，且不可与 `after_sequence` 同时传入。
    if limit < 1 || before.is_some_and(|n| n == 0 || after.is_some()) {
        return Err(ApiError::bad_request("分页参数错误"));
    }
    Ok((after.unwrap_or(0), before.unwrap_or(0), limit))
}
/// 解析当前用户会话列表的多维查询参数（游标、条数、用途、群组、知识范围及审核对象），并校验字段组合合法性。
fn owned_page(query: &str) -> Result<AiOperation, ApiError> {
    let url = reqwest::Url::parse(&format!("http://localhost/?{query}"))
        .map_err(|_| ApiError::bad_request("分页参数错误"))?;
    let (mut after, mut limit, mut purpose) = (None, None, None);
    let mut group_id = None;
    let mut knowledge_scope = None;
    let (mut target_kind, mut target_id) = (None, None);
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "after_id" => {
                if after.is_some() || (!value.is_empty() && !conversation_store::valid_uuid(&value))
                {
                    return Err(ApiError::bad_request("分页参数错误"));
                }
                after = Some(value.into_owned());
            }
            "limit" => {
                if limit.is_some()
                    || value.is_empty()
                    || (value.len() > 1 && value.starts_with('0'))
                    || !value.bytes().all(|b| b.is_ascii_digit())
                {
                    return Err(ApiError::bad_request("分页参数错误"));
                }
                let n = value
                    .parse::<i64>()
                    .map_err(|_| ApiError::bad_request("分页参数错误"))?;
                if !(1..=50).contains(&n) {
                    return Err(ApiError::bad_request("分页参数错误"));
                }
                limit = Some(n);
            }
            "purpose" => {
                if purpose.is_some()
                    || value.is_empty()
                    || !conversation_store::valid_list_purpose(&value)
                {
                    return Err(ApiError::bad_request("会话用途错误"));
                }
                purpose = Some(value.into_owned());
            }
            "group_id" => {
                if group_id.is_some()
                    || value.is_empty()
                    || value.starts_with('0')
                    || !value.bytes().all(|b| b.is_ascii_digit())
                {
                    return Err(ApiError::bad_request("群组参数错误"));
                }
                group_id = Some(
                    value
                        .parse::<i64>()
                        .ok()
                        .filter(|id| (1..=9007199254740991).contains(id))
                        .ok_or_else(|| ApiError::bad_request("群组参数错误"))?,
                );
            }
            "knowledge_scope" => {
                if knowledge_scope.is_some() {
                    return Err(ApiError::bad_request("知识范围错误"));
                }
                knowledge_scope = Some(
                    ScopeName::parse(&value)
                        .ok_or_else(|| ApiError::bad_request("知识范围错误"))?,
                );
            }
            "target_type" => {
                if target_kind.is_some()
                    || !matches!(
                        value.as_ref(),
                        "post" | "comment" | "group_post" | "group_post_comment"
                    )
                {
                    return Err(ApiError::bad_request("审核对象错误"));
                }
                target_kind = Some(value.into_owned());
            }
            "target_id" => {
                if target_id.is_some()
                    || value.is_empty()
                    || value.len() > 15
                    || value.starts_with('0')
                    || !value.bytes().all(|b| b.is_ascii_digit())
                {
                    return Err(ApiError::bad_request("审核对象错误"));
                }
                target_id = Some(value.into_owned());
            }
            _ => (),
        }
    }
    // 仅指定了 `knowledge_scope` 而省略 `purpose` 时，隐式推断用途为 `"knowledge"`。
    if knowledge_scope.is_some() && purpose.is_none() {
        purpose = Some("knowledge".into());
    }
    let purpose = purpose.unwrap_or_default();
    if !conversation_store::valid_list_scope(&purpose, knowledge_scope, group_id) {
        return Err(ApiError::bad_request("会话参数错误"));
    }
    // 审核对象筛选要求 `target_type` 与 `target_id` 成对出现且仅用于 `moderation` 会话。
    let target_title = match (target_kind, target_id) {
        (None, None) => String::new(),
        (Some(kind), Some(id)) if purpose == "moderation" => {
            format!("moderation:{kind}:{id}")
        }
        _ => return Err(ApiError::bad_request("审核对象错误")),
    };
    Ok(AiOperation::ListOwned {
        after: after.unwrap_or_default(),
        limit: limit.unwrap_or(20),
        purpose,
        group_id,
        knowledge_scope,
        target_title,
    })
}
/// 读取上限 1MB 的 JSON 对象请求体，同时拦截重复键导致的成员数膨胀。
async fn json_body(body: Body) -> Result<serde_json::Map<String, serde_json::Value>, ApiError> {
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|value| match value {
            serde_json::Value::Object(fields)
                if !super::knowledge_search_body::has_too_many_members(&bytes, fields.len()) =>
            {
                Some(fields)
            }
            _ => None,
        })
        .ok_or_else(|| ApiError::bad_request("请求体必须是 JSON 对象"))
}
/// 解析创建会话的 JSON 载荷并校验白名单键、`knowledge_scope` 与 `group_id` 的组合合法性。
fn parse_create(body: serde_json::Map<String, serde_json::Value>) -> Result<Input, ApiError> {
    if body.keys().any(|key| {
        !matches!(
            key.as_str(),
            "purpose" | "group_id" | "title" | "knowledge_scope"
        )
    }) {
        return Err(ApiError::bad_request("会话参数错误"));
    }
    let purpose = body
        .get("purpose")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::bad_request("会话用途错误"))?
        .to_owned();
    let knowledge_scope = match body.get("knowledge_scope") {
        None => ScopeName::Public,
        Some(value) if purpose == "knowledge" => value
            .as_str()
            .and_then(ScopeName::parse)
            .ok_or_else(|| ApiError::bad_request("知识范围错误"))?,
        _ => return Err(ApiError::bad_request("知识范围错误")),
    };
    let group_id = match body.get("group_id") {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => {
            let n = v
                .as_f64()
                .filter(|n| {
                    n.is_finite() && n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0
                })
                .ok_or_else(|| ApiError::bad_request("群组参数错误"))?;
            Some(n as i64)
        }
    };
    let title = match body.get("title") {
        None | Some(serde_json::Value::Null) => String::new(),
        Some(v) => v
            .as_str()
            .ok_or_else(|| ApiError::bad_request("会话标题错误"))?
            .to_owned(),
    };
    conversation_store::validate(Input {
        purpose,
        group_id,
        knowledge_scope,
        title,
    })
    .map_err(|_| ApiError::bad_request("会话参数错误"))
}
#[cfg(test)]
mod knowledge_scope_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_knowledge_scope_on_create_and_listing() {
        let create = |body: serde_json::Value| parse_create(body.as_object().unwrap().clone());
        assert!(create(json!({"purpose":"knowledge"})).is_ok());
        assert!(create(json!({"purpose":"knowledge","knowledge_scope":"personal"})).is_ok());
        assert!(
            create(json!({"purpose":"knowledge","knowledge_scope":"group","group_id":42})).is_ok()
        );
        assert!(create(json!({"purpose":"knowledge","knowledge_scope":"group"})).is_err());
        assert!(
            create(json!({"purpose":"knowledge","knowledge_scope":"personal","group_id":42}))
                .is_err()
        );
        assert!(create(json!({"purpose":"writing","knowledge_scope":"public"})).is_err());
        assert!(create(json!({"purpose":"knowledge","knowledge_scope":null})).is_err());
        assert!(owned_page("purpose=knowledge&knowledge_scope=group&group_id=42").is_ok());
        assert!(owned_page("purpose=knowledge&knowledge_scope=personal").is_ok());
        assert!(owned_page("purpose=knowledge&knowledge_scope=personal&group_id=42").is_err());
        assert!(owned_page("purpose=writing&knowledge_scope=public").is_err());
    }
}

/// 通用会话 CRUD 与消息读写的统一执行器；在文档能力开启的 `list` 请求上切换为带会话校验的文档历史通道。
async fn execute(
    state: NativeState,
    request: Request<Body>,
    settings: Option<Extension<ModerationSettings>>,
    kind: &str,
    id: Option<String>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    // 拉取消息列表且客户端声明支持群组知识文档时，使用 `candidate_session` 解析凭据供存储层实时核验。
    let document_session = (kind == "list" && super::knowledge_document::read_enabled()
        && super::knowledge_document::client_supports_documents(&parts.headers))
        .then(|| super::candidate_session::claims(&state, &crate::auth::sessions::access_token(&parts.headers)))
        .transpose()?;
    let actor = if let Some(ref session) = document_session {
        session.user_id
    } else {
        interaction_actor(&state, &parts.headers).await?
    };
    if let Some(id) = &id {
        if !conversation_store::valid_uuid(id) {
            return Err(ApiError::not_found("会话不存在"));
        }
    }
    let document_requested = document_session.is_some();
    let operation = match kind {
        "create" => AiOperation::Create(parse_create(json_body(body).await?)?),
        "list-owned" => owned_page(parts.uri.query().unwrap_or_default())?,
        "read" => AiOperation::Read(id.expect("route id")),
        "delete" => AiOperation::Delete(id.expect("route id")),
        "append" => {
            let body = json_body(body).await?;
            // 追加用户消息仅允许单一 `content` 字段，长度 1..=65536 字节。
            if body.len() != 1 || !body.contains_key("content") {
                return Err(ApiError::bad_request("消息参数错误"));
            }
            let content = body["content"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 65536)
                .ok_or_else(|| ApiError::bad_request("消息内容错误"))?
                .to_owned();
            AiOperation::Append {
                id: id.expect("route id"),
                content,
            }
        }
        "list" => {
            let (after, before, limit) = page(parts.uri.query().unwrap_or_default())?;
            let id = id.expect("route id");
            // 文档能力请求走 `DocumentHistory` 以支持对含知识文档引用的历史消息做实时复核与还原。
            if let Some(session) = document_session {
                AiOperation::DocumentHistory { id, page: Some((after, before, limit)), session }
            } else {
                AiOperation::List { id, after, before, limit }
            }
        }
        _ => return Err(ApiError::route_not_found()),
    };
    let policy = settings
        .map(|Extension(value)| value)
        .unwrap_or_default()
        .policy();
    let result = state
        .repository
        .ai_conversation(actor, operation, policy)
        .await
        .map_err(|_| ApiError::server_error("服务器内部错误"))?
        .map_err(error)?;
    let response = Json(V2Response::ok(result)).into_response();
    Ok(private_document_response(response, document_requested))
}
/// 创建新的 AI 会话。
pub(crate) async fn create(
    State(state): State<NativeState>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    execute(state, request, settings, "create", None)
        .await
        .into_response()
}
/// 分页列出当前用户拥有的 AI 会话。
pub(crate) async fn list_owned(
    State(state): State<NativeState>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    execute(state, request, settings, "list-owned", None)
        .await
        .into_response()
}
/// 读取单个 AI 会话元信息。
pub(crate) async fn read(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    execute(state, request, settings, "read", Some(id))
        .await
        .into_response()
}
/// 删除指定 AI 会话。
pub(crate) async fn remove(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    execute(state, request, settings, "delete", Some(id))
        .await
        .into_response()
}
/// 向指定会话追加一条用户消息。
pub(crate) async fn append(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    request: Request<Body>,
) -> Response {
    execute(state, request, settings, "append", Some(id))
        .await
        .into_response()
}
/// 分页拉取指定会话的消息历史。
pub(crate) async fn list(
    State(state): State<NativeState>,
    Path(id): Path<String>,
    settings: Option<Extension<ModerationSettings>>,
    OriginalUri(_): OriginalUri,
    request: Request<Body>,
) -> Response {
    execute(state, request, settings, "list", Some(id))
        .await
        .into_response()
}
