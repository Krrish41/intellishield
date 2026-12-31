use crate::client_ip;
use crate::config::Config;
use crate::features::{Outcome, Sample};
use crate::mitigation::{Decision, Mitigation};
use crate::telemetry::{verb, Action, Event, Telemetry};
use crate::BoxError;
use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full, LengthLimitError, Limited};
use hyper::body::{Body, Incoming};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Request, Response, StatusCode, Uri, Version};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::{TokioExecutor, TokioTimer};
use std::error::Error;
use std::hash::{BuildHasher, RandomState};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tower_http::timeout::TimeoutBody;

pub type ProxyBody = BoxBody<Bytes, BoxError>;

const LOGGED_PATH: usize = 120;
/// Marks answers that came from the upstream
const PROTECTED: HeaderName = HeaderName::from_static("x-intellishield-protected");

pub struct Gateway {
    config: Config,
    client: Client<HttpConnector, ProxyBody>,
    pub mitigation: Arc<Mitigation>,
    pub telemetry: Telemetry,
    /// 0 = nothing forwarded so far, 1 = last request was answered, 2 = it was not
    upstream_state: AtomicU8,
    hasher: RandomState,
}

impl Gateway {
    pub fn new(config: Config, mitigation: Arc<Mitigation>, telemetry: Telemetry) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_nodelay(true);
        connector.set_connect_timeout(Some(Duration::from_secs(2)));
        let client = Client::builder(TokioExecutor::new())
            .pool_timer(TokioTimer::new())
            .pool_idle_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(1024)
            .build(connector);
        Self {
            config,
            client,
            mitigation,
            telemetry,
            upstream_state: AtomicU8::new(0),
            hasher: RandomState::new(),
        }
    }

    pub fn upstream_ok(&self) -> Option<bool> {
        match self.upstream_state.load(Ordering::Relaxed) {
            0 => None,
            state => Some(state == 1),
        }
    }

    pub async fn handle(&self, peer: IpAddr, request: Request<Incoming>) -> Response<ProxyBody> {
        let start = Instant::now();
        let client = client_ip::resolve(peer, request.headers(), &self.config.trusted_proxies);
        let method = request.method().clone();
        let path: String = request.uri().path().chars().take(LOGGED_PATH).collect();
        let mut sample = Sample {
            at: start,
            verb: verb(&method),
            path: self.hasher.hash_one(request.uri().path()),
            user_agent: self.hasher.hash_one(
                request
                    .headers()
                    .get(header::USER_AGENT)
                    .map(HeaderValue::as_bytes),
            ),
            body_bytes: 0,
            outcome: Outcome::Refused,
        };

        let has_body = !request.body().is_end_stream();
        let mut upstream = Duration::ZERO;
        let (action, mut response) = match self.mitigation.check(client, start) {
            Decision::Block { retry_after } => {
                let text = "This address sends requests that look like an attack and is blocked for now.";
                (
                    Action::Block,
                    refuse(StatusCode::FORBIDDEN, text, Some(retry_after)),
                )
            }
            Decision::Throttle { retry_after } => {
                let text = "Too many requests. Please wait before you try again.";
                (
                    Action::Throttle,
                    refuse(StatusCode::TOO_MANY_REQUESTS, text, Some(retry_after)),
                )
            }
            Decision::Forward => {
                let received = Arc::new(AtomicU64::new(0));
                let response = match check_request(&request) {
                    Err((status, text)) => {
                        sample.outcome = Outcome::ClientError;
                        refuse(status, text, None)
                    }
                    Ok(()) => {
                        let sent = Instant::now();
                        let response = self.forward(peer, request, received.clone()).await;
                        upstream = sent.elapsed();
                        sample.outcome = if response.status().is_client_error() {
                            Outcome::ClientError
                        } else {
                            Outcome::Answered
                        };
                        response
                    }
                };
                sample.body_bytes = received.load(Ordering::Relaxed);
                (Action::Forward, response)
            }
        };

        // After a refusal nobody reads the rest of the body, so the connection cannot be used again.
        // Without the header the next request of an honest client would run into a closed socket.
        if has_body && !response.headers().contains_key(PROTECTED) {
            let close = HeaderValue::from_static("close");
            response.headers_mut().insert(header::CONNECTION, close);
        }

        self.telemetry.record(Event {
            client,
            method: method.as_str().chars().take(16).collect(),
            path,
            status: response.status().as_u16(),
            action,
            total: start.elapsed(),
            upstream,
            sample,
        });
        response
    }

    async fn forward(
        &self,
        peer: IpAddr,
        request: Request<Incoming>,
        received: Arc<AtomicU64>,
    ) -> Response<ProxyBody> {
        let (parts, body) = request.into_parts();
        if body.size_hint().lower() > self.config.max_body as u64 {
            return refuse(
                StatusCode::PAYLOAD_TOO_LARGE,
                "The request body is too large.",
                None,
            );
        }
        let target = parts.uri.path_and_query().map_or("/", |pq| pq.as_str());
        let Ok(uri) = Uri::builder()
            .scheme("http")
            .authority(self.config.upstream.clone())
            .path_and_query(target)
            .build()
        else {
            return refuse(StatusCode::BAD_REQUEST, "The request target is not a path.", None);
        };

        let mut outgoing = Request::new(self.request_body(body, received));
        *outgoing.method_mut() = parts.method;
        *outgoing.uri_mut() = uri;
        *outgoing.headers_mut() = self.request_headers(peer, parts.headers);

        match tokio::time::timeout(self.config.upstream_timeout(), self.client.request(outgoing)).await {
            Ok(Ok(response)) => {
                self.upstream_state.store(1, Ordering::Relaxed);
                self.answer(response)
            }
            Ok(Err(error)) if caused_by::<LengthLimitError>(&error) => refuse(
                StatusCode::PAYLOAD_TOO_LARGE,
                "The request body is too large.",
                None,
            ),
            Ok(Err(error)) if caused_by::<tower_http::timeout::TimeoutError>(&error) => refuse(
                StatusCode::REQUEST_TIMEOUT,
                "The request body did not arrive in time.",
                None,
            ),
            Ok(Err(error)) if caused_by::<ClientGone>(&error) => {
                refuse(StatusCode::BAD_REQUEST, "The request body is incomplete.", None)
            }
            Ok(Err(error)) => {
                self.upstream_state.store(2, Ordering::Relaxed);
                tracing::warn!(%error, source = error.source(), "the upstream did not answer");
                refuse(
                    StatusCode::BAD_GATEWAY,
                    "The server behind the proxy cannot be reached.",
                    None,
                )
            }
            Err(_) => {
                self.upstream_state.store(2, Ordering::Relaxed);
                refuse(
                    StatusCode::GATEWAY_TIMEOUT,
                    "The server behind the proxy took too long.",
                    None,
                )
            }
        }
    }

    fn request_body(&self, body: Incoming, received: Arc<AtomicU64>) -> ProxyBody {
        if body.is_end_stream() {
            return Full::default().map_err(|never| match never {}).boxed();
        }
        let counted = body
            .map_frame(move |frame| {
                if let Some(data) = frame.data_ref() {
                    received.fetch_add(data.len() as u64, Ordering::Relaxed);
                }
                frame
            })
            .map_err(ClientGone);
        // Limited holds no pinned state of its own, so it goes outside the timeout.
        let timed = TimeoutBody::new(self.config.body_idle_timeout(), counted);
        BodyExt::boxed(SyncBody::new(Limited::new(timed, self.config.max_body)))
    }

    fn request_headers(&self, peer: IpAddr, mut headers: HeaderMap) -> HeaderMap {
        remove_hop_by_hop(&mut headers);
        headers.remove(header::EXPECT);
        let host = headers.remove(header::HOST);
        let peer = peer.to_canonical();
        let mut chain = peer.to_string();
        if client_ip::is_trusted(peer, &self.config.trusted_proxies) {
            let before: Vec<&str> = headers
                .get_all("x-forwarded-for")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .collect();
            if !before.is_empty() {
                chain = format!("{}, {peer}", before.join(", "));
            }
        } else {
            for name in ["forwarded", "x-real-ip", "x-forwarded-host", "x-forwarded-proto"] {
                headers.remove(name);
            }
        }
        if let Ok(value) = HeaderValue::from_str(&chain) {
            headers.insert("x-forwarded-for", value);
        }
        if let Some(host) = host {
            headers.entry("x-forwarded-host").or_insert(host);
        }
        headers
            .entry("x-forwarded-proto")
            .or_insert(HeaderValue::from_static("http"));
        headers
    }

    fn answer(&self, response: Response<Incoming>) -> Response<ProxyBody> {
        let (mut parts, body) = response.into_parts();
        parts.version = Version::HTTP_11;
        remove_hop_by_hop(&mut parts.headers);
        parts.headers.insert(PROTECTED, HeaderValue::from_static("true"));
        let body = TimeoutBody::new(self.config.body_idle_timeout(), body);
        Response::from_parts(parts, BodyExt::boxed(SyncBody::new(body)))
    }
}

