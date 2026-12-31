use crate::client_ip;
use crate::config::Config;
use crate::gateway::Gateway;
use dashmap::DashMap;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use hyper_util::server::graceful::GracefulShutdown;
use std::convert::Infallible;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

const MAX_HEADERS: usize = 100;

/// Accepts connections until `stop` changes, then lets open requests finish for up to ten seconds.
pub async fn run(
    listener: TcpListener,
    gateway: Arc<Gateway>,
    config: Config,
    mut stop: watch::Receiver<bool>,
) {
    let slots = Arc::new(Semaphore::new(config.max_connections));
    let per_ip: Arc<DashMap<IpAddr, usize>> = Arc::default();
    let graceful = GracefulShutdown::new();

    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            _ = stop.changed() => break,
        };
        let (stream, peer) = match accepted {
            Ok(connection) => connection,
            Err(error) => {
                // Usually out of file handles. Without the pause this loop would spin.
                tracing::warn!(%error, "cannot accept a connection");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let ip = peer.ip().to_canonical();
        let Some(place) = Place::take(&slots, &per_ip, ip, &config) else {
            continue;
        };
        let _ = stream.set_nodelay(true);

        let gateway = gateway.clone();
        let service = service_fn(move |request| {
            let gateway = gateway.clone();
            async move { Ok::<_, Infallible>(gateway.handle(ip, request).await) }
        });
        let connection = http1::Builder::new()
            .timer(TokioTimer::new())
            .header_read_timeout(config.head_timeout())
            .max_buf_size(config.max_head)
            .max_headers(MAX_HEADERS)
            .serve_connection(TokioIo::new(stream), service);
        let connection = graceful.watch(connection);
        tokio::spawn(async move {
            let _place = place;
            if let Err(error) = connection.await {
                tracing::debug!(%error, %ip, "connection ended");
            }
        });
    }

    let _ = tokio::time::timeout(Duration::from_secs(10), graceful.shutdown()).await;
}

/// One open connection, counted until it is dropped.
struct Place {
    per_ip: Arc<DashMap<IpAddr, usize>>,
    ip: IpAddr,
    _slot: OwnedSemaphorePermit,
}

impl Place {
    fn take(
        slots: &Arc<Semaphore>,
        per_ip: &Arc<DashMap<IpAddr, usize>>,
        ip: IpAddr,
        config: &Config,
    ) -> Option<Self> {
        let slot = slots.clone().try_acquire_owned().ok()?;
        let mut open = per_ip.entry(ip).or_insert(0);
        if *open >= config.max_connections_per_ip && !client_ip::is_trusted(ip, &config.trusted_proxies) {
            return None;
        }
        *open += 1;
        Some(Self {
            per_ip: per_ip.clone(),
            ip,
            _slot: slot,
        })
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        if let Some(mut open) = self.per_ip.get_mut(&self.ip) {
            *open -= 1;
        }
        self.per_ip.remove_if(&self.ip, |_, open| *open == 0);
    }
}
