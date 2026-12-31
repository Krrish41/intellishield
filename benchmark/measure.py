"""Measures what the proxy costs and what it saves. Needs Docker, takes about three minutes.

    docker compose build && python benchmark/measure.py

Everything runs in containers on this computer. The rounds take turns, so that a busy moment hits
all candidates. The result goes to dashboard/data/benchmark.json.
"""

import json
import statistics
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
RESULT = HERE.parent / "dashboard" / "data" / "benchmark.json"
ROUNDS = 5
TARGETS = {
    "direct": "http://upstream:8000",
    "intellishield": "http://intellishield:8080",
    "nginx": "http://nginx:8080",
}
ATTACKER = "203.0.113.7"


def docker(*arguments):
    command = ["docker", *arguments]
    done = subprocess.run(command, cwd=HERE, capture_output=True, text=True, encoding="utf-8")
    if done.returncode:
        sys.exit(f"{' '.join(command)}\n{done.stderr[-2000:]}")
    return done.stdout


def wrk(url, threads, connections, seconds, client=None, script="/clients.lua"):
    options = [f"-t{threads}", f"-c{connections}", f"-d{seconds}s", "-s", script, url]
    output = docker("exec", "intellishield-bench-load", "wrk", *options, *(["--", client] if client else []))
    return json.loads(output.strip().splitlines()[-1])


def spread(values):
    values = sorted(values)
    return {"median": round(statistics.median(values), 3), "lowest": round(values[0], 3), "highest": round(values[-1], 3)}


def overhead():
    full = {name: [] for name in TARGETS}
    single = {name: [] for name in TARGETS}
    for url in TARGETS.values():
        wrk(url, 2, 64, 1)
    for turn in range(ROUNDS):
        names = list(TARGETS)
        for name in names[turn % 3 :] + names[: turn % 3]:
            full[name].append(wrk(TARGETS[name], 2, 64, 3))
            single[name].append(wrk(TARGETS[name], 1, 1, 2))
    rows = {}
    for name in TARGETS:
        broken = sum(run["refused"] + run["failed"] for run in full[name] + single[name])
        if broken:
            sys.exit(f"{name}: {broken} requests were refused or failed, so the numbers would mean nothing")
        rows[name] = {
            "requests_per_second": spread([run["requests"] / run["seconds"] for run in full[name]]),
            "p99_ms_at_full_load": spread([run["p99_ms"] for run in full[name]]),
            "p50_ms_one_at_a_time": spread([run["p50_ms"] for run in single[name]]),
            "p99_ms_one_at_a_time": spread([run["p99_ms"] for run in single[name]]),
        }
    direct = rows["direct"]["requests_per_second"]
    if direct["highest"] > 2 * direct["lowest"]:
        sys.exit(f"Something else used the computer: without a proxy, the rounds went from {direct['lowest']:,.0f} to {direct['highest']:,.0f} requests per second. Nothing was saved, try again later")
    return rows


def visitor_during_flood():
    """Twenty visitors browse the demo shop while one address floods it."""
    direct, protected = "http://shop:3000", "http://intellishield-shop:8080"
    cases = {"no flood": (direct, False), "flood": (direct, True), "flood, with proxy": (protected, True)}
    runs = {name: [] for name in cases}
    with ThreadPoolExecutor(1) as pool:
        for _ in range(ROUNDS):
            for name, (url, flooded) in cases.items():
                flood = pool.submit(wrk, url, 1, 64, 8, ATTACKER) if flooded else None
                if flooded:
                    time.sleep(3)  # detection takes about a second and belongs to the live demo
                runs[name].append(wrk(url, 1, 20, 4, script="/visitors.lua"))
                if flood:
                    flood.result()
    rows = {}
    for name, results in runs.items():
        if any(run["refused"] + run["failed"] for run in results):
            sys.exit(f"{name}: visitors were refused or got no answer: {results}")
        seconds = sum(run["seconds"] for run in results)
        rows[name] = {
            "visitor_p50_ms": spread([run["p50_ms"] for run in results]),
            "visitor_p99_ms": spread([run["p99_ms"] for run in results]),
            "visitor_requests": sum(run["requests"] for run in results),
            "visitor_requests_per_second": round(sum(run["requests"] for run in results) / seconds, 1),
        }
    return rows


def processor():
    lines = docker("exec", "intellishield-bench-load", "cat", "/proc/cpuinfo").splitlines()
    return next(line.split(":", 1)[1].strip() for line in lines if line.startswith("model name"))


def main():
    docker("compose", "up", "-d", "--build")
    try:
        time.sleep(3)
        report = {
            "measured": date.today().isoformat(),
            "script": "python benchmark/measure.py",
            "computer": processor(),
            "system": docker("version", "--format", "{{.Server.Platform.Name}}, Linux {{.Server.KernelVersion}}").strip(),
            "setup": "Two CPUs each for the server, the proxy with its model worker, and the load. 64 connections at full load, answers of 42 bytes",
            "rounds": ROUNDS,
            "overhead": overhead(),
            "visitor_during_flood": visitor_during_flood(),
        }
    finally:
        docker("compose", "down")
    RESULT.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    json.dump(report, sys.stdout, indent=2)


if __name__ == "__main__":
    main()
