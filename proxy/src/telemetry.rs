use crate::features::{rule_score, Sample, Verb, Window, NAMES};
use crate::mitigation::Mitigation;
use crate::scorer::Scorer;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::IpAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;
use tokio::time::MissedTickBehavior;

pub const SCORE_EVERY: Duration = Duration::from_millis(500);
const FORGET_AFTER: Duration = Duration::from_secs(60);
const QUEUE: usize = 100_000;
const RECENT_EVENTS: usize = 150;
const LATENCY_SAMPLES: usize = 4096;
/// The model looks at the busiest clients only. The rules look at all of them.
const MODEL_BATCH: usize = 5000;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Forward,
    Throttle,
    Block,
}

#[derive(Debug)]
pub struct Event {
    pub client: IpAddr,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub action: Action,
    /// Time until the answer was ready, and how much of it was spent waiting for the upstream
    pub total: Duration,
    pub upstream: Duration,
    pub sample: Sample,
}

#[derive(Debug, Clone, Serialize)]
pub struct EventView {
    time_ms: u64,
    ip: IpAddr,
    method: String,
    path: String,
    status: u16,
    action: Action,
    latency_ms: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FeatureView {
    pub values: HashMap<&'static str, f64>,
    pub samples: usize,
    pub model_score: Option<f64>,
    pub rule: Option<&'static str>,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct Latency {
    pub samples: usize,
    pub total_p50_ms: f64,
    pub total_p99_ms: f64,
    /// Without the time spent waiting for the upstream
    pub proxy_p50_ms: f64,
    pub proxy_p99_ms: f64,
}

/// What the dashboard sees. Written twice a second, never touched by the request path.
#[derive(Debug, Default)]
pub struct Live {
    pub events: Vec<EventView>,
    pub features: HashMap<IpAddr, FeatureView>,
    pub requests_per_second: f64,
    pub latency: Latency,
    pub worker_ok: Option<bool>,
    pub scoring_ms: Option<f64>,
}

#[derive(Clone)]
pub struct Telemetry {
    queue: mpsc::Sender<Event>,
    pub live: Arc<RwLock<Live>>,
    pub dropped: Arc<AtomicU64>,
}

impl Telemetry {
    /// Never waits: if the queue is full the event is lost and counted.
    pub fn record(&self, event: Event) {
        if self.queue.try_send(event).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn start(mitigation: Arc<Mitigation>, scorer: Scorer) -> Self {
        let (queue, events) = mpsc::channel(QUEUE);
        let live = Arc::new(RwLock::new(Live::default()));
        tokio::spawn(collect(events, live.clone(), mitigation, scorer));
        Self {
            queue,
            live,
            dropped: Arc::default(),
        }
    }
}

struct Scored {
    results: HashMap<IpAddr, (f64, FeatureView)>,
    worker_ok: Option<bool>,
    took: Duration,
}

async fn collect(
    mut events: mpsc::Receiver<Event>,
    live: Arc<RwLock<Live>>,
    mitigation: Arc<Mitigation>,
    scorer: Scorer,
) {
    let mut windows: HashMap<IpAddr, Window> = HashMap::new();
    let mut recent: VecDeque<EventView> = VecDeque::with_capacity(RECENT_EVENTS);
    let mut latencies: VecDeque<(f32, f32)> = VecDeque::with_capacity(LATENCY_SAMPLES);
    let mut counted: VecDeque<(Instant, usize)> = VecDeque::new();
    let mut since_tick = 0;
    let mut batch = Vec::with_capacity(1024);

    let (scored_tx, mut scored_rx) = mpsc::channel::<Scored>(1);
    let mut scoring = false;
    let mut tick = tokio::time::interval(SCORE_EVERY);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut forget = tokio::time::interval(FORGET_AFTER / 6);

    loop {
        tokio::select! {
            received = events.recv_many(&mut batch, 1024) => {
                if received == 0 {
                    return;
                }
                since_tick += received;
                for event in batch.drain(..) {
                    if event.action == Action::Forward {
                        if latencies.len() == LATENCY_SAMPLES {
                            latencies.pop_front();
                        }
                        let own = event.total.saturating_sub(event.upstream);
                        latencies.push_back((event.total.as_secs_f32(), own.as_secs_f32()));
                    }
                    windows.entry(event.client).or_default().push(event.sample);
                    if recent.len() == RECENT_EVENTS {
                        recent.pop_front();
                    }
                    recent.push_back(EventView {
                        time_ms: SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64),
                        ip: event.client,
                        method: event.method,
                        path: event.path,
                        status: event.status,
                        action: event.action,
                        latency_ms: event.total.as_secs_f64() * 1000.0,
                    });
                }
            }
            _ = tick.tick() => {
                let now = Instant::now();
                windows.retain(|_, window| window.trim(now));
                counted.push_back((now, std::mem::take(&mut since_tick)));
                while counted.len() > 1 && now - counted[0].0 > Duration::from_secs(2) {
                    counted.pop_front();
                }
                publish(&live, &recent, &latencies, &counted);

                if !scoring {
                    scoring = true;
                    let clients: Vec<_> = windows
                        .iter()
                        .filter_map(|(ip, window)| Some((*ip, window.features()?, window.len())))
                        .collect();
                    let (scorer, done) = (scorer.clone(), scored_tx.clone());
                    tokio::spawn(async move {
                        let _ = done.send(score(&scorer, clients).await).await;
                    });
                }
            }
            Some(scored) = scored_rx.recv() => {
                scoring = false;
                let now = Instant::now();
                let known: HashSet<IpAddr> = scored.results.keys().copied().collect();
                for (ip, (score, view)) in &scored.results {
                    mitigation.apply_score(*ip, *score, view.rule, now);
                }
                mitigation.clear_scores_except(&known, now);
                let mut live = live.write().unwrap();
                live.scoring_ms = Some(scored.took.as_secs_f64() * 1000.0);
                if scored.worker_ok.is_some() {
                    live.worker_ok = scored.worker_ok;
                }
                live.features = scored.results.into_iter().map(|(ip, (_, view))| (ip, view)).collect();
            }
            _ = forget.tick() => mitigation.forget_idle(FORGET_AFTER, Instant::now()),
        }
    }
}

async fn score(scorer: &Scorer, mut clients: Vec<(IpAddr, [f64; 8], usize)>) -> Scored {
    let start = Instant::now();
    clients.sort_unstable_by(|a, b| b.1[0].total_cmp(&a.1[0]));
    let asked = &clients[..clients.len().min(MODEL_BATCH)];
    let answer = scorer.score(asked).await;
    let worker_ok = Some(answer.is_ok());
    let model = answer.unwrap_or_default();

    let results = clients
        .iter()
        .map(|(ip, features, samples)| {
            let (by_rule, rule) = rule_score(features, *samples);
            let by_model = model.get(ip).copied();
            let view = FeatureView {
                values: NAMES.into_iter().zip(*features).collect(),
                samples: *samples,
                model_score: by_model,
                rule,
            };
            (*ip, (by_rule.max(by_model.unwrap_or(0.0)), view))
        })
        .collect();
    Scored {
        results,
        worker_ok,
        took: start.elapsed(),
    }
}

fn publish(
    live: &RwLock<Live>,
    recent: &VecDeque<EventView>,
    latencies: &VecDeque<(f32, f32)>,
    counted: &VecDeque<(Instant, usize)>,
) {
    let span = match (counted.front(), counted.back()) {
        (Some(first), Some(last)) => (last.0 - first.0).as_secs_f64(),
        _ => 0.0,
    };
    let requests: usize = counted.iter().skip(1).map(|(_, n)| n).sum();
    let (total, own): (Vec<f32>, Vec<f32>) = latencies.iter().copied().unzip();
    let (total, own) = (sorted(total), sorted(own));

    let mut live = live.write().unwrap();
    live.events = recent.iter().rev().cloned().collect();
    live.requests_per_second = if span > 0.0 { requests as f64 / span } else { 0.0 };
    live.latency = Latency {
        samples: total.len(),
        total_p50_ms: percentile_ms(&total, 0.50),
        total_p99_ms: percentile_ms(&total, 0.99),
        proxy_p50_ms: percentile_ms(&own, 0.50),
        proxy_p99_ms: percentile_ms(&own, 0.99),
    };
}

fn sorted(mut values: Vec<f32>) -> Vec<f32> {
    values.sort_unstable_by(f32::total_cmp);
    values
}

fn percentile_ms(sorted: &[f32], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let rank = (p * sorted.len() as f64).ceil() as usize;
    f64::from(sorted[rank.max(1) - 1]) * 1000.0
}

pub fn verb(method: &hyper::Method) -> Verb {
    match *method {
        hyper::Method::GET => Verb::Get,
        hyper::Method::POST => Verb::Post,
        _ => Verb::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_use_the_nearest_rank() {
        let values: Vec<f32> = (1..=100).map(|n| n as f32 / 1000.0).collect();
        assert!((percentile_ms(&values, 0.50) - 50.0).abs() < 0.001);
        assert!((percentile_ms(&values, 0.99) - 99.0).abs() < 0.001);
        assert_eq!(percentile_ms(&[], 0.99), 0.0);
    }
}
