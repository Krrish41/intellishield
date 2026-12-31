"""The eight behaviour features and the fixed rules.

The proxy computes both in Rust (proxy/src/features.rs). This version is for training and
evaluation. tests/fixtures/feature_cases.json keeps the two and the browser version equal.
"""

import math
from collections import Counter
from typing import NamedTuple

WINDOW_SECONDS = 5.0
MIN_SAMPLES = 3
NAMES = (
    "request_rate",
    "interval_variation",
    "path_entropy",
    "body_size_variance",
    "get_ratio",
    "post_ratio",
    "client_error_ratio",
    "user_agent_ratio",
)


class Event(NamedTuple):
    t: float
    method: str
    path: str
    ua: str
    body: int
    status: int
    answered: bool = True


def variance(values):
    mean = sum(values) / len(values)
    return sum((v - mean) ** 2 for v in values) / len(values)


def features(window):
    """Eight numbers for the events of one client within WINDOW_SECONDS, oldest first."""
    n = len(window)
    if n < MIN_SAMPLES:
        return None
    intervals = [b.t - a.t for a, b in zip(window, window[1:])]
    mean_interval = sum(intervals) / len(intervals)
    variation = math.sqrt(variance(intervals)) / mean_interval if mean_interval > 0 else 0.0
    shares = [count / n for count in Counter(e.path.split("?")[0] for e in window).values()]
    # Out of the answered requests only. Refusals would otherwise hide the errors of a client that
    # is being slowed down, and it would be let go at once.
    answered = [e for e in window if e.answered]
    client_errors = sum(400 <= e.status < 500 for e in answered)
    return (
        n / WINDOW_SECONDS,
        variation,
        max(0.0, -sum(p * math.log2(p) for p in shares)),
        variance([e.body for e in window]),
        sum(e.method == "GET" for e in window) / n,
        sum(e.method == "POST" for e in window) / n,
        client_errors / max(1, len(answered)),
        len({e.ua for e in window}) / n,
    )


def rule_score(values, samples):
    rate, variation, entropy, _, _, posts, errors, _ = values
    if rate > 200 or (rate > 40 and entropy < 2):
        return 0.95
    if samples >= 8 and errors > 0.5 and posts > 0.5:
        return 0.90
    if samples >= 20 and errors > 0.6:
        return 0.84
    if samples >= 10 and variation < 0.15:
        return 0.84
    return 0.0


def evaluations(events, every=0.5):
    """What the proxy sees of one client: features at each scoring tick, as (time, values, samples)."""
    first = 0
    end = 0
    tick = events[0].t + every
    while first < len(events):
        while end < len(events) and events[end].t <= tick:
            end += 1
        while first < end and tick - events[first].t > WINDOW_SECONDS:
            first += 1
        if first == end:
            if end == len(events):
                return
            tick = events[end].t + every
            continue
        window = events[first:end]
        values = features(window)
        if values is not None:
            yield tick, values, len(window)
        tick += every
