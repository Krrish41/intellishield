// The same features, rules, forest and slowdown as in the proxy (proxy/src) and in ml_engine.
// tests/dashboard.test.js runs the shared cases against this file.

export const WINDOW_SECONDS = 5;
export const MIN_SAMPLES = 3;
export const MONITOR_AT = 0.5;
export const THROTTLE_AT = 0.65;
export const BLOCK_AT = 0.85;
export const BLOCK_AFTER = 2;
export const BLOCK_SECONDS = 30;
export const BURST = 200;
export const REFILL = 50;
const HIGHEST_MODEL_SCORE = 0.84;
const LOG_FEATURES = new Set([0, 1, 3]);

export const FEATURES = [
  { key: "request_rate", name: "Requests per second", max: 300, step: 0.2 },
  { key: "interval_variation", name: "Variation of the pauses", max: 4, step: 0.01 },
  { key: "path_entropy", name: "Variety of the paths (bits)", max: 8, step: 0.1 },
  { key: "body_size_variance", name: "Variance of the body sizes", max: 40000, step: 10 },
  { key: "get_ratio", name: "Share of GET", max: 1, step: 0.01 },
  { key: "post_ratio", name: "Share of POST", max: 1, step: 0.01 },
  { key: "client_error_ratio", name: "Share of 4xx answers", max: 1, step: 0.01 },
  { key: "user_agent_ratio", name: "User agents per request", max: 1, step: 0.01 },
];

const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;

function variance(values) {
  const middle = mean(values);
  return mean(values.map((v) => (v - middle) ** 2));
}

/** Eight numbers for the requests of one client within the window, oldest first. */
export function features(events) {
  const n = events.length;
  if (n < MIN_SAMPLES) return null;
  const intervals = events.slice(1).map((event, i) => event.t - events[i].t);
  const meanInterval = mean(intervals);
  const paths = new Map();
  for (const { path } of events) {
    const page = path.split("?")[0];
    paths.set(page, (paths.get(page) ?? 0) + 1);
  }
  const answered = events.filter((e) => e.answered);
  const share = (method) => events.filter((e) => e.method === method).length / n;
  return [
    n / WINDOW_SECONDS,
    meanInterval > 0 ? Math.sqrt(variance(intervals)) / meanInterval : 0,
    Math.max(0, -[...paths.values()].reduce((sum, count) => sum + (count / n) * Math.log2(count / n), 0)),
    variance(events.map((e) => e.body)),
    share("GET"),
    share("POST"),
    answered.filter((e) => e.status >= 400 && e.status < 500).length / Math.max(1, answered.length),
    new Set(events.map((e) => e.ua)).size / n,
  ];
}

/** Patterns that need no model. */
export function ruleScore([rate, variation, entropy, , , posts, errors], samples) {
  if (rate > 200 || (rate > 40 && entropy < 2)) return { score: 0.95, rule: "flood" };
  if (samples >= 8 && errors > 0.5 && posts > 0.5) return { score: 0.9, rule: "failed logins" };
  if (samples >= 20 && errors > 0.6) return { score: 0.84, rule: "probing" };
  if (samples >= 10 && variation < 0.15) return { score: 0.84, rule: "fixed timer" };
  return { score: 0, rule: null };
}

/** Share of the token bucket that a client with this score keeps. */
export function bucketShare(score) {
  if (score < THROTTLE_AT) return 1;
  const x = Math.min(1, (score - THROTTLE_AT) / (BLOCK_AT - THROTTLE_AT));
  return Math.max(0.01, (1 - x) ** 2);
}

/** The Isolation Forest from data/forest.json, trained with scikit-learn in ml_engine/train.py. */
export class Forest {
  constructor(data) {
    this.data = data;
  }

  /** 0 to 1, higher is odder. */
  anomaly(values) {
    const row = values.map((v, i) => (LOG_FEATURES.has(i) ? Math.log1p(v) : v));
    let total = 0;
    for (const { feature, value, left, right } of this.data.trees) {
      let node = 0;
      while (feature[node] !== -1) node = row[feature[node]] <= value[node] ? left[node] : right[node];
      total += value[node];
    }
    return 2 ** (-total / this.data.trees.length / this.data.normal_path);
  }

  score(values) {
    const points = this.data.calibration;
    const anomaly = this.anomaly(values);
    if (anomaly <= points[0].anomaly) return points[0].score;
    const upper = Math.max(1, points.findIndex((p) => anomaly <= p.anomaly));
    const [a, b] = anomaly > points.at(-1).anomaly ? points.slice(-2) : points.slice(upper - 1, upper + 1);
    const score = a.score + ((anomaly - a.anomaly) * (b.score - a.score)) / (b.anomaly - a.anomaly);
    return Math.min(score, HIGHEST_MODEL_SCORE);
  }
}

export function tierOf(score) {
  if (score >= THROTTLE_AT) return "Throttled";
  return score >= MONITOR_AT ? "Monitored" : "Clean";
}
