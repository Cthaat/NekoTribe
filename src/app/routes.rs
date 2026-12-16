// HTTP 路由总装与后台守护协程编排模块。
// 按 `BackendMode` 区分原生全功能路由与旧版反向代理兼容路由：
// 生产启动走 `prepare_router` 先完成启动期存储预检再挂载路由与后台巡检任务；`build_router` 提供无后台任务的同步构建入口。

use axum::{
    middleware as axum_middleware,
    response::IntoResponse,
    routing::{any, get},
    Json, Router,
};
use chrono::{SecondsFormat, Utc};
use serde::Serialize;
use std::sync::Arc;

use crate::{
    app::state::AppState,
    auth::{
        session_repository::OracleSessions,
        sessions::{self, SessionRepository, SessionStoreError},
    },
    config::env::{AppConfig, BackendMode},
    db::pool::OraclePool,
    httpx::errors::ApiError,
    middleware::{cache, logging, request_id, security_headers},
    proxy::legacy,
};

/// 兼容模式 `/api/health` 存活检查返回载荷。
#[derive(Debug, Serialize)]
struct HealthResponse {
    status: &'static str,
    service: &'static str,
    timestamp: String,
}

/// 同步构建应用主 `Router`（不执行启动预检且不启动后台守护协程）。
/// 原生模式若初始化失败则降级为统一返回 500 的兜底路由；兼容模式装配旧版代理路径与完整安全/观测中间件栈。
pub fn build_router(config: AppConfig) -> Router {
    if config.backend_mode == BackendMode::Native {
        let pool = OraclePool::new(config.oracle.clone());
        let repository = Arc::new(OracleSessions {
            executor: pool.clone(),
        });
        // 同步入口不启动后台清理与 WebRTC 持久化任务；依赖初始化异常时降级为统一 500 兜底路由。
        return native_router(config, repository, pool, false)
            .map(|(router, _)| router)
            .unwrap_or_else(|_| {
                Router::new().fallback(|| async { ApiError::server_error("服务器内部错误") })
            });
    }
    let state = AppState::new(config.clone());

    // 兼容代理模式：本地直接响应存活/就绪探针，其余业务与媒体流量透传旧版上游，并按从内到外顺序叠加中间件。
    Router::new()
        .route("/api/health", get(health))
        .route("/api/ready", get(super::readiness::compat_unavailable))
        .route("/api/v2/{*path}", any(legacy::proxy_to_legacy))
        .route("/storage/{*path}", get(legacy::proxy_to_legacy))
        .route("/uploads/{*path}", get(legacy::proxy_to_legacy))
        .nest("/api/v2", Router::new().fallback(v2_route_not_found))
        .layer(axum_middleware::from_fn(cache::api_no_store))
        .layer(axum_middleware::from_fn(logging::log_request_response))
        .layer(axum_middleware::from_fn_with_state(
            config.clone(),
            security_headers::security_headers,
        ))
        .layer(axum_middleware::from_fn(request_id::request_id))
        .with_state(state)
}

