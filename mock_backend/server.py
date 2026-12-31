"""A small shop API that stands behind the proxy in the demo. All data in it is invented.

    python -m mock_backend.server [--host 127.0.0.1] [--port 3000]
"""

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

PRODUCTS = {
    101: {"id": 101, "name": "Desk lamp", "price": 34.5},
    102: {"id": 102, "name": "Notebook, squared", "price": 4.2},
    103: {"id": 103, "name": "Water bottle 0.7 l", "price": 18.0},
    104: {"id": 104, "name": "Bicycle bell", "price": 9.9},
}
PASSWORD = "open-sesame"
MAX_BODY = 64 * 1024


class Shop(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30
    # Header and body are two writes. Otherwise the second one waits up to 40 ms for an ACK.
    disable_nagle_algorithm = True

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/api/v1/products":
            self.answer(200, {"products": list(PRODUCTS.values())})
        elif path.startswith("/api/v1/products/"):
            number = path.rsplit("/", 1)[1]
            product = PRODUCTS.get(int(number)) if number.isdecimal() else None
            self.answer(200 if product else 404, product or {"error": "no such product"})
        elif path == "/api/v1/user/profile":
            self.answer(200, {"user": "visitor", "email": "visitor@example.com"})
        elif path == "/health":
            self.answer(200, {"status": "healthy"})
        else:
            self.answer(404, {"error": "not found"})

    def do_POST(self):
        length = self.headers.get("Content-Length", "")
        if not length.isdecimal() or int(length) > MAX_BODY:
            self.close_connection = True
            return self.answer(413, {"error": "a Content-Length up to 64 KB is needed"})
        body = self.rfile.read(int(length))
        try:
            data = json.loads(body)
        except ValueError:
            return self.answer(400, {"error": "the body is not JSON"})

        if self.path == "/api/v1/auth/login":
            known = isinstance(data, dict) and data.get("password") == PASSWORD
            self.answer(200 if known else 401, {"login": "accepted" if known else "refused"})
        elif self.path == "/api/v1/checkout":
            self.answer(200, {"order": "confirmed"})
        else:
            self.answer(404, {"error": "not found"})

    def answer(self, status, content):
        body = json.dumps(content).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class Server(ThreadingHTTPServer):
    request_queue_size = 128


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Demo shop behind IntelliShield")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=3000)
    options = parser.parse_args()
    try:
        Server((options.host, options.port), Shop).serve_forever()
    except KeyboardInterrupt:
        pass
