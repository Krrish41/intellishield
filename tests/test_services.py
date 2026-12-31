import http.client
import json
import threading
import time
import unittest

from ml_engine import worker
from ml_engine.traffic import Request
from mock_backend.server import Server, Shop
from simulator.replay import body_of, send_client
from simulator.server import MAX_RUNNING, Simulator

NORMAL = [0.6, 0.9, 1.5, 0, 1, 0, 0, 0.3]


def start(test, server):
    threading.Thread(target=server.serve_forever, daemon=True).start()
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return server.server_address[1]


def post(port, path, body, headers=None):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    connection.request("POST", path, body, headers or {})
    answer = connection.getresponse()
    content = json.loads(answer.read())
    connection.close()
    return answer.status, content


class Worker(unittest.TestCase):
    def setUp(self):
        self.port = start(self, worker.serve("127.0.0.1", 0))

    def score(self, content):
        return post(self.port, "/score", json.dumps(content))

    def test_scores_come_back_in_the_same_order(self):
        odd = [30, 0.01, 0, 0, 0, 1, 1, 0.01]
        status, answer = self.score({"features": [NORMAL, odd, NORMAL]})
        self.assertEqual(status, 200)
        first, second, third = answer["scores"]
        self.assertEqual(first, third)
        self.assertGreater(second, first)

    def test_no_clients_no_scores(self):
        self.assertEqual(self.score({"features": []}), (200, {"scores": []}))

    def test_wrong_questions_are_refused(self):
        for content in ({}, [], {"features": 3}, {"features": [[1, 2]]}, {"features": [[*NORMAL[:7], "x"]]},
                        {"features": [[*NORMAL[:7], float("nan")]]}, {"features": [[*NORMAL[:7], -1]]}):  # fmt: skip
            with self.subTest(content):
                self.assertEqual(self.score(content)[0], 400)
        self.assertEqual(post(self.port, "/score", "{")[0], 400)

    def test_huge_body_is_refused_before_it_is_read(self):
        status, _ = post(self.port, "/score", b"", {"Content-Length": str(worker.MAX_BODY + 1)})
        self.assertEqual(status, 413)


class Shopping(unittest.TestCase):
    """The simulator promises certain status codes. The shop has to give them."""

    def setUp(self):
        self.port = start(self, Server(("127.0.0.1", 0), Shop))

    def test_shop_answers_as_the_generated_requests_expect(self):
        requests = [
            Request(0.00, "POST", "/api/v1/auth/login", "A", 60, 401),
            Request(0.01, "POST", "/api/v1/auth/login", "A", 60, 200),
            Request(0.02, "POST", "/api/v1/checkout", "A", 300, 200),
            Request(0.03, "GET", "/api/v1/products?page=2", "A", 0, 200),
            Request(0.04, "GET", "/api/v1/products/104?page=2", "A", 0, 200),
            Request(0.05, "GET", "/api/v1/user/profile", "A", 0, 200),
            Request(0.06, "GET", "/db.sql?3", "A", 0, 404),
        ]
        answers = send_client("127.0.0.1", self.port, "198.51.100.1", requests)
        self.assertEqual([a.status for a in answers], [r.status for r in requests])

    def test_bodies_have_the_planned_length(self):
        for status in (200, 401):
            self.assertEqual(len(body_of(Request(0, "POST", "/", "A", 60, status))), 60)


class SimulatorControl(unittest.TestCase):
    def setUp(self):
        self.shop = start(self, Server(("127.0.0.1", 0), Shop))
        self.server = Simulator(("127.0.0.1", 0), ("127.0.0.1", self.shop))
        self.addCleanup(self.server.stop_all)
        self.port = start(self, self.server)

    def simulate(self, kind):
        return post(self.port, "/simulate", json.dumps({"kind": kind}))

    def test_only_known_kinds_start(self):
        self.assertEqual(self.simulate("poller")[0], 202)
        for kind in ("rm -rf", None, ["flood"], {}):
            self.assertEqual(self.simulate(kind)[0], 400)
        self.assertEqual(post(self.port, "/simulate", "[]")[0], 400)

    def test_number_of_clients_is_limited_and_stop_ends_them(self):
        codes = [self.simulate("poller")[0] for _ in range(MAX_RUNNING + 1)]
        self.assertEqual(codes, [202] * MAX_RUNNING + [429])
        self.assertEqual(self.simulate("stop")[0], 200)
        deadline = time.monotonic() + 6
        while self.server.running and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(self.server.running)


if __name__ == "__main__":
    unittest.main()
