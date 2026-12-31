"""Real visitors: parts of the public server log of a university library.

Lagopoulos, A. and Tsoumakas, G. "Web robot detection - Server logs", Zenodo, 2019.
https://doi.org/10.5281/zenodo.3477932, licence CC BY 4.0. Addresses are masked by the authors.

The whole log has 3 GB, so four slices of 70 MB are fetched with range requests.
"""

import json
import random
import re
import time
import urllib.error
import urllib.request
from collections import defaultdict
from datetime import datetime
from pathlib import Path

from ml_engine.features import Event

URL = "https://zenodo.org/records/3477932/files/public_v2.json?download=1"
FILE_BYTES = 3_218_672_736
SLICE_BYTES = 70_000_000
# Where each slice starts in the log, which runs from 1 to 31 March 2018.
SLICES = {"train": 0.02, "calibrate": 0.30, "test-a": 0.55, "test-b": 0.80}
CACHE = Path(__file__).resolve().parent.parent / ".cache" / "library-log"

ROBOT = re.compile(
    r"bot|crawl|spider|slurp|scan|monitor|fetch|http|curl|wget|python|java/|perl|ruby|go-|"
    r"headless|phantom|preview|archive|feed|index|validator|check",
    re.IGNORECASE,
)


def download(name):
    path = CACHE / f"{name}.txt"
    if path.exists() and path.stat().st_size == SLICE_BYTES:
        return path
    CACHE.mkdir(parents=True, exist_ok=True)
    start = int(FILE_BYTES * SLICES[name])
    request = urllib.request.Request(URL, headers={"Range": f"bytes={start}-{start + SLICE_BYTES - 1}"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=120) as answer:
                path.write_bytes(answer.read())
            return path
        except urllib.error.HTTPError as error:
            if error.code != 429 or attempt == 3:
                raise
            time.sleep(60)


def people(name):
    """Events per address, only for addresses that look like people.

    An address counts as a person if every request names a browser, none names a robot, and
    robots.txt was never asked for. Robots that pretend to be browsers stay in, so the false
    alarm rate measured with these visitors is rather too high than too low.
    """
    by_address = defaultdict(list)
    robots = set()
    with download(name).open(encoding="utf-8", errors="replace") as log:
        next(log)  # the slice starts in the middle of a line
        for line in log:
            try:
                record = next(iter(json.loads("{" + line.strip().rstrip(",") + "}").values()))
                ua, path = record["useragent"], record["resource"]
                method, status = record["method"], int(record["response"])
            except (ValueError, KeyError):
                continue  # cut off at the end, or a connection that never sent a request
            address = record["ip"]
            if not ua.startswith("Mozilla/") or ROBOT.search(ua) or path.startswith("/robots.txt"):
                robots.add(address)
            second = datetime.fromisoformat(record["timestamp"]).timestamp()
            by_address[address].append(Event(second, method, path, ua, 0, status))
    return {
        address: spread_within_seconds(events, address)
        for address, events in by_address.items()
        if address not in robots
    }


def spread_within_seconds(events, seed):
    """The log only has whole seconds. Requests of one second are placed at random within it."""
    rng = random.Random(seed)
    spread = [event._replace(t=event.t + rng.random()) for event in events]
    return sorted(spread)
