// NekoTribe Rust 后端可执行入口。
// 支持离线配置校验、AI 技能配置维护及已审核帖子修订擦除等 CLI 管理子命令；
// 无子命令时初始化日志、装配 Axum 路由与原生扩展、启动后台巡检任务并运行支持优雅停机的 HTTP 服务。

use nekotribe_backend::{
    app,
    auth::{github_oauth::GithubOAuth, passkey::PasskeyEngine},
    config::env::{AppConfig, BackendMode},
    link_preview::PreviewCache,
    posts::draft_worker,
};
use tracing_subscriber::{
    filter::filter_fn, layer::SubscriberExt, util::SubscriberInitExt, EnvFilter, Layer,
};

/// 进程主入口：优先处理一次性 CLI 管理子命令，否则启动 HTTP/WebSocket 后端服务。
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut args = std::env::args().skip(1);
    let command = args.next();
    // 子命令 1：离线校验原生后端环境变量配置及认证密钥编解码器是否完备有效。
    if command.as_deref() == Some("--check-config") {
        if args.next().is_some() {
            eprintln!("usage: nekotribe-rust --check-config");
            std::process::exit(2);
        }
        let config = AppConfig::native_from_lookup(|key| std::env::var(key).ok())?;
        config
            .native
            .ok_or("missing native configuration")?
            .keys
            .codec()
            .map_err(|_| "invalid authentication configuration")?;
        println!("rust backend configuration valid (offline)");
        return Ok(());
    }
    // 子命令 2：执行 AI 技能配置仓库的运维管理操作。
    if command.as_deref() == Some("skills") {
        let args: Vec<_> = args.collect();
        match nekotribe_backend::ai::skill_config_store::maintain_skills(&args, |key| {
            std::env::var(key).ok()
        }) {
            Ok(result) => println!("{result}"),
            Err(code) => {
                eprintln!("{code}");
                std::process::exit(1);
            }
        }
        return Ok(());
    }
    // 子命令 3：在数据库事务内彻底抹除指定已审核帖子的正文与修订历史记录。
    if command.as_deref() == Some("post-revisions") {
        let action = args.next();
        let id = args.next();
        if action.as_deref() != Some("erase-approved") || id.is_none() || args.next().is_some() {
            return Err("usage: nekotribe-backend post-revisions erase-approved <post-id>".into())
        }
        let config = AppConfig::native_from_lookup(|key| std::env::var(key).ok())?;
        match nekotribe_backend::posts::post_revision_lifecycle::erase_approved(config.oracle, &id.unwrap()).await {
            Ok(true) => println!("approved post body and revision erasure committed"),
            Ok(false) => return Err("post missing".into()),
            Err(_) => return Err("approved post erasure failed".into()),
        }
        return Ok(());
    }
    init_tracing();

    // 加载运行期环境配置，装配主路由以及封禁自动过期后台任务。
    let config = AppConfig::from_env()?;
    let bind_addr = config.server.bind_addr();
    let (router, ban_expiry) = app::routes::prepare_router(config.clone()).await?;
    // 仅在原生模式下按配置条件挂载外链预览缓存、Passkey 引擎和 GitHub OAuth 扩展，缺失配置时静默降级。
    let router = if config.backend_mode == BackendMode::Native {
        let router = match PreviewCache::from_config(&config.redis) {
            Some(cache) => router.layer(axum::Extension(cache)),
            None => router,
        };
        let router = match PasskeyEngine::from_lookup(|key| std::env::var(key).ok()) {
            Some(engine) => router.layer(axum::Extension(engine)),
            None => router,
        };
        match GithubOAuth::from_lookup(|key| std::env::var(key).ok()) {
            Some(engine) => router.layer(axum::Extension(engine)),
            None => router,
        }
    } else {
        router
    };
    let listener = tokio::net::TcpListener::bind(&bind_addr).await?;
    // 启动帖子草稿清理/发布后台工作协程。
    let drafts = draft_worker::start(&config);

    tracing::info!(%bind_addr, "nekotribe rust backend listening");
    // 启用 ConnectInfo<SocketAddr> 以便限流与审计中间件获取客户端来源地址，并在停机信号到达时中止后台巡检任务。
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        app::shutdown::shutdown_signal().await;
        if let Some(sweep) = ban_expiry {
            sweep.abort();
        }
        if let Some(sweep) = drafts {
            sweep.abort();
        }
    })
    .await?;

    Ok(())
}

/// 初始化全局结构化日志订阅器，支持 `RUST_LOG` 覆盖默认级别并屏蔽 `webauthn_rs` 敏感调试事件。
fn init_tracing() {
    let env_filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("nekotribe_backend=info,tower_http=info"));
    tracing_subscriber::registry()
        .with(env_filter)
        // The upstream engine includes raw assertion and challenge state in trace events.
        .with(
            tracing_subscriber::fmt::layer()
                .with_filter(filter_fn(|meta| !meta.target().starts_with("webauthn_rs"))),
        )
        .init();
}
