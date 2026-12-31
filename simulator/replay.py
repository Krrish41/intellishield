"""Sends the generated clients from ml_engine/traffic.py through a running proxy.

Each client has its own address in X-Forwarded-For. The proxy believes that header only because
it was started with --trusted-proxy for the machine this runs on.
"""

import http.client
import json
import random
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import NamedTuple

from ml_engine import traffic
from mock_backend.server import PASSWORD

KINDS = {**traffic.HARMLESS, **traffic.ATTACKS}
CONNECTIONS_PER_CLIENT = 16
# RFC 5737 keeps these addresses for examples. Nobody on the internet has them.
HARMLESS_NET = "198.51.100."
ATTACK_NET = "203.0.113."


class Answer(NamedTuple):
    t: float
    status: int
    milliseconds: float


def address(kind, number):
    net, kinds = (HARMLESS_NET, traffic.HARMLESS) if kind in traffic.HARMLESS else (ATTACK_NET, traffic.ATTACKS)
    return f"{net}{10 + 10 * list(kinds).index(kind) + number % 10}"


def body_of(request):
    """JSON of the wanted length. Spaces at the end are valid."""
    if request.method != "POST":
        return None
    password = PASSWORD if request.status == 200 else "123456"
    return json.dumps({"user": "visitor", "password": password}).ljust(request.body).encode()


def send_client(host, port, client, requests, stop=None):
    """Sends one client's requests at their times and returns the answers. Status 0 means no answer."""
    local = threading.local()
    answers = []
    start = time.perf_counter()

    def send(request):
        begin = time.perf_counter()
        headers = {
            "User-Agent": request.ua,
            "X-Forwarded-For": client,
            "Content-Type": "application/json",
        }
        if not hasattr(local, "connection"):
            local.connection = http.client.HTTPConnection(host, port, timeout=5)
        status = 0
        # The proxy may close a connection that was idle. Like a browser, try once more on a new one.
        for _ in range(1 if local.connection.sock is None else 2):
            try:
                local.connection.request(request.method, request.path, body_of(request), headers)
                answer = local.connection.getresponse()
                answer.read()
                status = answer.status
                break
            except (OSError, http.client.HTTPException):
                local.connection.close()
        end = time.perf_counter()
        answers.append(Answer(begin - start, status, (end - begin) * 1000))

    with ThreadPoolExecutor(CONNECTIONS_PER_CLIENT) as pool:
        for request in requests:
            wait = start + request.t - time.perf_counter()
            if stop is not None and stop.wait(max(0.0, wait)):
                break
            if stop is None and wait > 0:
                time.sleep(wait)
            pool.submit(send, request)
    return sorted(answers)


def send_kind(host, port, kind, seconds, seed=None, number=0, stop=None):
    requests = KINDS[kind](random.Random(seed), seconds)
    return send_client(host, port, address(kind, number), requests, stop)
