use hyper::HeaderMap;
use ipnet::IpNet;
use std::net::{IpAddr, Ipv6Addr};

pub fn is_trusted(ip: IpAddr, trusted: &[IpNet]) -> bool {
    trusted.iter().any(|net| net.contains(&ip))
}

/// The address a request is counted under.
///
/// X-Forwarded-For is written by the sender, so it only counts if the connection comes from a
/// trusted proxy. It is read from the right: the first address that is no trusted proxy is the
/// client, and everything left of it could be made up.
pub fn resolve(peer: IpAddr, headers: &HeaderMap, trusted: &[IpNet]) -> IpAddr {
    let peer = peer.to_canonical();
    if !is_trusted(peer, trusted) {
        return bucket_address(peer);
    }
    let mut client = peer;
    for value in headers.get_all("x-forwarded-for").iter().rev() {
        let Ok(text) = value.to_str() else { break };
        for part in text.rsplit(',') {
            let Ok(ip) = part.trim().parse::<IpAddr>() else {
                return bucket_address(client);
            };
            client = ip.to_canonical();
            if !is_trusted(client, trusted) {
                return bucket_address(client);
            }
        }
    }
    bucket_address(client)
}

/// One IPv6 customer usually holds a whole /64, so all of its addresses share a bucket.
fn bucket_address(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => {
            let mut parts = v6.segments();
            parts[4..].fill(0);
            IpAddr::V6(Ipv6Addr::from(parts))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    fn forwarded(values: &[&str]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for value in values {
            headers.append("x-forwarded-for", value.parse().unwrap());
        }
        headers
    }

    #[test]
    fn stranger_cannot_choose_its_address() {
        let headers = forwarded(&["10.9.9.9"]);
        assert_eq!(resolve(ip("203.0.113.7"), &headers, &[]), ip("203.0.113.7"));
    }

    #[test]
    fn trusted_proxy_names_the_client() {
        let trusted = ["10.0.0.0/8".parse().unwrap()];
        let headers = forwarded(&["198.51.100.4, 10.0.0.2"]);
        assert_eq!(resolve(ip("10.0.0.1"), &headers, &trusted), ip("198.51.100.4"));
    }

    #[test]
    fn made_up_entries_left_of_the_client_are_ignored() {
        let trusted = ["10.0.0.1/32".parse().unwrap()];
        let headers = forwarded(&["1.1.1.1", "2.2.2.2, 198.51.100.4"]);
        assert_eq!(resolve(ip("10.0.0.1"), &headers, &trusted), ip("198.51.100.4"));
    }

    #[test]
    fn garbage_falls_back_to_the_proxy_itself() {
        let trusted = ["10.0.0.1/32".parse().unwrap()];
        let headers = forwarded(&["not-an-address"]);
        assert_eq!(resolve(ip("10.0.0.1"), &headers, &trusted), ip("10.0.0.1"));
    }

    #[test]
    fn ipv6_addresses_of_one_customer_share_a_bucket() {
        let none = HeaderMap::new();
        let first = resolve(ip("2001:db8:1:2:aaaa::1"), &none, &[]);
        let second = resolve(ip("2001:db8:1:2:bbbb::9"), &none, &[]);
        assert_eq!(first, second);
        assert_ne!(first, resolve(ip("2001:db8:1:3::1"), &none, &[]));
    }

    #[test]
    fn ipv4_inside_ipv6_is_the_ipv4_client() {
        assert_eq!(
            resolve(ip("::ffff:203.0.113.7"), &HeaderMap::new(), &[]),
            ip("203.0.113.7")
        );
    }
}
