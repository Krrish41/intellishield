use clap::Parser;
use hyper::http::uri::Authority;
use hyper::Uri;
use ipnet::IpNet;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Parser, Debug, Clone)]
#[command(name = "intellishield-proxy", version, about)]
pub struct Config {
    /// Address that takes the public traffic
    #[arg(long, env = "INTELLISHIELD_BIND", default_value = "0.0.0.0:8080")]
    pub bind: SocketAddr,

    /// Address of the dashboard and its API. It shows client addresses, so keep it private
    #[arg(long, env = "INTELLISHIELD_ADMIN_BIND", default_value = "127.0.0.1:8081")]
    pub admin_bind: SocketAddr,

    /// Extra host name under which the dashboard may be opened, besides localhost and IP addresses
    #[arg(long, env = "INTELLISHIELD_ADMIN_HOST")]
    pub admin_host: Option<String>,

    /// Folder with the dashboard files
    #[arg(long, env = "INTELLISHIELD_DASHBOARD_DIR", default_value = "dashboard")]
    pub dashboard_dir: PathBuf,

    /// Server to protect, as http://host:port
    #[arg(long, env = "INTELLISHIELD_UPSTREAM", default_value = "http://127.0.0.1:3000", value_parser = parse_origin)]
    pub upstream: Authority,

    /// Model worker, as http://host:port
    #[arg(long, env = "INTELLISHIELD_ML_WORKER", default_value = "http://127.0.0.1:5001", value_parser = parse_origin)]
    pub ml_worker: Authority,

    /// Traffic simulator that the dashboard may start, as http://host:port
    #[arg(long, env = "INTELLISHIELD_SIMULATOR", value_parser = parse_origin)]
    pub simulator: Option<Authority>,

    /// Proxy in front of this one whose X-Forwarded-For is believed, as address or CIDR. Repeatable
    #[arg(long = "trusted-proxy", env = "INTELLISHIELD_TRUSTED_PROXIES", value_delimiter = ',', value_parser = parse_net)]
    pub trusted_proxies: Vec<IpNet>,

    /// Requests a client may send at once
    #[arg(long, default_value_t = 200.0)]
    pub burst: f64,

    /// Requests per second a client may send for longer
    #[arg(long, default_value_t = 50.0)]
    pub refill: f64,

    /// Seconds a block lasts after the last evaluation that asked for it
    #[arg(long, default_value_t = 30)]
    pub block_secs: u64,

    /// Clients kept in memory at the same time
    #[arg(long, default_value_t = 100_000)]
    pub max_clients: usize,

    /// Open connections in total
    #[arg(long, default_value_t = 10_000)]
    pub max_connections: usize,

    /// Open connections per address. Trusted proxies are exempt
    #[arg(long, default_value_t = 256)]
    pub max_connections_per_ip: usize,

    /// Largest request body in bytes
    #[arg(long, default_value_t = 10 * 1024 * 1024)]
    pub max_body: usize,

    /// Largest request head (request line and headers) in bytes
    #[arg(long, default_value_t = 32 * 1024)]
    pub max_head: usize,

    /// Milliseconds a client has to send a complete request head
    #[arg(long, default_value_t = 10_000)]
    pub head_timeout_ms: u64,

    /// Milliseconds without a new piece of a body, in either direction
    #[arg(long, default_value_t = 10_000)]
    pub body_idle_timeout_ms: u64,

    /// Milliseconds until the upstream has to answer
    #[arg(long, default_value_t = 30_000)]
    pub upstream_timeout_ms: u64,
}

impl Config {
    pub fn block_time(&self) -> Duration {
        Duration::from_secs(self.block_secs)
    }

    pub fn head_timeout(&self) -> Duration {
        Duration::from_millis(self.head_timeout_ms)
    }

    pub fn body_idle_timeout(&self) -> Duration {
        Duration::from_millis(self.body_idle_timeout_ms)
    }

    pub fn upstream_timeout(&self) -> Duration {
        Duration::from_millis(self.upstream_timeout_ms)
    }
}

fn parse_origin(value: &str) -> Result<Authority, String> {
    let uri: Uri = value.parse().map_err(|e| format!("{value}: {e}"))?;
    if uri.scheme_str() != Some("http") || !matches!(uri.path(), "" | "/") || uri.query().is_some() {
        return Err(format!("{value}: expected http://host:port without a path"));
    }
    uri.authority()
        .cloned()
        .ok_or_else(|| format!("{value}: the host is missing"))
}

fn parse_net(value: &str) -> Result<IpNet, String> {
    value
        .parse::<IpNet>()
        .or_else(|_| value.parse::<std::net::IpAddr>().map(IpNet::from))
        .map_err(|_| format!("{value}: expected an address or a CIDR range"))
}
