use dashmap::DashMap;
use serde::Serialize;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

pub const MONITOR_AT: f64 = 0.50;
pub const THROTTLE_AT: f64 = 0.65;
pub const BLOCK_AT: f64 = 0.85;

/// One odd window can be chance, so a block needs this many evaluations in a row.
const BLOCK_AFTER: u32 = 2;

/// Clients beyond the table limit share this entry, so a flood of addresses cannot use up memory.
const OVERFLOW: IpAddr = IpAddr::V4(Ipv4Addr::UNSPECIFIED);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Tier {
    Clean,
    Monitored,
    Throttled,
    Blocked,
}

#[derive(Debug, PartialEq)]
pub enum Decision {
    Forward,
    Throttle { retry_after: u64 },
    Block { retry_after: u64 },
}

#[derive(Debug, Clone)]
struct Client {
    tier: Tier,
    score: f64,
    tokens: f64,
    /// Share of the base bucket this client gets, 0 to 1
    share: f64,
    refilled: Instant,
    seen: Instant,
    blocked_until: Option<Instant>,
    blocked_by: Option<&'static str>,
    strikes: u32,
    forwarded: u64,
    throttled: u64,
    blocked: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClientView {
    pub ip: IpAddr,
    pub tier: Tier,
    pub score: f64,
    pub tokens: f64,
    pub capacity: f64,
    pub refill_rate: f64,
    pub blocked_for: u64,
    /// Rule behind the running block
    pub blocked_by: Option<&'static str>,
    pub forwarded: u64,
    pub throttled: u64,
    pub blocked: u64,
}

/// Counted since the start, also for clients that are forgotten by now
#[derive(Debug, Default)]
pub struct Totals {
    pub forwarded: AtomicU64,
    pub throttled: AtomicU64,
    pub blocked: AtomicU64,
}

pub struct Mitigation {
    pub totals: Totals,
    clients: DashMap<IpAddr, Client>,
    /// DashMap::len locks every shard, which is too slow for the request path
    count: AtomicUsize,
    burst: f64,
    refill: f64,
    block_time: Duration,
    max_clients: usize,
}

/// Share of the bucket for a score: 1 up to the throttle threshold, then a parabola that falls
/// fast at first and reaches 0 where blocking starts.
pub fn bucket_share(score: f64) -> f64 {
    if score < THROTTLE_AT {
        return 1.0;
    }
    let x = ((score - THROTTLE_AT) / (BLOCK_AT - THROTTLE_AT)).min(1.0);
    (1.0 - x).powi(2).max(0.01)
}

impl Mitigation {
    pub fn new(burst: f64, refill: f64, block_time: Duration, max_clients: usize) -> Self {
        Self {
            totals: Totals::default(),
            clients: DashMap::new(),
            count: AtomicUsize::new(0),
            burst,
            refill,
            block_time,
            max_clients,
        }
    }

    pub fn check(&self, ip: IpAddr, now: Instant) -> Decision {
        if let Some(mut client) = self.clients.get_mut(&ip) {
            return self.decide(&mut client, now);
        }
        let key = if self.count.load(Ordering::Relaxed) < self.max_clients {
            ip
        } else {
            OVERFLOW
        };
        let mut client = self.clients.entry(key).or_insert_with(|| {
            self.count.fetch_add(1, Ordering::Relaxed);
            Client {
                tier: Tier::Clean,
                score: 0.0,
                tokens: self.burst,
                share: 1.0,
                refilled: now,
                seen: now,
                blocked_until: None,
                blocked_by: None,
                strikes: 0,
                forwarded: 0,
                throttled: 0,
                blocked: 0,
            }
        });
        self.decide(&mut client, now)
    }

    fn decide(&self, client: &mut Client, now: Instant) -> Decision {
        client.seen = now;
        if let Some(until) = client.blocked_until {
            if now < until {
                client.blocked += 1;
                self.totals.blocked.fetch_add(1, Ordering::Relaxed);
                return Decision::Block {
                    retry_after: seconds_up(until - now),
                };
            }
            self.unblock(client, now);
        }

        let rate = self.refill * client.share;
        let elapsed = now.saturating_duration_since(client.refilled).as_secs_f64();
        client.tokens = (client.tokens + elapsed * rate).min(self.capacity(client));
        client.refilled = now;

        if client.tokens >= 1.0 {
            client.tokens -= 1.0;
            client.forwarded += 1;
            self.totals.forwarded.fetch_add(1, Ordering::Relaxed);
            return Decision::Forward;
        }
        client.throttled += 1;
        self.totals.throttled.fetch_add(1, Ordering::Relaxed);
        let wait = (1.0 - client.tokens) / rate;
        Decision::Throttle {
            retry_after: seconds_up(Duration::from_secs_f64(wait)),
        }
    }

