# IntelliShield

IntelliShield is a reverse proxy that watches how each web client behaves, slows down those that act like bots, and blocks floods and password guessing. The proxy is written in Rust. An Isolation Forest runs beside it in Python.

It is a university project about one question: how much can a proxy tell from behaviour alone, without reading what is inside the requests, and what does that cost in speed? The answers below are measured, and the scripts that measured them are in this repo.

**Try it:** [krrish41.github.io/intellishield](https://krrish41.github.io/intellishield/). The public page has no server behind it, so its console runs on sample data in your browser, with the same rules and the same model. Started on your computer, the console shows real requests.

![Start page: red lights bounce off a glass shield, yellow ones pass through to lit windows](docs/images/start-page.jpg)

The start page is a simulation. Every light is one request, a lever sets the strength of the attack, and you can send requests yourself until you are blocked. This is the console:

![Console with two blocked clients, one slowed down and two normal ones](docs/images/console.png)

## Start it

You need Docker.

```bash
git clone https://github.com/Krrish41/intellishield.git
cd intellishield
docker compose up --build
```

This starts the proxy, a small demo shop behind it, the model worker and a traffic simulator. The first build takes a few minutes, because it compiles the proxy.

- The shop, through the proxy: <http://localhost:8080/api/v1/products>
- The console: <http://localhost:8081/dashboard/>

Press "Flood" in the console and watch the client get blocked, or send one client of every kind from the command line:

```bash
docker compose exec simulator python -m simulator.demo --proxy proxy:8080
```

```text
client                              requests   reached    slowed   blocked        no   seconds
visitor               198.51.100.10        10        10         0         0         0         -
office                198.51.100.20       628       628         0         0         0         -
poller                198.51.100.30         5         5         0         0         0         -
flood                 203.0.113.10      4615       229       108      4278         0      1.03
scraper               203.0.113.20        66        34        32         0         0      3.62
careful scraper       203.0.113.30        85        85         0         0         0         -
password guesser      203.0.113.40       148        10         1       137         0      1.33
slow password guesser 203.0.113.50        15        15         0         0         0         -
path prober           203.0.113.60       215        31       184         0         0      2.15
```

"No" counts requests without any answer, "seconds" is the time until the first refusal.

Without Docker you need Rust and Python (tested with 3.13):

```bash
pip install -r requirements.txt
cargo build --release --manifest-path proxy/Cargo.toml
python run.py
```

To protect a server of your own, read [docs/deployment.md](docs/deployment.md).

## How it decides

![How a request passes through the proxy](dashboard/images/architecture.svg)

Every client address has a token bucket: 200 requests at once, then 50 per second. Twice a second the proxy turns the last five seconds of each client into eight numbers: request rate, how regular the pauses are, variety of the paths, variance of the body sizes, share of GET, share of POST, share of 4xx answers, and user agents per request. Two judges give a score from 0 to 1, and the higher one counts:

- **Four fixed rules** for floods, failed logins, probing for files, and requests on an exact timer.
- **The Isolation Forest**, trained only on harmless traffic. It never saw an attack. It can slow a client down, but not block it.

From a score of 0.65 the bucket shrinks fast, and the client gets error 429 when it is empty. From 0.85, twice in a row, the client gets error 403 for 30 seconds. No request ever waits for the model, and if the model worker is down, the rules go on alone.

## What else it does

- Cuts off clients that send their request head or body very slowly, and limits connections per address
- Refuses requests with two lengths, folded headers, zero bytes or no host, which are used to smuggle a second request past a proxy
- Limits the size of heads and bodies, and the time a server may take to answer
- Believes `X-Forwarded-For` only from proxies you name, so nobody can invent a new address to escape a block
- Never counts its own refusals or the server's 5xx errors against a client
- Keeps at most 100,000 clients in memory, so a flood of addresses can't fill it up
- Finishes open requests when it is stopped
- Serves the console on a second port that is only open to your own computer and refuses requests from other websites
- Shows for each client the eight numbers, the score, the reason and the time left of a block
- Lets you try the model with sliders on the "Score" page

## Results

### Who gets refused

| Clients | Number | Requests refused |
| :--- | ---: | ---: |
| Library visitors (real) | 1,576 | 0.0% |
| Shop visitors | 300 | 0.0% |
| Offices, 15 to 40 people behind one address | 300 | 0.0% |
| Apps that ask for news on a timer | 300 | 0.0% |
| Floods, 50 to 300 requests per second | 300 | 95.5% |
| Scrapers on a fixed timer | 300 | 80.9% |
| Careful scrapers with random pauses | 300 | 0.0% |
| Password guessers, 2 to 10 tries per second | 300 | 91.8% |
| Slow password guessers, one try every 1 to 3 seconds | 300 | 0.0% |
| Clients that look for forgotten files | 300 | 76.6% |

The first row is real: visitors from the [public log of a university library](https://doi.org/10.5281/zenodo.3477932) (Lagopoulos and Tsoumakas, CC BY 4.0), on days the model was not trained on. All other clients are generated by [`ml_engine/traffic.py`](ml_engine/traffic.py), so real attackers may do better.

- 1,179 of the 1,800 attackers (65.5%) had at least one request refused, and none of the 1,576 real visitors. 9 real visitors got a smaller limit but stayed under it.
- A plain rate limit with the same numbers catches 16.2% of the attackers, only floods.
- The rules do the work. The model refused nobody whom the rules had missed. It only ranks clients better: the area under the ROC curve is 0.87 with it and 0.83 without.

Measured on 31 December 2026 with `python -m ml_engine.evaluate`, all numbers in [`detection.json`](dashboard/data/detection.json).

### What it costs

| | Requests per second at full load | One request at a time, median (ms) |
| :--- | ---: | ---: |
| Without a proxy | 144,063 (115,745 to 162,700) | 0.09 (0.05 to 0.12) |
| NGINX | 57,029 (56,520 to 63,739) | 0.15 (0.11 to 0.33) |
| IntelliShield | 42,012 (29,655 to 43,213) | 0.15 (0.13 to 0.30) |

One request at a time takes 0.06 ms longer, about the same as with NGINX. At full load IntelliShield passes 74% of what NGINX passes on the same two CPUs. NGINX only forwards here, while IntelliShield also counts, scores and limits 10,000 clients.

What it is for: while one address floods the demo shop, 20 other visitors wait this long for an answer.

| | Visitors wait, median (ms) | Slowest 1% (ms) |
| :--- | ---: | ---: |
| No flood, no proxy | 0.5 (0.4 to 0.7) | 1.6 (0.8 to 12.7) |
| Flood, no proxy | 8.6 (7.6 to 12.5) | 47.5 (32.9 to 83.7) |
| Flood, with IntelliShield | 0.7 (0.5 to 3.1) | 5.7 (3.1 to 41.9) |

Measured on 31 December 2026 with `python benchmark/measure.py` on a laptop with Intel Core i7-12700H, everything in containers: median of 5 rounds, in brackets the lowest and highest. The script saves nothing if the rounds without a proxy differ by more than a factor of two, because then something else was using the computer. All numbers are in [`benchmark.json`](dashboard/data/benchmark.json).

## Limits

- No HTTPS, HTTP/2 or WebSocket. Something in front of it has to end HTTPS.
- It doesn't look into request bodies, so it finds no SQL injection and no malware.
- Careful scrapers and slow password guessers get through, see the table.
- It tells clients apart by address. An attack from thousands of addresses that each send little stays under the limits.
- Counters and blocks are in memory. A restart forgets them, and two proxies don't share them.
- It has never run on the open internet, only on my own computer against my own test traffic.

## Tests

```bash
cargo test --manifest-path proxy/Cargo.toml    # rules, limits, and attacks over real sockets
pip install -r requirements-training.txt
python -m unittest discover -s tests           # model, evaluation, Python services
node --test                                    # the browser version of rules and model, and the start page
```

The three languages share test cases in `tests/fixtures`, so rules and scores can't drift apart. To repeat the results: `python -m ml_engine.train`, `python -m ml_engine.evaluate` (downloads 280 MB of the library log) and `python benchmark/measure.py`.

## Author

**Krrish Ranjan**, School of Computer Science and Engineering, VIT Vellore ([krrish41@gmail.com](mailto:krrish41@gmail.com))

[MIT License](LICENSE). The font Archivo in `dashboard/fonts` has its own license, the [SIL Open Font License](dashboard/fonts/OFL.txt).
