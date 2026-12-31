use crate::gateway::Gateway;
use crate::mitigation::ClientView;
use crate::scorer::post_json;
use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use http_body_util::Full;
use hyper::http::uri::Authority;
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::TokioExecutor;
use serde_json::{json, Value};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Instant;
use tower_http::services::ServeDir;

/// A web page of someone else cannot send this header without a CORS permission, which it never gets.
const ADMIN_HEADER: &str = "x-intellishield-admin";

/// Blocked ones first, then those with the highest scores. A flood can come from 100,000 addresses.
const CLIENTS_SHOWN: usize = 200;

pub struct Admin {
    pub gateway: Arc<Gateway>,
    pub simulator: Option<Authority>,
    pub host: Option<String>,
    pub started: Instant,
    pub client: Client<HttpConnector, Full<hyper::body::Bytes>>,
}

impl Admin {
    pub fn new(gateway: Arc<Gateway>, simulator: Option<Authority>, host: Option<String>) -> Self {
        Self {
            gateway,
            simulator,
            host,
            started: Instant::now(),
            client: Client::builder(TokioExecutor::new()).build_http(),
        }
    }
}

pub fn router(admin: Arc<Admin>, dashboard: PathBuf) -> Router {
    Router::new()
        .route("/", get(|| async { Redirect::to("/dashboard/") }))
        .route("/intellishield/health", get(health))
        .route("/intellishield/status", get(status))
        .route("/intellishield/events", get(events))
        .route("/intellishield/reset", post(reset))
        .route("/intellishield/simulate", post(simulate))
        .nest_service("/dashboard", ServeDir::new(dashboard))
        .layer(middleware::from_fn_with_state(admin.clone(), guard))
        .with_state(admin)
}

/// Stops other web pages in the operator's browser from reading or changing anything here.
async fn guard(State(admin): State<Arc<Admin>>, request: Request, next: Next) -> Response {
    if !host_allowed(request.headers(), admin.host.as_deref()) {
        return (
            StatusCode::FORBIDDEN,
            "Open the dashboard under localhost or its IP address.",
        )
            .into_response();
    }
    if !request.method().is_safe() && !request.headers().contains_key(ADMIN_HEADER) {
        return (
            StatusCode::FORBIDDEN,
            "The header x-intellishield-admin is missing.",
        )
            .into_response();
    }
    let mut response = next.run(request).await;
    // The buttons of the dashboard must not be clickable through the frame of another page.
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

/// A foreign domain that points at 127.0.0.1 (DNS rebinding) shows up with its own name here.
fn host_allowed(headers: &HeaderMap, extra: Option<&str>) -> bool {
    let Some(authority) = headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.parse::<Authority>().ok())
    else {
        return false;
    };
    let host = authority.host().trim_matches(['[', ']']);
    host == "localhost" || host.parse::<IpAddr>().is_ok() || Some(host) == extra
}

fn state_name(ok: Option<bool>) -> &'static str {
    match ok {
        Some(true) => "healthy",
        Some(false) => "unhealthy",
        None => "unknown",
    }
}

async fn health(State(admin): State<Arc<Admin>>) -> Json<Value> {
    Json(json!({
        "status": "healthy",
        "service": "intellishield-proxy",
        "version": env!("CARGO_PKG_VERSION"),
        "ml_worker": state_name(admin.gateway.telemetry.live.read().unwrap().worker_ok),
        "upstream": state_name(admin.gateway.upstream_ok()),
    }))
}

async fn status(State(admin): State<Arc<Admin>>) -> Json<Value> {
    let mitigation = &admin.gateway.mitigation;
    let totals = json!({
        "forwarded": mitigation.totals.forwarded.load(Ordering::Relaxed),
        "throttled": mitigation.totals.throttled.load(Ordering::Relaxed),
        "blocked": mitigation.totals.blocked.load(Ordering::Relaxed),
    });
    let mut clients = mitigation.snapshot(Instant::now());
    clients.sort_unstable_by(|a, b| {
        let blocked = |client: &ClientView| client.blocked_for > 0;
        let by_score = b.score.total_cmp(&a.score).then(a.ip.cmp(&b.ip));
        blocked(b).cmp(&blocked(a)).then(by_score)
    });
    let live = admin.gateway.telemetry.live.read().unwrap();
    let views: Vec<Value> = clients
        .iter()
        .take(CLIENTS_SHOWN)
        .map(|client| {
            let mut view = json!(client);
            view["window"] = json!(live.features.get(&client.ip));
            view
        })
        .collect();
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "uptime_seconds": admin.started.elapsed().as_secs(),
        "requests_per_second": live.requests_per_second,
        "latency": live.latency,
        "scoring_ms": live.scoring_ms,
        "events_dropped": admin.gateway.telemetry.dropped.load(Ordering::Relaxed),
        "totals": totals,
        "clients_total": clients.len(),
        "clients": views,
    }))
}

async fn events(State(admin): State<Arc<Admin>>) -> Json<Value> {
    Json(json!(admin.gateway.telemetry.live.read().unwrap().events))
}

async fn reset(State(admin): State<Arc<Admin>>) -> Json<Value> {
    admin.gateway.mitigation.reset();
    Json(json!({ "status": "reset" }))
}

async fn simulate(State(admin): State<Arc<Admin>>, body: Bytes) -> Response {
    let Some(simulator) = &admin.simulator else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "The proxy was started without a simulator." })),
        )
            .into_response();
    };
    match post_json(&admin.client, simulator, "/simulate", body.to_vec()).await {
        Ok((status, body)) => (status, [(header::CONTENT_TYPE, "application/json")], body).into_response(),
        Err(error) => {
            tracing::warn!(%error, "the simulator did not answer");
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "The simulator did not answer." })),
            )
                .into_response()
        }
    }
}
