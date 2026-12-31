import json
import random
import unittest
from pathlib import Path

import numpy as np
from sklearn.ensemble import IsolationForest

from ml_engine import traffic
from ml_engine.evaluate import bucket_share, measure
from ml_engine.features import Event, features, rule_score
from ml_engine.forest import HIGHEST_SCORE, Forest, export, prepare

FIXTURES = Path(__file__).parent / "fixtures"


class Features(unittest.TestCase):
    def test_shared_cases_give_the_expected_features_and_rules(self):
        cases = json.loads((FIXTURES / "feature_cases.json").read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(cases), 6)
        for case in cases:
            with self.subTest(case["name"]):
                events = [Event(**event) for event in case["events"]]
                values = features(events)
                np.testing.assert_allclose(values, case["features"], atol=1e-6)
                self.assertEqual(rule_score(values, len(events)), case["rule_score"])

    def test_random_query_does_not_hide_a_flood(self):
        events = [Event(i * 0.02 + 0.005 * (i % 3), "GET", f"/shop?x={i}", "A", 0, 200) for i in range(240)]
        self.assertEqual(rule_score(features(events), len(events)), 0.95)


class ExportedForest(unittest.TestCase):
    def test_scores_are_those_of_scikit_learn(self):
        rng = np.random.default_rng(1)
        rows = rng.random((600, 8)) * [50, 3, 5, 900, 1, 1, 1, 1]
        fitted = IsolationForest(n_estimators=20, max_samples=128, random_state=1).fit(prepare(rows))
        ours = Forest(export(fitted)).anomaly(rows)
        np.testing.assert_allclose(ours, -fitted.score_samples(prepare(rows)), atol=1e-3)

    def test_shared_scores_belong_to_the_published_model(self):
        cases = json.loads((FIXTURES / "score_cases.json").read_text(encoding="utf-8"))
        np.testing.assert_allclose(Forest.load().score([c["features"] for c in cases]), [c["score"] for c in cases], atol=1e-6)

    def test_model_alone_can_never_block(self):
        rng = np.random.default_rng(2)
        rows = rng.random((2000, 8)) * [2000, 50, 12, 1e9, 1, 1, 1, 1]
        self.assertLessEqual(Forest.load().score(rows).max(), HIGHEST_SCORE)


class Mitigation(unittest.TestCase):
    def test_share_of_the_bucket(self):
        self.assertEqual(bucket_share(0.64), 1)
        self.assertAlmostEqual(bucket_share(0.75), 0.25)
        self.assertEqual(bucket_share(0.85), 0.01)

    def test_replay_stops_a_flood_and_leaves_visitors_alone(self):
        clients = [
            (kind, [Event(*request) for request in make(random.Random(5), 20)])
            for kind, make in {"visitor": traffic.visitor, "office": traffic.office, "flood": traffic.flood}.items()
        ]
        result = measure(clients, Forest.load(), burst=200, refill=50)
        self.assertEqual(result["visitor"][0]["both"]["refused"], 0)
        self.assertEqual(result["office"][0]["both"]["refused"], 0)
        flood = result["flood"][0]
        self.assertGreater(flood["both"]["refused"], 0.8 * flood["requests"])
        self.assertIsNotNone(flood["both"]["blocked_at"])

    def test_prober_stays_slowed_down_although_refusals_carry_no_404(self):
        requests = [Event(i * 0.08 + 0.03 * (i % 2), "GET", f"/{i}", "A", 0, 404) for i in range(250)]
        client = measure([("prober", requests)], Forest.load(), burst=200, refill=50)["prober"][0]
        self.assertGreater(client["rules"]["refused"], 150)


class Traffic(unittest.TestCase):
    def test_same_seed_gives_the_same_clients(self):
        self.assertEqual(
            list(traffic.clients(traffic.ATTACKS, 2, 5, "x")), list(traffic.clients(traffic.ATTACKS, 2, 5, "x"))
        )

    def test_requests_are_sorted_and_within_the_time(self):
        for kind, requests in traffic.clients({**traffic.HARMLESS, **traffic.ATTACKS}, 5, 10, "y"):
            times = [request.t for request in requests]
            self.assertEqual(times, sorted(times), kind)
            self.assertTrue(all(0 <= t < 10 for t in times), kind)


if __name__ == "__main__":
    unittest.main()
