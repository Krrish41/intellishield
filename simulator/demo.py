"""Sends one client of every kind through a running proxy at the same time and counts the answers.

    python -m simulator.demo [--proxy 127.0.0.1:8080] [--seconds 20] [--seed 1] [--json FILE]

Ends with exit code 1 if a harmless client was refused or an attack that the rules cover was not.
"""

import argparse
import json
import platform
import statistics
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import date

from ml_engine import traffic
from simulator.replay import KINDS, address, send_kind
from simulator.server import host_and_port

# Always fast enough for a rule. The other two attacks are known gaps.
MUST_BE_REFUSED = ("flood", "scraper", "password guesser")


def summary(kind, answers):
    refused = [a for a in answers if a.status in (403, 429)]
    passed = [a.milliseconds for a in answers if a.status not in (0, 403, 429)]
    return {
        "kind": kind,
        "client": address(kind, 0),
        "harmless": kind in traffic.HARMLESS,
        "requests": len(answers),
        "reached_the_server": len(passed),
        "slowed_down_429": sum(a.status == 429 for a in refused),
        "blocked_403": sum(a.status == 403 for a in refused),
        "no_answer": sum(a.status == 0 for a in answers),
        "seconds_to_first_refusal": round(refused[0].t - answers[0].t, 2) if refused else None,
        "median_ms": round(statistics.median(passed), 2) if passed else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--proxy", type=host_and_port, default="127.0.0.1:8080", help="host:port")
    parser.add_argument("--seconds", type=float, default=20)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--json", type=argparse.FileType("w", encoding="utf-8"), help="also write the result here")
    options = parser.parse_args()

    with ThreadPoolExecutor(len(KINDS)) as pool:
        jobs = {
            kind: pool.submit(send_kind, *options.proxy, kind, options.seconds, f"{options.seed}/{kind}")
            for kind in KINDS
        }
        rows = [summary(kind, job.result()) for kind, job in jobs.items()]
    if all(row["no_answer"] == row["requests"] for row in rows):
        sys.exit("demo: no answer from {}:{}. Is the proxy running?".format(*options.proxy))

    columns = ("requests", "reached_the_server", "slowed_down_429", "blocked_403", "no_answer", "seconds_to_first_refusal")
    print(f"{'client':34}" + "".join(f"{name.split('_')[0]:>10}" for name in columns))
    for row in rows:
        print(f"{row['kind']:22}{row['client']:12}" + "".join(f"{'-' if row[c] is None else row[c]:>10}" for c in columns))
    if options.json:
        json.dump(
            {
                "measured": date.today().isoformat(),
                "system": platform.platform(),
                "seconds": options.seconds,
                "seed": options.seed,
                "rows": rows,
            },
            options.json,
            indent=2,
        )

    wrong = [
        row["kind"]
        for row in rows
        if (row["harmless"] and row["slowed_down_429"] + row["blocked_403"] > 0)
        or (row["kind"] in MUST_BE_REFUSED and row["seconds_to_first_refusal"] is None)
    ]
    if wrong:
        sys.exit(f"demo: not handled as expected: {', '.join(wrong)}")


if __name__ == "__main__":
    main()
