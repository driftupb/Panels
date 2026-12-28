#!/usr/bin/env python3
"""Cross-language Panels interop matrix.

Builds and boots every example robot server:
  - TypeScript full-tier demo robot (HTTP+WS+batch) and MCU robot (polling)
  - Classical Rust host robot (panels-sdk: axum, WS, batch, account auth)
  - Embedded Rust host harness (panels-embedded core + HTTP codec)
  - Python stdlib robot (panels-sdk)
  - C POSIX harness (embedded C core + HTTP codec)

Then drives each server with all available clients:
  - TypeScript @panels/client (examples/interop/drive.ts via bun)
  - Python panels-client (examples/interop/drive.py)
  - Rust panels-client (clients/rust/examples/interop_driver.rs)

Each driver probes, connects, reads manifest/settings, patches+restores a
string setting, fetches an asset and verifies ETag/304, exercises
batch/dedup fallback, subscribes (WS or polling), syncs client.context,
publishes, and disconnects. Key-auth and account-login flows are covered by
additional server configurations, and C/embedded-Rust UDP beacon packets are
compared for byte-level JSON parity.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TMP = Path(tempfile.mkdtemp(prefix="panels-interop-", dir="/tmp/opencode" if Path("/tmp/opencode").is_dir() else None))


def log(message: str) -> None:
    print(message, flush=True)


def run(cmd: list[str], *, env: dict | None = None, timeout: int = 180) -> subprocess.CompletedProcess:
    result = subprocess.run(
        cmd,
        cwd=ROOT,
        env={**os.environ, **(env or {})},
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if result.returncode != 0:
        raise RuntimeError(
            f"command failed ({result.returncode}): {' '.join(cmd)}\n{result.stdout}\n{result.stderr}"
        )
    return result


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def http_status(url: str, timeout: float = 2.0) -> int:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:
            return int(response.status)
    except urllib.error.HTTPError as error:
        return int(error.code)
    except Exception:
        return 0


def wait_ready(url: str, process: subprocess.Popen, log_path: Path, timeout: float = 15.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if process.poll() is not None:
            tail = log_path.read_text(errors="replace")[-2000:]
            raise RuntimeError(f"server exited early with {process.returncode}:\n{tail}")
        if http_status(f"{url}/panels/v1/info", timeout=0.5) == 200:
            return
        time.sleep(0.1)
    tail = log_path.read_text(errors="replace")[-2000:]
    raise RuntimeError(f"server did not become ready at {url}:\n{tail}")


def stop_process(process: subprocess.Popen, log_file) -> None:
    if process.poll() is None:
        try:
            os.killpg(os.getpgid(process.pid), signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(process.pid), signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
    try:
        log_file.close()
    except Exception:
        pass


def build() -> dict[str, Path | str]:
    log("==> building examples and interop drivers")
    c_binary = TMP / "panels-c-robot"
    run([
        "cc", "-std=c99", "-O2", "-Isdks/c/src",
        "sdks/c/src/panels.c", "sdks/c/src/panels_http.c",
        "sdks/c/posix/panels_posix_robot.c", "-o", str(c_binary),
    ])
    run(["cargo", "build", "--quiet", "--manifest-path", "examples/rust-robot/Cargo.toml"])
    run(["cargo", "build", "--quiet", "--manifest-path", "examples/rust-embedded-host/Cargo.toml"])
    run(["cargo", "build", "--quiet", "--manifest-path", "clients/rust/Cargo.toml", "--example", "interop_driver"])
    bun = shutil.which("bun")
    if not bun:
        raise RuntimeError("bun is required to run the TypeScript example servers and client driver")
    return {
        "c_binary": c_binary,
        "rust_robot": ROOT / "examples/rust-robot/target/debug/panels-rust-robot",
        "rust_embedded_host": ROOT / "examples/rust-embedded-host/target/debug/rust-embedded-host",
        "rust_driver": ROOT / "clients/rust/target/debug/examples/interop_driver",
        "bun": bun,
    }


def make_specs(binaries: dict[str, Path | str]) -> list[dict]:
    specs: list[dict] = []

    def add(name: str, cmd: list[str], env: dict, *, expect_ws: bool, expect_batch: bool,
            auth: str = "none", key: str | None = None, username: str | None = None,
            password: str | None = None) -> None:
        port = free_port()
        resolved = [part.replace("{port}", str(port)) for part in cmd]
        resolved_env = {k: str(v).replace("{port}", str(port)) for k, v in env.items()}
        specs.append({
            "name": name,
            "port": port,
            "url": f"http://127.0.0.1:{port}",
            "cmd": resolved,
            "env": resolved_env,
            "expect_ws": expect_ws,
            "expect_batch": expect_batch,
            "auth": auth,
            "key": key,
            "username": username,
            "password": password,
        })

    add(
        "ts-demo",
        ["{bun}"],
        {},
        expect_ws=True,
        expect_batch=True,
    )
    # Replace the placeholder approach with explicit commands.
    specs.pop()
    add(
        "ts-demo",
        [str(binaries["bun"]), "examples/demo-robot/server.mjs"],
        {"PORT": "{port}", "HOST": "127.0.0.1", "BROADCAST": "0", "DISCOVERY_PORT": free_port()},
        expect_ws=True,
        expect_batch=True,
    )
    add(
        "ts-demo-key",
        [str(binaries["bun"]), "examples/demo-robot/server.mjs"],
        {
            "PORT": "{port}",
            "HOST": "127.0.0.1",
            "BROADCAST": "0",
            "DISCOVERY_PORT": free_port(),
            "AUTH_MODE": "key",
            "PANELS_KEY": "interop-key",
        },
        expect_ws=True,
        expect_batch=True,
        auth="key",
        key="interop-key",
    )
    add(
        "ts-mcu",
        [str(binaries["bun"]), "examples/mcu-robot/server.mjs"],
        {"PORT": "{port}", "HOST": "127.0.0.1", "BROADCAST": "0", "DISCOVERY_PORT": free_port()},
        expect_ws=False,
        expect_batch=False,
    )
    add(
        "rust-classical",
        [str(binaries["rust_robot"])],
        {"PANELS_HOST": "127.0.0.1", "PANELS_PORT": "{port}"},
        expect_ws=True,
        expect_batch=True,
    )
    add(
        "rust-account",
        [str(binaries["rust_robot"])],
        {
            "PANELS_HOST": "127.0.0.1",
            "PANELS_PORT": "{port}",
            "PANELS_AUTH_MODE": "account",
            "PANELS_USERNAME": "interop",
            "PANELS_PASSWORD": "interop-pass",
        },
        expect_ws=True,
        expect_batch=True,
        auth="account",
        username="interop",
        password="interop-pass",
    )
    add(
        "rust-embedded-host",
        [str(binaries["rust_embedded_host"]), "--host", "127.0.0.1", "--port", "{port}"],
        {},
        expect_ws=False,
        expect_batch=False,
    )
    add(
        "python",
        [sys.executable, "examples/python-robot/server.py"],
        {
            "PYTHONPATH": "sdks/python",
            "PANELS_HOST": "127.0.0.1",
            "PANELS_PORT": "{port}",
        },
        expect_ws=False,
        expect_batch=True,
    )
    add(
        "c-posix",
        [str(binaries["c_binary"]), "--host", "127.0.0.1", "--port", "{port}"],
        {},
        expect_ws=False,
        expect_batch=False,
    )
    add(
        "c-posix-key",
        [str(binaries["c_binary"]), "--host", "127.0.0.1", "--port", "{port}", "--key", "interop-key"],
        {},
        expect_ws=False,
        expect_batch=False,
        auth="key",
        key="interop-key",
    )
    return specs


def driver_commands(binaries: dict[str, Path | str], spec: dict) -> list[tuple[str, list[str]]]:
    common: list[str] = []
    if spec["key"]:
        common += ["--key", spec["key"]]
    if spec["auth"] == "account":
        common += ["--username", spec["username"], "--password", spec["password"]]
    return [
        ("typescript", [str(binaries["bun"]), "examples/interop/drive.ts", "--url", spec["url"], *common]),
        ("python", [sys.executable, "examples/interop/drive.py", "--url", spec["url"], *common]),
        ("rust", [str(binaries["rust_driver"]), "--url", spec["url"], *common]),
    ]


def run_driver(name: str, cmd: list[str], spec: dict) -> dict:
    result = subprocess.run(
        cmd,
        cwd=ROOT,
        env=os.environ.copy(),
        capture_output=True,
        text=True,
        timeout=45,
    )
    if result.returncode != 0:
        raise RuntimeError(
            f"{name} client failed against {spec['name']}:\n{result.stdout}\n{result.stderr}"
        )
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    if not lines:
        raise RuntimeError(f"{name} client produced no output against {spec['name']}")
    report = json.loads(lines[-1])
    if report.get("client") != name:
        raise RuntimeError(f"unexpected {name} driver report: {report}")
    if report.get("ws") != spec["expect_ws"]:
        raise RuntimeError(f"{spec['name']}/{name}: ws capability mismatch: {report}")
    if report.get("batch") != spec["expect_batch"]:
        raise RuntimeError(f"{spec['name']}/{name}: batch capability mismatch: {report}")
    if report.get("etag") is not True:
        raise RuntimeError(f"{spec['name']}/{name}: ETag/304 was not exercised: {report}")
    if not report.get("patchedKey"):
        raise RuntimeError(f"{spec['name']}/{name}: settings patch was not exercised: {report}")
    if not report.get("topic"):
        raise RuntimeError(f"{spec['name']}/{name}: no telemetry topic exercised: {report}")
    return report


def run_beacon_parity(binaries: dict[str, Path | str]) -> None:
    log("==> comparing C and embedded-Rust UDP beacon packets")
    c_beacon = json.loads(
        subprocess.check_output(
            [str(binaries["c_binary"]), "--emit-beacon", "--port", "4102", "--host", "127.0.0.1"],
            text=True,
        )
    )
    rust_beacon = json.loads(
        subprocess.check_output(
            [str(binaries["rust_embedded_host"]), "--emit-beacon", "--port", "4102", "--host", "127.0.0.1"],
            text=True,
        )
    )
    if c_beacon != rust_beacon:
        raise RuntimeError(f"beacon mismatch:\nC:    {c_beacon}\nRust: {rust_beacon}")
    expected_caps = {"ws": False, "batch": False, "settings": True, "declarativeOnly": True}
    if c_beacon.get("t") != "panels.beacon" or c_beacon.get("capabilities") != expected_caps:
        raise RuntimeError(f"unexpected embedded beacon: {c_beacon}")
    if c_beacon.get("id") != "fixture-robot" or c_beacon.get("port") != 4102:
        raise RuntimeError(f"unexpected embedded beacon identity: {c_beacon}")
    if c_beacon.get("edition") != "Fixture Edition":
        raise RuntimeError(f"unexpected embedded beacon edition: {c_beacon}")
    log("    C == embedded Rust beacon JSON (MCU capabilities verified)")


def main() -> int:
    binaries = build()
    specs = make_specs(binaries)
    summary: list[str] = []
    failures: list[str] = []
    try:
        run_beacon_parity(binaries)
        for spec in specs:
            log(f"==> {spec['name']} ({spec['url']})")
            log_path = TMP / f"{spec['name']}.log"
            log_file = open(log_path, "w")
            process = subprocess.Popen(
                spec["cmd"],
                cwd=ROOT,
                env={**os.environ, **spec["env"]},
                stdout=log_file,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
            try:
                wait_ready(spec["url"], process, log_path)
                if spec["auth"] in ("key", "account"):
                    status = http_status(f"{spec['url']}/panels/v1/manifest")
                    if status != 401:
                        raise RuntimeError(
                            f"{spec['name']}: expected unauthenticated manifest 401, got {status}"
                        )
                clients_ok: list[str] = []
                for client_name, cmd in driver_commands(binaries, spec):
                    report = run_driver(client_name, cmd, spec)
                    clients_ok.append(client_name)
                    log(
                        f"    {client_name}: id={report['id']} ws={report['ws']} batch={report['batch']} "
                        f"topic={report['topic']} patch={report['patchedKey']} etag={report['etag']}"
                    )
                summary.append(
                    f"{spec['name']}: {spec['auth']} auth, clients={','.join(clients_ok)} "
                    f"(ws={spec['expect_ws']}, batch={spec['expect_batch']})"
                )
            except Exception as error:  # noqa: BLE001
                failures.append(f"{spec['name']}: {error}")
                tail = log_path.read_text(errors="replace")[-1500:]
                log(f"    FAILED: {error}")
                if tail.strip():
                    log(f"    server log tail:\n{tail}")
            finally:
                stop_process(process, log_file)
    finally:
        shutil.rmtree(TMP, ignore_errors=True)

    if failures:
        print("\nINTEROP FAILURES:")
        for failure in failures:
            print(f"  - {failure}")
        return 1
    print(f"\nInterop matrix passed ({len(specs)} servers x 3 clients, plus beacon parity):")
    for line in summary:
        print(f"  - {line}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
