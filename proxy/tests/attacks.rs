//! What an attacker can send over the wire. Every test talks to a real proxy through a socket.

mod common;

use common::{get, proxy, raw, read_all, status, Upstream, OK};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[tokio::test]
async fn dashboard_never_serves_files_outside_its_folder() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;

    assert_eq!(status(&get(proxy.admin, "/dashboard/", "").await), 200);
    for path in [
        "/dashboard/../README.md",
        "/dashboard/../../../../../../../../etc/passwd",
        "/dashboard/%2e%2e/README.md",
        "/dashboard/..%2fREADME.md",
        "/dashboard/..%5cREADME.md",
        "/dashboard/%252e%252e/README.md",
        "/dashboard//etc/passwd",
        "/dashboard/js/../../README.md",
    ] {
        let answer = get(proxy.admin, path, "").await;
        assert_eq!(status(&answer), 404, "{path}: {answer}");
    }
}

#[tokio::test]
async fn public_port_serves_neither_dashboard_nor_client_list() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;

    for path in ["/dashboard/", "/intellishield/status", "/js/app.js"] {
        let answer = get(proxy.ingress, path, "").await;
        assert!(
            answer.ends_with("\r\n\r\nok"),
            "{path} did not reach the upstream: {answer}"
        );
    }
}

#[tokio::test]
async fn other_websites_cannot_use_the_admin_api() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;

    let rebound = b"GET /intellishield/status HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n";
    assert_eq!(status(&raw(proxy.admin, rebound).await), 403);
    let forged = b"POST /intellishield/reset HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    assert_eq!(status(&raw(proxy.admin, forged).await), 403);
}

#[tokio::test]
async fn length_and_chunked_together_reach_the_upstream_as_one_request() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;

    // CL.TE: a server that believes Content-Length would see GET /admin as a second request.
    let smuggled = b"POST /form HTTP/1.1\r\nHost: a\r\nContent-Length: 47\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /admin HTTP/1.1\r\nHost: a\r\n\r\n";
    raw(proxy.ingress, smuggled).await;

    let seen = upstream.text().to_lowercase();
    let first = seen.split("get /admin").next().unwrap();
    assert!(
        !(first.contains("content-length: 47") && first.contains("transfer-encoding")),
        "both lengths were passed on: {seen}"
    );
    // The rest is a second request of the same client. It has to go through the proxy as such,
    // with the address the proxy wrote.
    if seen.contains("get /admin") {
        let second = &seen[seen.find("get /admin").unwrap()..];
        assert!(second.contains("x-forwarded-for: 127.0.0.1"), "{seen}");
    }
}

#[tokio::test]
async fn ambiguous_message_lengths_are_refused() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;

    for (name, headers) in [
        (
            "two different lengths",
            "Content-Length: 5\r\nContent-Length: 6\r\n",
        ),
        ("signed length", "Content-Length: +5\r\n"),
        ("negative length", "Content-Length: -1\r\n"),
        ("unknown encoding", "Transfer-Encoding: xchunked\r\n"),
        ("chunked is not last", "Transfer-Encoding: chunked, identity\r\n"),
        ("space before the colon", "Transfer-Encoding : chunked\r\n"),
        ("folded header", "X-A: b\r\n Transfer-Encoding: chunked\r\n"),
    ] {
        let request = format!("POST / HTTP/1.1\r\nHost: a\r\n{headers}Connection: close\r\n\r\nhello");
        let answer = raw(proxy.ingress, request.as_bytes()).await;
        assert_eq!(status(&answer), 400, "{name}: {answer}");
    }
    assert_eq!(upstream.requests(), 0, "{}", upstream.text());
}

#[tokio::test]
async fn broken_requests_are_refused() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;

    for (name, request, expected) in [
        (
            "no host",
            &b"GET / HTTP/1.1\r\nConnection: close\r\n\r\n"[..],
            400,
        ),
        (
            "two hosts",
            b"GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\nConnection: close\r\n\r\n",
            400,
        ),
        (
            "zero byte in the path",
            b"GET /\0 HTTP/1.1\r\nHost: a\r\n\r\n",
            400,
        ),
        (
            "zero byte in a header",
            b"GET / HTTP/1.1\r\nHost: a\r\nX: a\0b\r\n\r\n",
            400,
        ),
        (
            "not HTTP",
            b"\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03\r\n\r\n",
            400,
        ),
        (
            "TRACE",
            b"TRACE / HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n",
            405,
        ),
        (
            "CONNECT",
            b"CONNECT a:22 HTTP/1.1\r\nHost: a:22\r\nConnection: close\r\n\r\n",
            405,
        ),
        (
            "WebSocket",
            b"GET / HTTP/1.1\r\nHost: a\r\nConnection: upgrade, close\r\nUpgrade: websocket\r\n\r\n",
            501,
        ),
    ] {
        let answer = raw(proxy.ingress, request).await;
        assert_eq!(status(&answer), expected, "{name}: {answer}");
    }
    assert_eq!(upstream.requests(), 0, "{}", upstream.text());
}

