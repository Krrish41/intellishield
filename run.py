"""Starts the shop, the model worker, the simulator and the proxy on this computer.

    python run.py [--port 8080] [--admin-port 8081]

Ctrl+C ends all four. It needs numpy and the proxy, built with
`cargo build --release --manifest-path proxy/Cargo.toml`. Without Rust, use `docker compose up`.
"""

import argparse
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PROXY = ROOT / "proxy" / "target" / "release" / ("intellishield-proxy.exe" if os.name == "nt" else "intellishield-proxy")


def answers(port):
    with socket.socket() as probe:
        probe.settimeout(0.5)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, default=8080, help="public port of the proxy")
    parser.add_argument("--admin-port", type=int, default=8081, help="dashboard and its API")
    parser.add_argument("--shop-port", type=int, default=3000)
    parser.add_argument("--worker-port", type=int, default=5001)
    parser.add_argument("--simulator-port", type=int, default=5002)
    parser.add_argument("--binary", type=Path, default=PROXY, help="the built proxy")
    options = parser.parse_args()

    if not options.binary.exists():
        sys.exit(
            f"run.py: {options.binary} does not exist. Build it with\n"
            "  cargo build --release --manifest-path proxy/Cargo.toml\n"
            "or start everything with `docker compose up --build`."
        )
    ports = [options.shop_port, options.worker_port, options.simulator_port, options.port, options.admin_port]
    if taken := [port for port in ports if answers(port)]:
        sys.exit(f"run.py: something already listens on port {', '.join(map(str, taken))}")

    commands = [
        [sys.executable, "-m", "mock_backend.server", "--port", options.shop_port],
        [sys.executable, "-m", "ml_engine.worker", "--port", options.worker_port],
        [
            sys.executable, "-m", "simulator.server",
            "--port", options.simulator_port,
            "--proxy", f"127.0.0.1:{options.port}",
        ],
        [
            options.binary,
            "--bind", f"127.0.0.1:{options.port}",
            "--admin-bind", f"127.0.0.1:{options.admin_port}",
            "--upstream", f"http://127.0.0.1:{options.shop_port}",
            "--ml-worker", f"http://127.0.0.1:{options.worker_port}",
            "--simulator", f"http://127.0.0.1:{options.simulator_port}",
            "--trusted-proxy", "127.0.0.1",
            "--dashboard-dir", ROOT / "dashboard",
        ],
    ]  # fmt: skip
    processes = []
    try:
        for command in commands:
            processes.append(subprocess.Popen([str(part) for part in command], cwd=ROOT))
        while not all(answers(port) for port in ports):
            stop_if_one_ended(processes, commands)
            time.sleep(0.1)
        print(f"shop behind the proxy: http://localhost:{options.port}/api/v1/products")
        print(f"dashboard:             http://localhost:{options.admin_port}/dashboard/", flush=True)
        while True:
            stop_if_one_ended(processes, commands)
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        for process in processes:
            process.terminate()
        for process in processes:
            process.wait(10)


def stop_if_one_ended(processes, commands):
    for process, command in zip(processes, commands):
        if process.poll() is not None:
            sys.exit(f"run.py: {' '.join(map(str, command[:3]))} ended with exit code {process.returncode}")


if __name__ == "__main__":
    main()
