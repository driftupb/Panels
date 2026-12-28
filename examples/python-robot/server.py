#!/usr/bin/env python3
"""Runnable Python Generic Panels example robot (stdlib-only tier).

Serves the shared conformance fixture (`protocol/fixtures.json`) using the
Python server SDK's zero-dependency stdlib adapter (HTTP polling, batching,
settings, assets/ETag, publish, key/account auth, optional UDP beacon).

Environment:
  PANELS_HOST=127.0.0.1 PANELS_PORT=4104
  PANELS_AUTH_MODE=none|key|account  PANELS_KEY=secret
  PANELS_USERNAME=admin PANELS_PASSWORD=panels
  PANELS_BEACON_PORT=<udp port> [PANELS_BEACON_TARGET=127.0.0.1]

Run from the repository root:
  PYTHONPATH=sdks/python python3 examples/python-robot/server.py

For WebSocket support, use the optional ASGI adapter:
  from panels_sdk.adapters.asgi import asgi_app
  app = asgi_app(build_robot())  # then serve with uvicorn/starlette
"""

from __future__ import annotations

import copy
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sdks" / "python"))

from panels_sdk import (  # noqa: E402
    PanelsRobot,
    Route,
    json_response,
)
from panels_sdk.adapters.stdlib import StdlibServer  # noqa: E402

FIXTURES = json.loads((ROOT / "protocol" / "fixtures.json").read_text())


def env_or(name: str, default: str) -> str:
    return os.environ.get(name, default)


def build_robot() -> PanelsRobot:
    info = copy.deepcopy(FIXTURES["info"])
    auth_mode = env_or("PANELS_AUTH_MODE", "none").lower()
    info["auth"]["mode"] = auth_mode
    # The stdlib adapter serves HTTP only; advertise polling fallback.
    info["capabilities"]["ws"] = False
    manifest = copy.deepcopy(FIXTURES["manifest"])
    settings = copy.deepcopy(FIXTURES["settings"])
    last_publish = {"topic": "", "payload": None}

    if auth_mode == "key":
        auth = {"mode": "key", "key": env_or("PANELS_KEY", "secret")}
    elif auth_mode == "account":
        auth = {
            "mode": "account",
            "username": env_or("PANELS_USERNAME", "admin"),
            "password": env_or("PANELS_PASSWORD", "panels"),
            "tokenTtlMs": 3600_000,
        }
    else:
        auth = {"mode": "none"}

    def on_publish(topic: str, payload, ctx) -> None:
        last_publish["topic"] = topic
        last_publish["payload"] = payload
        print(f"PUBLISH {topic} {json.dumps(payload, separators=(',', ':'))}", flush=True)

    def topic_telemetry(robot, topic):
        return {"battery": 90}

    def topic_drive(robot, topic):
        return {"speed": 0, "led": False}

    def topic_logs(robot, topic):
        return [{"level": "info", "message": "tick"}]

    def topic_echo(robot, topic):
        return dict(last_publish)

    routes = [
        Route(
            "/panels/v1/_test/stats",
            lambda ctx: {"status": 200, "body": ctx.robot.stats_snapshot()},
            "GET",
            public=True,
        ),
        Route(
            "/panels/v1/_test/reset-stats",
            lambda ctx: (ctx.robot.reset_stats(), {"status": 200, "body": {"ok": True}})[1],
            "POST",
            public=True,
        ),
        Route(
            "/panels/v1/_test/expire-tokens",
            lambda ctx: (ctx.robot.expire_tokens(), {"status": 200, "body": {"ok": True}})[1],
            "POST",
            public=True,
        ),
        Route(
            "/panels/v1/status",
            lambda ctx: {"status": 200, "body": {"ok": True}},
            "GET",
        ),
    ]

    def action_handler(ctx):
        name = ctx.path.rsplit("/", 1)[-1]
        if name == "fail":
            return json_response(422, {"error": "nope"})
        return {"status": 200, "body": {"action": name}}

    routes.append(Route("/panels/v1/actions/*", action_handler, "POST"))

    return PanelsRobot(
        info,
        manifest,
        settings={"values": settings},
        assets={
            "icon.svg": {
                "content": b"<svg/>",
                "contentType": "image/svg+xml",
                "kind": "icon",
                "etag": '"icon-1"',
            }
        },
        auth=auth,
        routes=routes,
        topics={
            "telemetry": topic_telemetry,
            "drive": topic_drive,
            "panels.logs": topic_logs,
            "panels.echo": topic_echo,
        },
        on_publish=on_publish,
    )


def main() -> int:
    host = env_or("PANELS_HOST", "127.0.0.1")
    port = int(env_or("PANELS_PORT", "4104"))
    discovery = None
    if os.environ.get("PANELS_BEACON_PORT"):
        discovery = {
            "enabled": True,
            "port": int(os.environ["PANELS_BEACON_PORT"]),
            "target": env_or("PANELS_BEACON_TARGET", "127.0.0.1"),
            "host": host if host != "0.0.0.0" else "127.0.0.1",
        }
    robot = build_robot()
    server = StdlibServer(robot, host, port, discovery=discovery, start=True)
    print(f"READY {server.url}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
