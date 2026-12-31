//! What the proxy promises to ordinary clients and to the server behind it.

mod common;

use common::{get, proxy, raw, read_all, status, Upstream, OK};
use serde_json::Value;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

async fn admin_json(addr: SocketAddr, path: &str) -> Value {
    let answer = get(addr, path, "").await;
    serde_json::from_str(answer.split_once("\r\n\r\n").unwrap().1).unwrap()
}

/// Polls the client list until the client has the tier, for at most five seconds.
async fn wait_for_tier(admin: SocketAddr, ip: &str, tier: &str) -> Value {
    let mut last = Value::Null;
    for _ in 0..50 {
        last = admin_json(admin, "/intellishield/status").await;
        let clients = last["clients"].as_array().unwrap();
        if let Some(client) = clients.iter().find(|c| c["ip"] == ip && c["tier"] == tier) {
            return client.clone();
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{ip} never became {tier}: {last}");
}

#[tokio::test]
async fn body_and_answer_pass_through() {
    let upstream = Upstream::start(
        "HTTP/1.1 201 Created\r\ncontent-length: 5\r\nset-cookie: a=1\r\nset-cookie: b=2\r\nkeep-alive: timeout=5\r\n\r\nhello",
    )
    .await;
    let proxy = proxy(upstream.addr, &[]).await;

    let request = b"POST /form?a=1 HTTP/1.1\r\nHost: shop.example\r\nContent-Length: 7\r\nConnection: close\r\n\r\nname=Zo";
    let answer = raw(proxy.ingress, request).await;

    assert_eq!(status(&answer), 201);
    assert!(
        answer.contains("set-cookie: a=1\r\nset-cookie: b=2\r\n"),
        "{answer}"
    );
    assert!(!answer.contains("keep-alive"), "{answer}");
    assert!(answer.ends_with("hello"));
    let seen = upstream.text();
    assert!(
        seen.starts_with("POST /form?a=1 HTTP/1.1\r\n") && seen.ends_with("name=Zo"),
        "{seen}"
    );
}

#[tokio::test]
async fn upstream_learns_the_real_client_and_no_connection_headers() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;

    let headers = "X-Real-IP: 1.2.3.4\r\nForwarded: for=1.2.3.4\r\nConnection: close, X-Secret-Hop\r\nX-Secret-Hop: 1\r\nTE: trailers\r\nX-Kept: yes\r\n";
    get(proxy.ingress, "/", headers).await;

    let seen = upstream.text().to_lowercase();
    assert!(seen.contains("x-forwarded-for: 127.0.0.1\r\n"), "{seen}");
    assert!(seen.contains("x-forwarded-host: localhost\r\n"), "{seen}");
    assert!(seen.contains("x-kept: yes\r\n"), "{seen}");
    for gone in ["1.2.3.4", "x-secret-hop", "te: trailers"] {
        assert!(!seen.contains(gone), "{gone} was passed on: {seen}");
    }
}

#[tokio::test]
async fn dead_upstream_gives_502_and_shows_in_the_health_check() {
    let proxy = proxy("127.0.0.1:1".parse().unwrap(), &[]).await;

    let answer = get(proxy.ingress, "/", "").await;
    assert_eq!(status(&answer), 502);
    assert!(
        !answer.contains("127.0.0.1:1"),
        "the answer names the inner address: {answer}"
    );
    assert_eq!(
        admin_json(proxy.admin, "/intellishield/health").await["upstream"],
        "unhealthy"
    );
}

#[tokio::test]
async fn silent_upstream_gives_504() {
    let silent = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = proxy(silent.local_addr().unwrap(), &["--upstream-timeout-ms=200"]).await;
    assert_eq!(status(&get(proxy.ingress, "/", "").await), 504);
}

#[tokio::test]
async fn password_guessing_is_blocked_and_other_clients_are_not() {
    let upstream = Upstream::start("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n").await;
    let proxy = proxy(upstream.addr, &["--trusted-proxy=127.0.0.1"]).await;
    let guess = b"POST /login HTTP/1.1\r\nHost: a\r\nX-Forwarded-For: 203.0.113.9\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    for _ in 0..12 {
        assert_eq!(status(&raw(proxy.ingress, guess).await), 401);
    }
    let client = wait_for_tier(proxy.admin, "203.0.113.9", "Blocked").await;
    assert_eq!(client["blocked_by"], "failed logins");

    assert_eq!(client["window"]["rule"], "failed logins");
    let answer = raw(proxy.ingress, guess).await;
    assert_eq!(status(&answer), 403);
    assert!(answer.contains("retry-after: "), "{answer}");
    let neighbour = get(proxy.ingress, "/", "X-Forwarded-For: 203.0.113.10\r\n").await;
    assert_eq!(status(&neighbour), 401);
}

