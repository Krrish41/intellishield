"""Measures which requests get through: those of attackers and those of harmless visitors.

    python -m ml_engine.evaluate            final test, writes dashboard/data/detection.json
    python -m ml_engine.evaluate --dev      other data, for choosing rules and limits

The harmless side are real library visitors that the training never saw, from later days, and
generated shop visitors. All attacks are generated. The clients are replayed through the same
steps as in the proxy: a score every half second, then the token bucket or a block.
"""

import argparse
import json
from collections import defaultdict
from datetime import date

import numpy as np
from sklearn.metrics import roc_auc_score

from ml_engine import library_log, traffic
from ml_engine.features import NAMES, Event, evaluations, rule_score
from ml_engine.forest import MODEL_FILE, Forest

REPORT = MODEL_FILE.with_name("detection.json")
SECONDS = 30
CLIENTS_PER_KIND = 300
# Defaults of the proxy, see proxy/src/config.rs and proxy/src/mitigation.rs
BURST = 200.0
REFILL = 50.0
THROTTLE_AT = 0.65
BLOCK_AT = 0.85
BLOCK_AFTER = 2
BLOCK_SECONDS = 30
ERROR_RATIO = NAMES.index("client_error_ratio")
WAYS = ("bucket", "rules", "model", "both")


def bucket_share(score):
    if score < THROTTLE_AT:
        return 1.0
    x = min(1.0, (score - THROTTLE_AT) / (BLOCK_AT - THROTTLE_AT))
    return max(0.01, (1 - x) ** 2)


def replay(events, ticks, scores, burst, refill):
    """Generator that sends one client through the mitigation and returns what happened to it.

    A refused request never reaches the server, so its 404 or 401 is missing in the next windows.
    `scores` hold for windows without such a gap. For every other window the generator yields the
    changed features and wants the score sent back.
    """
    tokens, share, last = burst, 1.0, events[0].t
    strikes, blocked_until, refilled_after_block = 0, float("-inf"), True
    refused, highest = 0, 0.0
    slowed_at = blocked_at = None
    answered, errors = [0], [0]
    upcoming = iter(events)
    event = next(upcoming)
    scored = events[0].t

    for (tick, values, samples), score in zip(ticks, scores):
        while event is not None and event.t <= tick:
            if event.t > scored + 0.5:  # a window with too few requests came first
                share, strikes = 1.0, 0
            if event.t >= blocked_until and not refilled_after_block:
                tokens, share, strikes, last, refilled_after_block = 1.0, 1.0, 0, event.t, True
            tokens = min(max(1.0, burst * share), tokens + (event.t - last) * refill * share)
            last = event.t
            passes = event.t >= blocked_until and tokens >= 1
            tokens -= passes
            refused += not passes
            answered.append(answered[-1] + passes)
            errors.append(errors[-1] + (passes and 400 <= event.status < 500))
            event = next(upcoming, None)

        scored = tick
        reached = answered[-1] - answered[-1 - samples]
        error_ratio = (errors[-1] - errors[-1 - samples]) / max(1, reached)
        if error_ratio != values[ERROR_RATIO]:
            score = yield (*values[:ERROR_RATIO], error_ratio, *values[ERROR_RATIO + 1 :]), samples
        highest = max(highest, score)
        strikes = strikes + 1 if score >= BLOCK_AT else 0
        if strikes >= BLOCK_AFTER:
            blocked_until, refilled_after_block = tick + BLOCK_SECONDS, False
            blocked_at = blocked_at or tick
        elif tick >= blocked_until:
            share = bucket_share(score)
            if share < 1 and slowed_at is None:
                slowed_at = tick
    return {"refused": refused, "slowed_at": slowed_at, "blocked_at": blocked_at, "highest_score": float(highest)}


def replay_all(clients, scores, score, burst, refill):
    """Runs all replays side by side, so that the model gets its windows in batches."""
    replays, at = [], 0
    for events, ticks in clients:
        replays.append(replay(events, ticks, scores[at : at + len(ticks)], burst, refill))
        at += len(ticks)
    results = [None] * len(replays)
    answers = {n: None for n in range(len(replays))}
    while answers:
        asked = {}
        for n, answer in answers.items():
            try:
                asked[n] = replays[n].send(answer)
            except StopIteration as end:
                results[n] = end.value
        answers = dict(zip(asked, score(list(asked.values())))) if asked else {}
    return results

def real_visitors(parts, known_parts):
    known = {address for part in known_parts for address in library_log.people(part)}
    for part in parts:
        for address, events in library_log.people(part).items():
            if address not in known:
                yield "real library visitor", events


