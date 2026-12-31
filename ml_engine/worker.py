"""Model worker. The proxy asks it twice a second.

    python -m ml_engine.worker [--host 127.0.0.1] [--port 5001]

POST /score  {"features": [[eight numbers], ...]}  gives  {"scores": [...]} in the same order.
GET /health
"""

import argparse
import json
import math
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from ml_engine.forest import Forest

MAX_BODY = 4 * 1024 * 1024


class Worker(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30
    # Header and body are two writes. Otherwise the second one waits up to 40 ms for an ACK.
    disable_nagle_algorithm = True

    def do_GET(self):
        if self.path == "/health":
            self.answer(200, {"status": "healthy", "trees": len(self.server.forest.trees)})
        else:
            self.answer(404, {"error": "not found"})

    def do_POST(self):
        length = self.headers.get("Content-Length", "")
        if not length.isdecimal() or int(length) > MAX_BODY:
            self.close_connection = True
            return self.answer(413, {"error": "a Content-Length up to 4 MB is needed"})
        body = self.rfile.read(int(length))
        if self.path != "/score":
            return self.answer(404, {"error": "not found"})
        try:
            rows = read_features(body)
        except ValueError as error:
            return self.answer(400, {"error": str(error)})
        self.answer(200, {"scores": self.server.forest.score(rows).tolist() if rows else []})

    def answer(self, status, content):
        body = json.dumps(content).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def read_features(body):
    question = json.loads(body)
    rows = question.get("features") if isinstance(question, dict) else None
    if not isinstance(rows, list):
        raise ValueError("features is missing")
    for row in rows:
        if not isinstance(row, list) or len(row) != 8 or not all(is_measure(value) for value in row):
            raise ValueError("every row needs eight numbers from 0 up")
    return rows


def is_measure(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def serve(host, port):
    server = ThreadingHTTPServer((host, port), Worker)
    server.forest = Forest.load()
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Model worker of IntelliShield")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5001)
    options = parser.parse_args()
    try:
        serve(options.host, options.port).serve_forever()
    except KeyboardInterrupt:
        pass