#[tokio::test]
async fn broken_upstream_does_not_get_its_visitors_blocked() {
    let upstream = Upstream::start("HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\n\r\n").await;
    let proxy = proxy(upstream.addr, &[]).await;
    let order = b"POST /checkout HTTP/1.1\r\nHost: a\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    for _ in 0..12 {
        raw(proxy.ingress, order).await;
        tokio::time::sleep(Duration::from_millis(fastrand_delay())).await;
    }
    tokio::time::sleep(Duration::from_millis(1200)).await;

    let client = &admin_json(proxy.admin, "/intellishield/status").await["clients"][0];
    assert_eq!(client["window"]["values"]["client_error_ratio"], 0.0);
    assert_ne!(client["window"]["rule"], "failed logins");
}

/// Uneven pauses, so that the fixed timer rule stays quiet.
fn fastrand_delay() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static STEP: AtomicU64 = AtomicU64::new(0);
    [5, 90, 20, 140][STEP.fetch_add(1, Ordering::Relaxed) as usize % 4]
}

#[tokio::test]
async fn refusals_of_the_proxy_do_not_count_as_errors_of_the_client() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--burst=3", "--refill=0.1"]).await;

    let mut refused = 0;
    for _ in 0..20 {
        refused += u32::from(status(&get(proxy.ingress, "/", "").await) == 429);
    }
    assert_eq!(refused, 17);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let client = &admin_json(proxy.admin, "/intellishield/status").await["clients"][0];
    assert_eq!(client["window"]["values"]["client_error_ratio"], 0.0);
}

#[tokio::test]
async fn open_request_is_finished_when_the_proxy_stops() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;
    let ingress = proxy.ingress;

    let mut stream = tokio::net::TcpStream::connect(ingress).await.unwrap();
    use tokio::io::AsyncWriteExt;
    stream
        .write_all(b"POST / HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: 4\r\n\r\nab")
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let stopping = tokio::spawn(proxy.stop());
    tokio::time::sleep(Duration::from_millis(100)).await;
    stream.write_all(b"cd").await.unwrap();

    assert_eq!(status(&common::read_all(&mut stream).await), 200);
    stopping.await.unwrap();
    assert!(tokio::net::TcpStream::connect(ingress).await.is_err());
}

#[tokio::test]
async fn refusal_of_a_request_with_a_body_announces_the_end_of_the_connection() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--burst=1", "--refill=0.1"]).await;

    let post = b"POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 2\r\n\r\nhi";
    let mut stream = TcpStream::connect(proxy.ingress).await.unwrap();
    stream.write_all(post).await.unwrap();
    let mut first = [0; 1024];
    let n = stream.read(&mut first).await.unwrap();
    assert!(!String::from_utf8_lossy(&first[..n]).contains("connection: close"));

    stream.write_all(post).await.unwrap();
    let refused = read_all(&mut stream).await;
    assert_eq!(status(&refused), 429);
    assert!(refused.contains("connection: close\r\n"), "{refused}");
}
