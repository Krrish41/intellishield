use clap::Parser;
use intellishield_proxy::config::Config;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> std::io::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .init();

    let config = Config::parse();
    let (upstream, worker) = (config.upstream.clone(), config.ml_worker.clone());
    let running = intellishield_proxy::start(config).await?;
    tracing::info!(ingress = %running.ingress, admin = %running.admin, %upstream, %worker, "ready");

    shutdown_signal().await;
    tracing::info!("stopping, open requests may finish");
    running.stop().await;
    Ok(())
}

#[cfg(unix)]
async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut terminate = signal(SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = terminate.recv() => {}
    }
}

#[cfg(not(unix))]
async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