// Startup preflight precedes binding a listening socket. Unit/HTTP tests can
// inject a SessionRepository without touching Oracle or a legacy upstream.
/// 生产启动专用的异步路由装配器：在绑定端口前完成数据库与持久化表预检，并按需派生后台清理与实时事件任务。
/// 返回装配好的 `Router` 以及可选的后台汇总任务句柄（兼容模式下为 `None`）。
pub async fn prepare_router(
    config: AppConfig,
) -> Result<(Router, Option<tokio::task::JoinHandle<()>>), SessionStoreError> {
    if config.backend_mode == BackendMode::Compat {
        return Ok((build_router(config), None));
    }
    let pool = OraclePool::new(config.oracle.clone());
    let repository = Arc::new(OracleSessions {
        executor: pool.clone(),
    });
    // 监听端口前先执行 15 秒限时 Oracle 会话存储预检及 WebRTC 持久化预检，防止带病启动接受流量。
    tokio::time::timeout(std::time::Duration::from_secs(15), repository.preflight())
        .await
        .map_err(|_| SessionStoreError)??;
    crate::webrtc::durable::preflight(&pool).await?;
    // 按功能开关采集后台巡检任务所需的存储与特性配置。
    let cleanup = config.native.as_ref()
        .filter(|_| crate::media::preview::enabled())
        .map(|n| (n.local_storage.clone(), n.storage_urls.clone()));
    let hints_enabled = crate::unread_summary::enabled();
    let revisions_enabled = crate::posts::post_revisions::enabled();
    let (router, realtime) = native_router(config, repository.clone(), pool.clone(), true)?;
    // 派生统一后台守护任务，并发运行封禁到期清理、媒体异步删除外发箱/S3 对账与帖子版本生命周期清理。
    let sweep = tokio::spawn(async move {
        let work = async move {
            tokio::join!(
                crate::moderation::ban_expiry::run_sweep(pool.clone()),
                async {
                    if let Some((storage, policy)) = cleanup {
                        let s3 = storage.s3.clone();
                        tokio::join!(
                            crate::media::delete_outbox::sweep(pool.clone(), storage, policy),
                            async {
                                if let Some(s3) = s3 {
                                    crate::media::reconcile::sweep(pool.clone(), s3).await;
                                }
                            }
                        );
                    }
                },
                async {
                    if revisions_enabled {
                        crate::posts::post_revision_lifecycle::sweep(pool.clone()).await;
                    }
                }
            );
        };
        // 若启用未读摘要提示，则将上述清理循环托管在未读事件后台桥接上下文中并行驱动。
        if hints_enabled {
            crate::unread_events::background(realtime, repository, work).await;
        } else {
            work.await;
        }
    });
    Ok((router, Some(sweep)))
}
/// 原生模式核心依赖初始化与路由聚合函数。
/// 依次构建令牌编解码器、Redis 通知/限流/AI 运行时、全局搜索、本地与 S3 存储及实时在线总线，
/// 合并各业务子路由后注入共享 `Extension` 并包裹最外层安全头、观测日志与请求 ID 中间件。
fn native_router(
    config: AppConfig,
    repository: Arc<dyn SessionRepository>,
    pool: OraclePool,
    start_background: bool,
) -> Result<(Router, Arc<crate::local_presence::LocalPresenceEvents>), SessionStoreError> {
    let options = config.native.as_ref().ok_or(SessionStoreError)?;
    let codec = options.keys.codec().map_err(|_| SessionStoreError)?;
    // 初始化基于 Redis 的通知订阅源、事件发布器、OTP 频率限制器与 AI 模型配额控制。
    let source = Arc::new(
        crate::notification_source::RedisNotificationSource::new(&config.redis)
            .map_err(|_| SessionStoreError)?,
    );
    let publisher = Arc::new(
        crate::notification_events::RedisNotificationPublisher::new(&config.redis)
            .map_err(|_| SessionStoreError)?,
    );
    let otp_limiter = Arc::new(
        crate::auth::otp_send_limit::RedisOtpSendLimiter::new(&config.redis)
            .map_err(|_| SessionStoreError)?,
    );
    let ai_quota = crate::ai::model_quota::AiModelQuota::from_redis(&config.redis, &|key| {
        std::env::var(key).ok()
    })
    .map_err(|_| SessionStoreError)?;
    // 构造共享 Redis 客户端及全局限流准入控制、AI 翻译/摘要/频道日报与搜索子路由。
    let redis =
        redis::Client::open(config.redis.connection_url()).map_err(|_| SessionStoreError)?;
    let admission = crate::middleware::rate_limit::Admission::new(redis.clone())?;
    let translation = crate::ai::translation::Runtime::from_env(pool.clone(), redis.clone());
    let summary = crate::ai::post_summary::Runtime::from_env(pool.clone());
    let digest = crate::ai::channel_digest::Runtime::from_env(pool.clone());
    let search = crate::search::http::router(
        options.search_cursor.clone(),
        pool.clone(),
        redis.clone(),
        &options.keys,
        repository.clone(),
        options.cors.clone(),
    )?;
    let readiness = super::readiness::native_route(pool.clone(), redis.clone());
    // 若启用了 S3 媒体存储，将其与 Oracle 连接池绑定以支持对象元数据/外发箱联动。
    let mut storage=options.local_storage.clone();
    if let Some(s3)=&mut storage.s3 {s3.bind(pool.clone());}
    // 组装本地在线状态与实时事件中心，并在生产启动模式下启动 WebRTC 持久化后台协程。
    let realtime = Arc::new(
        crate::local_presence::LocalPresenceEvents::new(Some(source), Some(publisher))
            .map_err(|_| SessionStoreError)?,
    );
    if start_background {
        crate::webrtc::durable::start(redis, pool.clone(), realtime.clone());
    }
    // 合并认证会话主路由与各独立子模块路由（就绪探针与静态媒体路由显式附带 CORS 策略），
    // 再注入共享运行时 Extension 并在最外层包裹安全响应头、请求观测与请求 ID 中间件。
    let router = sessions::build_native_router_with_realtime_and_publisher(
        codec,
        repository,
        options.cors.clone(),
        Arc::new(|| Utc::now().timestamp().max(0) as u64),
        options.refresh_policy,
        options.storage_urls.clone(),
        Arc::new(options.smtp.clone()),
        Some(realtime.clone()),
        Some(realtime.clone()),
    )
    .merge(search)
    .merge(crate::b32::router(options.cors.clone()))
    .merge(crate::observability::router(options.metrics_access.clone()))
    .merge(readiness.layer(axum_middleware::from_fn_with_state(
        options.cors.clone(),
        sessions::cors_middleware,
    )))
    .merge(
        crate::storage::local_http::router(storage.clone()).layer(
            axum_middleware::from_fn_with_state(options.cors.clone(), sessions::cors_middleware),
        ),
    )
    .layer(axum::Extension(pool.clone()))
    .layer(axum::Extension(storage))
    .layer(axum::Extension(crate::auth::otp_send_limit::OtpSendLimit(
        otp_limiter.clone(),
    )))
    .layer(axum::Extension(
        crate::auth::otp_attempt_limit::OtpAttemptLimit(otp_limiter),
    ))
    .layer(axum::Extension(admission))
    .layer(axum::Extension(ai_quota))
    .layer(axum::Extension(translation))
    .layer(axum::Extension(summary))
    .layer(axum::Extension(digest))
    .layer(axum::Extension(options.ai_moderation.clone()))
    .layer(axum::Extension(options.ai_writing.clone()))
    .layer(axum::Extension(
        crate::ai::conversation_http::KnowledgeRuntime(Arc::new(
            crate::ai::knowledge_service::OracleKnowledgeStore(pool),
        )),
    ))
    .layer(axum_middleware::from_fn_with_state(
        config,
        security_headers::security_headers,
    ))
    .layer(axum_middleware::from_fn(logging::observe_request))
    .layer(axum_middleware::from_fn(request_id::request_id));
    Ok((router, realtime))
}

/// 兼容模式 `/api/health` 存活探针处理器，返回固定服务标识与毫秒级 UTC RFC3339 时间戳。
async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        service: "nekotribe",
        timestamp: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    })
}

/// 兼容模式 `/api/v2` 前缀下未匹配任何子路径时的兜底处理器，返回标准 JSON 路由未找到错误。
async fn v2_route_not_found() -> impl IntoResponse {
    ApiError::route_not_found()
}