#[tokio::test]
async fn encoded_paths_arrive_unchanged() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &[]).await;

    get(proxy.ingress, "/a%2Fb/%C3%A9%00/..%2f?q=%zz&x=1", "").await;
    assert!(upstream
        .text()
        .starts_with("GET /a%2Fb/%C3%A9%00/..%2f?q=%zz&x=1 HTTP/1.1\r\n"));
}

#[tokio::test]
async fn huge_heads_are_refused() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--max-head=16384"]).await;

    let one_big = format!("X-Big: {}\r\n", "a".repeat(100_000));
    assert_eq!(status(&get(proxy.ingress, "/", &one_big).await), 431);
    let many_small: String = (0..500).map(|n| format!("X-{n}: 1\r\n")).collect();
    assert_eq!(status(&get(proxy.ingress, "/", &many_small).await), 431);
    assert_eq!(upstream.requests(), 0);
}

#[tokio::test]
async fn body_over_the_limit_is_refused_with_and_without_a_length() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--max-body=1000"]).await;

    let declared = b"POST / HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: 1001\r\n\r\n";
    assert_eq!(status(&raw(proxy.ingress, declared).await), 413);

    let mut chunked =
        b"POST / HTTP/1.1\r\nHost: a\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
    for _ in 0..3 {
        chunked.extend_from_slice(format!("1f4\r\n{}\r\n", "x".repeat(500)).as_bytes());
    }
    chunked.extend_from_slice(b"0\r\n\r\n");
    assert_eq!(status(&raw(proxy.ingress, &chunked).await), 413);

    let mut exact =
        b"POST / HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Length: 1000\r\n\r\n".to_vec();
    exact.extend(std::iter::repeat_n(b'x', 1000));
    assert_eq!(status(&raw(proxy.ingress, &exact).await), 200);
}

#[tokio::test]
async fn slow_head_is_cut_off() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--head-timeout-ms=300"]).await;

    let start = Instant::now();
    let mut stream = TcpStream::connect(proxy.ingress).await.unwrap();
    stream.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();
    for n in 0..40 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if stream
            .write_all(format!("X-{n}: 1\r\n").as_bytes())
            .await
            .is_err()
        {
            break;
        }
    }
    read_all(&mut stream).await;
    assert!(
        start.elapsed() < Duration::from_millis(1500),
        "still open after {:?}",
        start.elapsed()
    );
    assert_eq!(upstream.requests(), 0);
}

#[tokio::test]
async fn slow_body_is_cut_off() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--body-idle-timeout-ms=300"]).await;

    let mut stream = TcpStream::connect(proxy.ingress).await.unwrap();
    stream
        .write_all(b"POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 100\r\n\r\nabc")
        .await
        .unwrap();
    let start = Instant::now();
    assert_eq!(status(&read_all(&mut stream).await), 408);
    assert!(start.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn one_address_cannot_take_all_connections() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--max-connections-per-ip=5"]).await;

    let mut held = Vec::new();
    for _ in 0..5 {
        let mut stream = TcpStream::connect(proxy.ingress).await.unwrap();
        stream.write_all(b"GET / HTTP/1.1\r\n").await.unwrap();
        held.push(stream);
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(get(proxy.ingress, "/", "").await, "");

    held.clear();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(status(&get(proxy.ingress, "/", "").await), 200);
}

#[tokio::test]
async fn made_up_forwarded_address_does_not_give_a_new_bucket() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--burst=5", "--refill=0.1"]).await;

    let mut answers = Vec::new();
    for n in 0..8 {
        answers.push(status(
            &get(proxy.ingress, "/", &format!("X-Forwarded-For: 10.0.0.{n}\r\n")).await,
        ));
    }
    assert_eq!(answers, [200, 200, 200, 200, 200, 429, 429, 429]);
    assert!(!upstream.text().contains("10.0.0."), "{}", upstream.text());
}

#[tokio::test]
async fn status_stays_small_when_many_addresses_send() {
    let upstream = Upstream::start(OK).await;
    let proxy = proxy(upstream.addr, &["--trusted-proxy=127.0.0.1"]).await;

    let mut stream = TcpStream::connect(proxy.ingress).await.unwrap();
    for n in 0..300 {
        let request = format!(
            "GET / HTTP/1.1\r\nHost: a\r\nX-Forwarded-For: 10.0.{}.{}\r\n\r\n",
            n / 200,
            n % 200
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut answer = [0; 1024];
        let read = stream.read(&mut answer).await.unwrap();
        assert!(answer[..read].starts_with(b"HTTP/1.1 200"));
    }

    let answer = get(proxy.admin, "/intellishield/status", "").await;
    assert!(answer.contains("frame-ancestors 'none'"), "{answer}");
    let status: serde_json::Value = serde_json::from_str(answer.split_once("\r\n\r\n").unwrap().1).unwrap();
    assert_eq!(status["clients_total"], 300);
    assert_eq!(status["clients"].as_array().unwrap().len(), 200);
    assert_eq!(status["totals"]["forwarded"], 300);
}
