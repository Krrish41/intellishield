"""Starts generated traffic when the dashboard asks for it.

    python -m simulator.server [--host 127.0.0.1] [--port 5002] [--proxy 127.0.0.1:8080]

POST /simulate {"kind": "flood"} starts one client for 15 seconds, {"kind": "stop"} ends all.
It sends only to the proxy it was started with.
"""

import argparse
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from simulator.replay import KINDS, address, send_kind

SECONDS = 15
MAX_RUNNING = 12


class Simulator(ThreadingHTTPServer):
    def __init__(self, listen, proxy):
        super().__init__(listen, Handler)
        self.proxy = proxy
        self.lock = threading.Lock()
        self.running = set()
        self.started = 0
        self.stop = threading.Event()

    def start(self, kind):
        """The address of the new client, or None if too many are running."""
        with self.lock:
            if len(self.running) >= MAX_RUNNING:
                return None
            self.started += 1
            number = self.started
            self.running.add(number)
        threading.Thread(target=self.run, args=(kind, number, self.stop), daemon=True).start()
        return address(kind, number)

    def run(self, kind, number, stop):
        try:
            send_kind(*self.proxy, kind, SECONDS, number=number, stop=stop)
        finally:
            with self.lock:
                self.running.discard(number)

    def stop_all(self):
        with self.lock:
            self.stop.set()
            self.stop = threading.Event()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30
    # Header and body are two writes. Otherwise the second one waits up to 40 ms for an ACK.
    disable_nagle_algorithm = True

    def do_POST(self):
        length = self.headers.get("Content-Length", "")
        if not length.isdecimal() or int(length) > 1000:
            self.close_connection = True
            return self.answer(413, {"error": "a Content-Length up to 1000 bytes is needed"})
        body = self.rfile.read(int(length))
        if self.path != "/simulate":
            return self.answer(404, {"error": "not found"})
        try:
            kind = json.loads(body)["kind"]
        except (ValueError, KeyError, TypeError):
            kind = None
        if kind == "stop":
            self.server.stop_all()
            return self.answer(200, {"status": "stopped"})
        if not isinstance(kind, str) or kind not in KINDS:
            return self.answer(400, {"error": f"kind is one of: {', '.join(KINDS)}, stop"})
        client = self.server.start(kind)
        if client is None:
            return self.answer(429, {"error": f"{MAX_RUNNING} clients are running already"})
        self.answer(202, {"kind": kind, "client": client, "seconds": SECONDS})

    def answer(self, status, content):
        body = json.dumps(content).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def host_and_port(text):
    host, port = text.rsplit(":", 1)
    return host, int(port)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Traffic simulator of IntelliShield")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5002)
    parser.add_argument("--proxy", type=host_and_port, default="127.0.0.1:8080", help="host:port")
    options = parser.parse_args()
    try:
        Simulator((options.host, options.port), options.proxy).serve_forever()
    except KeyboardInterrupt:
        pass