/// What hyper lets through but no upstream should see.
fn check_request(request: &Request<Incoming>) -> Result<(), (StatusCode, &'static str)> {
    if matches!(*request.method(), Method::CONNECT | Method::TRACE) {
        return Err((StatusCode::METHOD_NOT_ALLOWED, "This method is not allowed."));
    }
    if request.headers().contains_key(header::UPGRADE) {
        return Err((
            StatusCode::NOT_IMPLEMENTED,
            "Upgrades such as WebSocket are not supported.",
        ));
    }
    let hosts = request.headers().get_all(header::HOST).iter().count();
    if hosts > 1 || (hosts == 0 && request.version() == Version::HTTP_11) {
        return Err((
            StatusCode::BAD_REQUEST,
            "The request needs exactly one Host header.",
        ));
    }
    Ok(())
}

/// RFC 9110, section 7.6.1: these belong to one connection and are not passed on.
fn remove_hop_by_hop(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|name| name.trim().parse().ok())
        .collect();
    for name in named {
        // Naming these in Connection would let a client delete what the upstream relies on.
        if name != header::HOST && !name.as_str().starts_with("x-forwarded-") {
            headers.remove(name);
        }
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(name);
    }
}

fn refuse(status: StatusCode, message: &str, retry_after: Option<u64>) -> Response<ProxyBody> {
    let body = serde_json::json!({ "status": status.as_u16(), "error": message }).to_string();
    let mut response = Response::new(Full::from(body).map_err(|never| match never {}).boxed());
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Some(seconds) = retry_after {
        headers.insert(header::RETRY_AFTER, HeaderValue::from(seconds));
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

#[derive(Debug)]
struct ClientGone(hyper::Error);

impl std::fmt::Display for ClientGone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the client stopped sending: {}", self.0)
    }
}

impl Error for ClientGone {}

fn caused_by<E: Error + 'static>(error: &(dyn Error + 'static)) -> bool {
    let mut next = Some(error);
    while let Some(error) = next {
        if error.is::<E>() {
            return true;
        }
        next = error.source();
    }
    false
}

pin_project_lite::pin_project! {
    /// Makes a body shareable between threads, which TimeoutBody is not.
    struct SyncBody<B> {
        #[pin]
        inner: sync_wrapper::SyncWrapper<B>,
    }
}

impl<B> SyncBody<B> {
    fn new(inner: B) -> Self {
        Self {
            inner: sync_wrapper::SyncWrapper::new(inner),
        }
    }
}

impl<B> Body for SyncBody<B>
where
    B: Body<Data = Bytes>,
    B::Error: Into<BoxError>,
{
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<hyper::body::Frame<Bytes>, BoxError>>> {
        let inner = self.project().inner.get_pin_mut();
        inner.poll_frame(cx).map_err(Into::into)
    }
}
