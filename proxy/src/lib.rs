pub mod admin;
pub mod client_ip;
pub mod config;
pub mod features;
pub mod gateway;
pub mod listener;
pub mod mitigation;
pub mod scorer;
pub mod telemetry;

use admin::Admin;
use config::Config;
use gateway::Gateway;
use mitigation::Mitigation;
use scorer::Scorer;
use std::net::SocketAddr;
use std::sync::Arc;
use telemetry::Telemetry;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinHandle;

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

pub struct Running {
    pub ingress: SocketAddr,
    pub admin: SocketAddr,
    stop: watch::Sender<bool>,
    tasks: [JoinHandle<()>; 2],
}

impl Running {
    pub async fn stop(self) {
        let _ = self.stop.send(true);
        for task in self.tasks {
            let _ = task.await;
        }
    }
}

/// Opens both ports and starts serving in the background.
pub async fn start(config: Config) -> std::io::Result<Running> {
    let ingress = TcpListener::bind(config.bind).await?;
    let admin = TcpListener::bind(config.admin_bind).await?;
    let (ingress_addr, admin_addr) = (ingress.local_addr()?, admin.local_addr()?);
    let (stop, stopped) = watch::channel(false);

    let mitigation = Arc::new(Mitigation::new(
        config.burst,
        config.refill,
        config.block_time(),
        config.max_clients,
    ));
    let telemetry = Telemetry::start(mitigation.clone(), Scorer::new(config.ml_worker.clone()));
    let gateway = Arc::new(Gateway::new(config.clone(), mitigation, telemetry));
    let api = Arc::new(Admin::new(
        gateway.clone(),
        config.simulator.clone(),
        config.admin_host.clone(),
    ));
    let router = admin::router(api, config.dashboard_dir.clone());

    let mut admin_stopped = stopped.clone();
    let serve_admin = axum::serve(admin, router).with_graceful_shutdown(async move {
        let _ = admin_stopped.changed().await;
    });
    let tasks = [
        tokio::spawn(listener::run(ingress, gateway, config, stopped)),
        tokio::spawn(async move {
            if let Err(error) = serve_admin.await {
                tracing::error!(%error, "the dashboard server stopped");
            }
        }),
    ];
    Ok(Running {
        ingress: ingress_addr,
        admin: admin_addr,
        stop,
        tasks,
    })
}
