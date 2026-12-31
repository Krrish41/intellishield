use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::time::{Duration, Instant};

pub const WINDOW: Duration = Duration::from_secs(5);
/// Below this, timing and variety say nothing about a client
pub const MIN_SAMPLES: usize = 3;
/// A flood needs no more history than this to be recognised
const MAX_SAMPLES: usize = 2000;

pub const NAMES: [&str; 8] = [
    "request_rate",
    "interval_variation",
    "path_entropy",
    "body_size_variance",
    "get_ratio",
    "post_ratio",
    "client_error_ratio",
    "user_agent_ratio",
];

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Verb {
    Get,
    Post,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Outcome {
    /// 403 or 429 of this proxy. The server never saw the request.
    Refused,
    /// 4xx
    ClientError,
    /// Everything else, also 5xx, which are the fault of the server
    Answered,
}

#[derive(Debug, Clone)]
pub struct Sample {
    pub at: Instant,
    pub verb: Verb,
    pub path: u64,
    pub user_agent: u64,
    pub body_bytes: u64,
    pub outcome: Outcome,
}

#[derive(Debug, Default)]
pub struct Window {
    samples: VecDeque<Sample>,
}

impl Window {
    pub fn push(&mut self, sample: Sample) {
        if self.samples.len() == MAX_SAMPLES {
            self.samples.pop_front();
        }
        self.samples.push_back(sample);
    }

    /// Drops what is older than the window and tells whether anything is left.
    pub fn trim(&mut self, now: Instant) -> bool {
        while self
            .samples
            .front()
            .is_some_and(|s| now.saturating_duration_since(s.at) > WINDOW)
        {
            self.samples.pop_front();
        }
        !self.samples.is_empty()
    }

    pub fn len(&self) -> usize {
        self.samples.len()
    }

    pub fn is_empty(&self) -> bool {
        self.samples.is_empty()
    }

    pub fn features(&self) -> Option<[f64; 8]> {
        let n = self.samples.len();
        if n < MIN_SAMPLES {
            return None;
        }
        let count = n as f64;
        let share = |matches: &dyn Fn(&Sample) -> bool| {
            self.samples.iter().filter(|s| matches(s)).count() as f64 / count
        };
        let span = (self.samples[n - 1].at - self.samples[0].at).as_secs_f64();
        let seconds = if n == MAX_SAMPLES {
            span.max(0.001)
        } else {
            WINDOW.as_secs_f64()
        };
        let intervals: Vec<f64> = self
            .samples
            .iter()
            .zip(self.samples.iter().skip(1))
            .map(|(a, b)| (b.at - a.at).as_secs_f64())
            .collect();
        let sizes: Vec<f64> = self.samples.iter().map(|s| s.body_bytes as f64).collect();
        // Out of the answered requests only. Refusals would otherwise hide the errors of a client
        // that is being slowed down, and it would be let go at once.
        let with = |outcome| self.samples.iter().filter(|s| s.outcome == outcome).count();
        let answered = n - with(Outcome::Refused);
        let client_errors = with(Outcome::ClientError);
        let (mean_interval, interval_variance) = mean_and_variance(&intervals);

        Some([
            count / seconds,
            if mean_interval > 0.0 {
                interval_variance.sqrt() / mean_interval
            } else {
                0.0
            },
            entropy(self.samples.iter().map(|s| s.path), count),
            mean_and_variance(&sizes).1,
            share(&|s| s.verb == Verb::Get),
            share(&|s| s.verb == Verb::Post),
            client_errors as f64 / answered.max(1) as f64,
            counts(self.samples.iter().map(|s| s.user_agent)).len() as f64 / count,
        ])
    }
}

fn mean_and_variance(values: &[f64]) -> (f64, f64) {
    let n = values.len() as f64;
    let mean = values.iter().sum::<f64>() / n;
    let variance = values.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / n;
    (mean, variance)
}

fn counts<T: Eq + Hash>(items: impl Iterator<Item = T>) -> HashMap<T, usize> {
    let mut counts = HashMap::new();
    for item in items {
        *counts.entry(item).or_insert(0) += 1;
    }
    counts
}

fn entropy(items: impl Iterator<Item = u64>, total: f64) -> f64 {
    counts(items)
        .values()
        .map(|&count| {
            let p = count as f64 / total;
            -p * p.log2()
        })
        .sum::<f64>()
        .max(0.0)
}

/// Patterns that need no model. `samples` is the number of requests in the window.
/// 0.84 is the strongest slowdown without a block.
pub fn rule_score(f: &[f64; 8], samples: usize) -> (f64, Option<&'static str>) {
    let [rate, variation, entropy, _, _, posts, errors, _] = *f;
    // Many people behind one address are fast too, but they ask for many different things.
    if rate > 200.0 || (rate > 40.0 && entropy < 2.0) {
        return (0.95, Some("flood"));
    }
    if samples >= 8 && errors > 0.5 && posts > 0.5 {
        return (0.90, Some("failed logins"));
    }
    if samples >= 20 && errors > 0.6 {
        return (0.84, Some("probing"));
    }
    if samples >= 10 && variation < 0.15 {
        return (0.84, Some("fixed timer"));
    }
    (0.0, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::hash::{BuildHasher, RandomState};

    /// The same cases run against the Python and the JavaScript version of these two functions.
    #[test]
    fn shared_cases_give_the_expected_features_and_rules() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tests/fixtures/feature_cases.json"
        );
        let cases: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(cases.len() >= 6);
        let hasher = RandomState::new();
        let start = Instant::now();

        for case in &cases {
            let name = case["name"].as_str().unwrap();
            let mut window = Window::default();
            for event in case["events"].as_array().unwrap() {
                let status = event["status"].as_u64().unwrap();
                window.push(Sample {
                    at: start + Duration::from_secs_f64(event["t"].as_f64().unwrap()),
                    verb: match event["method"].as_str().unwrap() {
                        "GET" => Verb::Get,
                        "POST" => Verb::Post,
                        _ => Verb::Other,
                    },
                    path: hasher.hash_one(event["path"].as_str().unwrap()),
                    user_agent: hasher.hash_one(event["ua"].as_str().unwrap()),
                    body_bytes: event["body"].as_u64().unwrap(),
                    outcome: match status {
                        _ if !event["answered"].as_bool().unwrap() => Outcome::Refused,
                        400..=499 => Outcome::ClientError,
                        _ => Outcome::Answered,
                    },
                });
            }

            let features = window.features().unwrap();
            for (i, expected) in case["features"].as_array().unwrap().iter().enumerate() {
                let expected = expected.as_f64().unwrap();
                assert!(
                    (features[i] - expected).abs() < 1e-6,
                    "{name}, {}: {} instead of {expected}",
                    NAMES[i],
                    features[i]
                );
            }
            assert_eq!(
                rule_score(&features, window.len()).0,
                case["rule_score"].as_f64().unwrap(),
                "{name}"
            );
        }
    }

    #[test]
    fn two_requests_are_too_few_to_judge() {
        let mut window = Window::default();
        let sample = Sample {
            at: Instant::now(),
            verb: Verb::Get,
            path: 1,
            user_agent: 1,
            body_bytes: 0,
            outcome: Outcome::Answered,
        };
        window.push(sample.clone());
        window.push(sample);
        assert_eq!(window.features(), None);
    }
}
