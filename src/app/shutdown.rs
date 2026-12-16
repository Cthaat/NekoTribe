// 跨平台优雅停机信号监听模块。
// 供 HTTP 服务主入口传入 `with_graceful_shutdown`，在收到交互中断或容器终止信号后触发连接排空与资源释放。

/// 异步等待进程停机信号：同时监听 Ctrl+C（SIGINT）与 Unix 平台的 SIGTERM。
/// 若信号处理器注册失败仅打印告警而不 panic，任一信号触发后即返回并记录停机日志。
pub async fn shutdown_signal() {
    // 监听交互终端 Ctrl+C 中断信号（全平台通用）。
    let ctrl_c = async {
        if let Err(error) = tokio::signal::ctrl_c().await {
            tracing::warn!(%error, "failed to install Ctrl+C handler");
        }
    };

    // Unix / 容器环境下监听 SIGTERM，以便响应 docker stop、systemd 或 Kubernetes 的优雅下线信号。
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(error) => {
                tracing::warn!(%error, "failed to install terminate signal handler");
            }
        }
    };

    // 非 Unix 平台无 SIGTERM 语义，使用永不就绪的 future 占位以保持下方 select! 分支统一。
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }

    tracing::info!("shutdown signal received");
}
