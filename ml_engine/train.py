"""Trains the Isolation Forest on harmless traffic and writes dashboard/data/forest.json.

    python -m ml_engine.train

Half of the training windows come from real library visitors, half from generated shop visitors,
because the library log has almost no POST requests. No attack is used, neither for the training
nor for the calibration.
"""

import json
import random

import numpy as np
from sklearn.ensemble import IsolationForest

from ml_engine import library_log, traffic
from ml_engine.features import Event, evaluations
from ml_engine.forest import CALIBRATION, MODEL_FILE, Forest, export, prepare

SCORE_CASES = MODEL_FILE.parents[2] / "tests" / "fixtures" / "score_cases.json"
SEED = 20261231
WINDOWS_PER_SOURCE = 4000


def windows(clients, every):
    return [values for events in clients for _, values, _ in evaluations(events, every)]


def harmless_windows(part, count, seed):
    """`count` real and `count` generated windows, one per five seconds of a client."""
    rng = random.Random(seed)
    real = windows(library_log.people(part).values(), every=5.0)
    made = windows(
        (
            [Event(*request) for request in requests]
            for _, requests in traffic.clients(traffic.HARMLESS, 250, 60, seed)
        ),
        every=5.0,
    )
    print(f"{part}: {len(real)} real and {len(made)} generated windows, {count} of each are used")
    return rng.sample(real, count) + rng.sample(made, count)


def attack_clients():
    for _, requests in traffic.clients(traffic.ATTACKS, 2, 10, SEED):
        yield [Event(*request) for request in requests]


def main():
    train = harmless_windows("train", WINDOWS_PER_SOURCE, SEED)
    calibrate = harmless_windows("calibrate", WINDOWS_PER_SOURCE, SEED + 1)

    fitted = IsolationForest(n_estimators=100, max_samples=256, random_state=SEED).fit(prepare(train))
    data = export(fitted)
    anomaly = Forest(data).anomaly(calibrate)
    data["calibration"] = [
        {"share_of_harmless_windows": share, "anomaly": round(float(np.quantile(anomaly, share)), 5), "score": score}
        for share, score in CALIBRATION
    ]
    data["training"] = {
        "real_windows": WINDOWS_PER_SOURCE,
        "generated_windows": WINDOWS_PER_SOURCE,
        "source": "https://doi.org/10.5281/zenodo.3477932",
        "seed": SEED,
    }
    MODEL_FILE.parent.mkdir(parents=True, exist_ok=True)
    MODEL_FILE.write_text(json.dumps(data, separators=(",", ":")) + "\n", encoding="utf-8")
    # The browser version of the model is tested against these.
    cases = random.Random(SEED).sample(calibrate, 60) + windows(attack_clients(), every=2.0)[:60]
    scores = Forest(data).score(cases)
    rows = [json.dumps({"features": list(row), "score": float(score)}) for row, score in zip(cases, scores)]
    SCORE_CASES.write_text("[\n" + ",\n".join(rows) + "\n]\n", encoding="utf-8")
    print(f"{MODEL_FILE.name}: {MODEL_FILE.stat().st_size / 1024:.0f} KB, calibration {data['calibration']}")


if __name__ == "__main__":
    main()