    /// A throttled client keeps room for one request, otherwise it could never send again.
    fn capacity(&self, client: &Client) -> f64 {
        (self.burst * client.share).max(1.0)
    }

    fn unblock(&self, client: &mut Client, now: Instant) {
        client.blocked_until = None;
        client.strikes = 0;
        client.score = 0.0;
        client.tier = Tier::Clean;
        client.share = 1.0;
        client.tokens = 1.0;
        client.refilled = now;
    }

    pub fn apply_score(&self, ip: IpAddr, score: f64, rule: Option<&'static str>, now: Instant) {
        let Some(mut client) = self.clients.get_mut(&ip) else {
            return;
        };
        client.score = score;
        client.strikes = if score >= BLOCK_AT { client.strikes + 1 } else { 0 };
        if client.strikes >= BLOCK_AFTER {
            client.tier = Tier::Blocked;
            client.blocked_until = Some(now + self.block_time);
            client.blocked_by = rule;
            return;
        }
        if client.blocked_until.is_some_and(|until| now < until) {
            return;
        }
        client.blocked_until = None;
        client.tier = match score {
            s if s >= THROTTLE_AT => Tier::Throttled,
            s if s >= MONITOR_AT => Tier::Monitored,
            _ => Tier::Clean,
        };
        client.share = bucket_share(score);
    }

    /// Clients without a current window have nothing that speaks against them any more.
    pub fn clear_scores_except(&self, scored: &std::collections::HashSet<IpAddr>, now: Instant) {
        for mut entry in self.clients.iter_mut() {
            if scored.contains(entry.key()) || entry.score == 0.0 {
                continue;
            }
            let client = entry.value_mut();
            if client.blocked_until.is_some_and(|until| now < until) {
                continue;
            }
            client.blocked_until = None;
            client.score = 0.0;
            client.strikes = 0;
            client.tier = Tier::Clean;
            client.share = 1.0;
        }
    }

    pub fn forget_idle(&self, idle: Duration, now: Instant) {
        self.clients.retain(|_, client| {
            let blocked = client.blocked_until.is_some_and(|until| now < until);
            let keep = blocked || now.saturating_duration_since(client.seen) < idle;
            if !keep {
                self.count.fetch_sub(1, Ordering::Relaxed);
            }
            keep
        });
    }

    pub fn reset(&self) {
        self.forget_idle(Duration::ZERO, Instant::now() + self.block_time * 2);
    }

    pub fn snapshot(&self, now: Instant) -> Vec<ClientView> {
        self.clients
            .iter()
            .map(|entry| {
                let client = entry.value();
                let left = client
                    .blocked_until
                    .map(|until| until.saturating_duration_since(now))
                    .filter(|left| !left.is_zero());
                let blocked = left.is_some();
                let expired = client.blocked_until.is_some() && !blocked;
                let rate = if blocked { 0.0 } else { self.refill * client.share };
                let elapsed = now.saturating_duration_since(client.refilled).as_secs_f64();
                let capacity = if blocked { 0.0 } else { self.capacity(client) };
                ClientView {
                    ip: *entry.key(),
                    tier: if expired { Tier::Clean } else { client.tier },
                    score: client.score,
                    tokens: (client.tokens + elapsed * rate).min(capacity),
                    capacity,
                    refill_rate: rate,
                    blocked_for: left.map_or(0, seconds_up),
                    blocked_by: client.blocked_by.filter(|_| blocked),
                    forwarded: client.forwarded,
                    throttled: client.throttled,
                    blocked: client.blocked,
                }
            })
            .collect()
    }
}

fn seconds_up(duration: Duration) -> u64 {
    (duration.as_secs_f64().ceil() as u64).max(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    const IP: IpAddr = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 7));

    fn engine() -> Mitigation {
        Mitigation::new(10.0, 2.0, Duration::from_secs(30), 100)
    }

