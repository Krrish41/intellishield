use clap::Parser;
use intellishield_proxy::config::Config;
use intellishield_proxy::Running;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// A server that keeps every byte it receives and answers each request with `reply`.
pub struct Upstream {
    pub addr: SocketAddr,
    received: Arc<Mutex<Vec<u8>>>,
}

pub const OK: &str = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok";

impl Upstream {
    pub async fn start(reply: &'static str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let received: Arc<Mutex<Vec<u8>>> = Arc::default();
        let log = received.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                tokio::spawn(serve(stream, log.clone(), reply));
            }
        });
        Self { addr, received }
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.received.lock().unwrap()).into_owned()
    }

    // forwarding.rs does not count requests, but each test file compiles this module for itself.
    #[allow(dead_code)]
    pub fn requests(&self) -> usize {
        self.text().matches(" HTTP/1.1\r\n").count()
    }
}

/// Reads heads and bodies the way a simple HTTP/1.1 server does.
async fn serve(mut stream: TcpStream, log: Arc<Mutex<Vec<u8>>>, reply: &'static str) {
    let mut buffer = Vec::new();
    loop {
        let head_end = loop {
            if let Some(at) = find(&buffer, b"\r\n\r\n") {
                break at + 4;
            }
            if !read_more(&mut stream, &mut buffer, &log).await {
                return;
            }
        };
        let head = String::from_utf8_lossy(&buffer[..head_end]).to_lowercase();
        let end = if head.contains("transfer-encoding: chunked") {
            loop {
                if let Some(at) = find(&buffer[head_end..], b"0\r\n\r\n") {
                    break head_end + at + 5;
                }
                if !read_more(&mut stream, &mut buffer, &log).await {
                    return;
                }
            }
        } else {
            let length: usize = head
                .lines()
                .find_map(|l| l.strip_prefix("content-length: "))
                .map_or(0, |v| v.trim().parse().unwrap());
            while buffer.len() < head_end + length {
                if !read_more(&mut stream, &mut buffer, &log).await {
                    return;
                }
            }
            head_end + length
        };
        buffer.drain(..end);
        if stream.write_all(reply.as_bytes()).await.is_err() {
            return;
        }
    }
}

async fn read_more(stream: &mut TcpStream, buffer: &mut Vec<u8>, log: &Mutex<Vec<u8>>) -> bool {
    let mut piece = [0; 8192];
    match stream.read(&mut piece).await {
        Ok(n) if n > 0 => {
            buffer.extend_from_slice(&piece[..n]);
            log.lock().unwrap().extend_from_slice(&piece[..n]);
            true
        }
        _ => false,
    }
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Starts the proxy on free ports. The model worker address is closed, so only the rules score.
pub async fn proxy(upstream: SocketAddr, options: &[&str]) -> Running {
    let upstream = format!("http://{upstream}");
    let dashboard = concat!(env!("CARGO_MANIFEST_DIR"), "/../dashboard");
    let mut args = vec![
        "intellishield-proxy",
        "--bind=127.0.0.1:0",
        "--admin-bind=127.0.0.1:0",
        "--ml-worker=http://127.0.0.1:1",
        "--dashboard-dir",
        dashboard,
        "--upstream",
        &upstream,
    ];
    args.extend(options);
    intellishield_proxy::start(Config::parse_from(args))
        .await
        .unwrap()
}

/// Sends raw bytes and returns everything that comes back until the connection ends.
pub async fn raw(addr: SocketAddr, bytes: &[u8]) -> String {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let _ = stream.write_all(bytes).await;
    read_all(&mut stream).await
}

pub async fn read_all(stream: &mut TcpStream) -> String {
    let mut answer = Vec::new();
    let read = stream.read_to_end(&mut answer);
    let _ = tokio::time::timeout(Duration::from_secs(5), read).await;
    String::from_utf8_lossy(&answer).into_owned()
}

pub async fn get(addr: SocketAddr, path: &str, headers: &str) -> String {
    let request = format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{headers}\r\n");
    raw(addr, request.as_bytes()).await
}

pub fn status(answer: &str) -> u16 {
    answer
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| panic!("no HTTP answer: {answer:?}"))
}