def generated(kinds, seed):
    for kind, requests in traffic.clients(kinds, CLIENTS_PER_KIND, SECONDS, seed):
        yield kind, [Event(*request) for request in requests]


def measure(clients, forest, burst, refill):
    def by_rules(windows):
        return np.array([rule_score(values, samples) for values, samples in windows])

    def by_model(windows):
        return forest.score([values for values, _ in windows])

    ways = {
        "bucket": lambda windows: np.zeros(len(windows)),
        "rules": by_rules,
        "model": by_model,
        "both": lambda windows: np.maximum(by_rules(windows), by_model(windows)),
    }
    kinds, everyone = zip(*((kind, (events, list(evaluations(events)))) for kind, events in clients))
    windows = [(values, samples) for _, ticks in everyone for _, values, samples in ticks]
    measured = defaultdict(list)
    results = {way: replay_all(everyone, score(windows), score, burst, refill) for way, score in ways.items()}
    for n, (kind, (events, _)) in enumerate(zip(kinds, everyone)):
        client = {"requests": len(events), "start": events[0].t}
        measured[kind].append(client | {way: results[way][n] for way in ways})
    return measured

def percent(part, whole):
    return round(100 * part / whole, 2)


def summarise(clients):
    requests = sum(c["requests"] for c in clients)
    row = {"clients": len(clients), "requests": requests}
    for way in WAYS:
        results = [c[way] for c in clients]
        acted = [
            min(t for t in (r["slowed_at"], r["blocked_at"]) if t is not None) - c["start"]
            for c, r in zip(clients, results)
            if r["slowed_at"] is not None or r["blocked_at"] is not None
        ]
        row[way] = {
            "requests_refused_percent": percent(sum(r["refused"] for r in results), requests),
            "clients_with_a_refusal": sum(r["refused"] > 0 for r in results),
            "clients_slowed_or_blocked": len(acted),
            "clients_blocked": sum(r["blocked_at"] is not None for r in results),
            "median_seconds_to_first_action": round(float(np.median(acted)), 1) if acted else None,
        }
    return row


def overall(attackers, visitors, way):
    """Per client, with a refused request as the alarm. The visitors are the real ones."""
    caught = sum(c[way]["refused"] > 0 for c in attackers)
    false_alarms = sum(c[way]["refused"] > 0 for c in visitors)
    labels = [1] * len(attackers) + [0] * len(visitors)
    numbers = {
        "attackers_with_refusals": caught,
        "visitors_with_refusals": false_alarms,
        "recall_percent": percent(caught, len(attackers)),
        "precision_percent": percent(caught, caught + false_alarms) if caught + false_alarms else None,
    }
    if way != "bucket":
        scores = [c[way]["highest_score"] for c in attackers + visitors]
        numbers["roc_auc_of_highest_score"] = round(float(roc_auc_score(labels, scores)), 3)
    return numbers


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dev", action="store_true", help="use the data for choosing rules and limits")
    parser.add_argument("--burst", type=float, default=BURST)
    parser.add_argument("--refill", type=float, default=REFILL)
    args = parser.parse_args()

    if args.dev:
        real, seed = real_visitors(["calibrate"], ["train"]), "development"
    else:
        real, seed = real_visitors(["test-a", "test-b"], ["train", "calibrate"]), "final test"
    forest = Forest.load()
    harmless = measure([*real, *generated(traffic.HARMLESS, seed)], forest, args.burst, args.refill)
    attacks = measure(generated(traffic.ATTACKS, seed), forest, args.burst, args.refill)

    visitors = harmless["real library visitor"]
    attackers = [client for kind in attacks.values() for client in kind]
    report = {
        "measured": date.today().isoformat(),
        "script": "python -m ml_engine.evaluate",
        "burst": args.burst,
        "refill_per_second": args.refill,
        "seconds_per_generated_client": SECONDS,
        "attackers": len(attackers),
        "real_visitors": len(visitors),
        "overall": {way: overall(attackers, visitors, way) for way in WAYS},
        "harmless": {kind: summarise(clients) for kind, clients in harmless.items()},
        "attacks": {kind: summarise(clients) for kind, clients in attacks.items()},
    }
    if not args.dev:
        REPORT.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    for way in WAYS:
        print(f"{way:8}", report["overall"][way])
    print(f"\n{'refused requests in %, clients hit':36}" + "".join(f"{way:>16}" for way in WAYS))
    for kind, row in {**report["harmless"], **report["attacks"]}.items():
        cells = (f"{row[w]['requests_refused_percent']:.2f} {row[w]['clients_with_a_refusal']:4}" for w in WAYS)
        print(f"{kind:26}{row['clients']:10}" + "".join(f"{cell:>16}" for cell in cells))


if __name__ == "__main__":
    main()