    fn forwarded(engine: &Mitigation, requests: usize, now: Instant) -> usize {
        (0..requests)
            .filter(|_| engine.check(IP, now) == Decision::Forward)
            .count()
    }

    #[test]
    fn burst_is_let_through_and_the_next_request_waits() {
        let (engine, now) = (engine(), Instant::now());
        assert_eq!(forwarded(&engine, 10, now), 10);
        assert_eq!(engine.check(IP, now), Decision::Throttle { retry_after: 1 });
    }

    #[test]
    fn tokens_come_back_at_the_refill_rate() {
        let (engine, now) = (engine(), Instant::now());
        forwarded(&engine, 10, now);
        assert_eq!(forwarded(&engine, 10, now + Duration::from_secs(3)), 6);
    }

    #[test]
    fn bucket_shrinks_along_the_parabola() {
        assert_eq!(bucket_share(0.64), 1.0);
        assert!((bucket_share(0.75) - 0.25).abs() < 1e-9);
        assert_eq!(bucket_share(0.85), 0.01);
    }

    #[test]
    fn suspicious_client_gets_a_smaller_burst() {
        let (engine, now) = (engine(), Instant::now());
        engine.check(IP, now);
        engine.apply_score(IP, 0.75, None, now);
        assert_eq!(forwarded(&engine, 10, now + Duration::from_secs(60)), 2);
    }

    #[test]
    fn single_high_score_does_not_block() {
        let (engine, now) = (engine(), Instant::now());
        engine.check(IP, now);
        engine.apply_score(IP, 0.95, None, now);
        assert_eq!(engine.snapshot(now)[0].tier, Tier::Throttled);
    }

    #[test]
    fn block_ends_after_the_block_time() {
        let (engine, now) = (engine(), Instant::now());
        engine.check(IP, now);
        engine.apply_score(IP, 0.95, None, now);
        engine.apply_score(IP, 0.95, None, now);
        assert_eq!(engine.check(IP, now), Decision::Block { retry_after: 30 });
        assert_eq!(
            engine.check(IP, now + Duration::from_secs(29)),
            Decision::Block { retry_after: 1 }
        );
        assert_eq!(engine.check(IP, now + Duration::from_secs(31)), Decision::Forward);
    }

    #[test]
    fn low_score_during_a_block_does_not_end_it_early() {
        let (engine, now) = (engine(), Instant::now());
        engine.check(IP, now);
        engine.apply_score(IP, 0.95, None, now);
        engine.apply_score(IP, 0.95, None, now);
        engine.apply_score(IP, 0.1, None, now);
        assert_eq!(engine.check(IP, now), Decision::Block { retry_after: 30 });
    }

    #[test]
    fn throttled_client_that_goes_quiet_is_clean_again() {
        let (engine, now) = (engine(), Instant::now());
        engine.check(IP, now);
        engine.apply_score(IP, 0.75, None, now);
        engine.clear_scores_except(&Default::default(), now);
        assert_eq!(engine.snapshot(now)[0].tier, Tier::Clean);
    }

    #[test]
    fn table_does_not_grow_past_its_limit() {
        let (engine, now) = (engine(), Instant::now());
        for n in 0..1000u32 {
            engine.check(IpAddr::V4(Ipv4Addr::from(0x0a00_0000 + n)), now);
        }
        assert_eq!(engine.snapshot(now).len(), 101);
    }

    #[test]
    fn totals_stay_when_clients_are_forgotten() {
        let (engine, now) = (engine(), Instant::now());
        assert_eq!(forwarded(&engine, 12, now), 10);
        engine.reset();
        assert!(engine.snapshot(now).is_empty());
        assert_eq!(engine.totals.forwarded.load(Ordering::Relaxed), 10);
        assert_eq!(engine.totals.throttled.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn idle_clients_are_forgotten_but_blocked_ones_stay() {
        let (engine, now) = (engine(), Instant::now());
        let quiet = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 8));
        engine.check(quiet, now);
        engine.check(IP, now);
        let later = now + Duration::from_secs(20);
        engine.apply_score(IP, 0.95, None, later);
        engine.apply_score(IP, 0.95, None, later);
        engine.forget_idle(Duration::from_secs(10), later);
        let left: Vec<IpAddr> = engine.snapshot(later).iter().map(|c| c.ip).collect();
        assert_eq!(left, [IP]);
    }
}
