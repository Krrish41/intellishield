"""Generated clients for the shop API in mock_backend/server.py.

Nothing here was recorded from real people or real attacks. Each function returns what one
address sends in `seconds`: a list of Request, sorted by time. The simulator sends the same lists
over HTTP, and the evaluation turns them into features.
"""

import random
from typing import NamedTuple

PRODUCTS = 104
BROWSERS = [
    f"Mozilla/5.0 ({system}) {engine}"
    for system in (
        "Windows NT 10.0; Win64; x64",
        "Macintosh; Intel Mac OS X 10_15_7",
        "X11; Linux x86_64",
        "Linux; Android 14; Pixel 8",
        "iPhone; CPU iPhone OS 17_5 like Mac OS X",
    )
    for engine in ("Chrome/128.0 Safari/537.36", "Firefox/129.0", "Version/17.5 Safari/605.1.15")
]


class Request(NamedTuple):
    t: float
    method: str
    path: str
    ua: str
    body: int
    status: int


def visitor(rng, seconds, start=None):
    """Someone who shops: a page needs several calls at once, then comes time to read."""
    ua = rng.choice(BROWSERS)
    t = rng.uniform(0, 3) if start is None else start
    requests = []

    def call(method, path, body=0, status=200):
        nonlocal t
        requests.append(Request(t, method, path, ua, body, status))
        t += rng.uniform(0.01, 0.12)

    if rng.random() < 0.4:
        for _ in range(rng.choice([0, 0, 0, 1, 2])):
            call("POST", "/api/v1/auth/login", rng.randint(45, 80), 401)
            t += rng.uniform(2, 6)
        call("POST", "/api/v1/auth/login", rng.randint(45, 80))
        call("GET", "/api/v1/user/profile")
    while t < seconds:
        page = rng.random()
        if page < 0.45:
            call("GET", f"/api/v1/products?page={rng.randint(1, 9)}")
            for _ in range(rng.randint(2, 12)):
                call("GET", f"/api/v1/products/{rng.randint(101, PRODUCTS)}")
        elif page < 0.85:
            call("GET", f"/api/v1/products/{rng.randint(101, PRODUCTS)}")
            call("GET", "/api/v1/user/profile")
        else:
            call("GET", "/api/v1/user/profile")
            call("POST", "/api/v1/checkout", rng.randint(80, 600))
        t += rng.lognormvariate(1.2, 0.8)
    return [r for r in requests if r.t < seconds]


def office(rng, seconds):
    """15 to 40 visitors behind one address."""
    everyone = [visitor(rng, seconds) for _ in range(rng.randint(15, 40))]
    return sorted(request for one in everyone for request in one)


def poller(rng, seconds):
    """A harmless app that asks for news on a fixed timer."""
    every = rng.uniform(1, 5)
    ua = rng.choice(["ShopApp/3.2 (Android 14)", "ShopApp/3.2 (iOS 17.5)"])
    return _timer(rng, seconds, every, 0.02, lambda _: ("GET", "/api/v1/user/profile", 0, 200), ua)


def flood(rng, seconds):
    ua = rng.choice(BROWSERS)
    rate = rng.uniform(50, 300)
    t = 0.0
    requests = []
    while t < seconds:
        requests.append(Request(t, "GET", "/api/v1/products", ua, 0, 200))
        t += rng.expovariate(rate)
    return requests


def scraper(rng, seconds):
    """Walks through the shop on a timer of 2.5 to 10 requests per second."""
    every = rng.uniform(0.1, 0.4)
    return _timer(rng, seconds, every, 0.05, _product_page, "python-requests/2.32")


def careful_scraper(rng, seconds):
    """Random pauses and a browser name, 1.5 to 5 requests per second."""
    every = rng.uniform(0.2, 0.65)
    return _timer(rng, seconds, every, 0.8, _product_page, rng.choice(BROWSERS))


def password_guesser(rng, seconds):
    every = rng.uniform(0.1, 0.5)
    return _timer(rng, seconds, every, 0.3, _guess(rng), "python-requests/2.32")


def slow_password_guesser(rng, seconds):
    """Less than one try per second."""
    every = rng.uniform(1.2, 3)
    return _timer(rng, seconds, every, 0.5, _guess(rng), rng.choice(BROWSERS))


def path_prober(rng, seconds):
    """Looks for forgotten files."""
    every = rng.uniform(0.05, 0.3)
    names = ["admin", "backup", ".git/config", "wp-login.php", "old", "test", "config.php", "db.sql"]
    return _timer(
        rng,
        seconds,
        every,
        0.4,
        lambda n: ("GET", f"/{rng.choice(names)}?{n}", 0, 404),
        rng.choice(["Mozilla/5.0 (compatible)", *BROWSERS]),
    )


def _product_page(n):
    return "GET", f"/api/v1/products/{101 + n % (PRODUCTS - 100)}?page={n}", 0, 200


def _guess(rng):
    return lambda _: ("POST", "/api/v1/auth/login", rng.randint(45, 80), 401)


def _timer(rng, seconds, every, jitter, request, ua):
    t = rng.uniform(0, every)
    requests = []
    while t < seconds:
        method, path, body, status = request(len(requests))
        requests.append(Request(t, method, path, ua, body, status))
        t += every * rng.uniform(1 - jitter, 1 + jitter)
    return requests


HARMLESS = {"visitor": visitor, "office": office, "poller": poller}
ATTACKS = {
    "flood": flood,
    "scraper": scraper,
    "careful scraper": careful_scraper,
    "password guesser": password_guesser,
    "slow password guesser": slow_password_guesser,
    "path prober": path_prober,
}


def clients(kinds, count, seconds, seed):
    """`count` clients of each kind, as (kind, requests)."""
    for kind, make in kinds.items():
        rng = random.Random(f"{seed}/{kind}")
        for _ in range(count):
            requests = make(rng, seconds)
            if requests:
                yield kind, requests
