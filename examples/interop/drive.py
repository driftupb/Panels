#!/usr/bin/env python3
"""Python interop driver using clients/python against a running example robot."""

from __future__ import annotations

import argparse
import json
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sdks" / "python"))
sys.path.insert(0, str(ROOT / "clients" / "python"))

from panels_client import AuthError, PanelsClient  # noqa: E402


def canonical(value) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--key")
    parser.add_argument("--username")
    parser.add_argument("--password")
    args = parser.parse_args()

    client = PanelsClient()
    probe = client.probe(args.url)
    if not probe:
        raise RuntimeError(f"probe failed for {args.url}")
    credentials = {"key": args.key} if args.key else {}
    try:
        info = client.connect(args.url, credentials)
    except AuthError as error:
        if error.kind == "account" and args.username and args.password:
            login = client.login(args.username, args.password)
            credentials = {"token": login["token"]}
            info = client.connect(args.url, credentials)
        else:
            raise

    manifest = client.request("/panels/v1/manifest")
    assert manifest["assetsVersion"] == info["assetsVersion"], "manifest assetsVersion mismatch"

    settings = client.request("/panels/v1/settings")
    assert isinstance(settings, dict), "settings response is not an object"
    fields = [
        field
        for section in (manifest.get("settingsSchema") or {}).get("sections", [])
        for field in section.get("fields", [])
    ]
    string_field = next((f for f in fields if f.get("type") == "string"), None)
    patched_key = None
    if string_field:
        key = string_field["key"]
        patched_key = key
        original = settings.get(key)
        updated = client.request("/panels/v1/settings", "PATCH", {key: "interop-check"})
        assert updated.get(key) == "interop-check", f"settings patch did not apply {key}"
        if original is not None:
            client.request("/panels/v1/settings", "PATCH", {key: original})

    assets = manifest.get("assets") or []
    icon = next((a for a in assets if a.get("kind") == "icon"), assets[0] if assets else None)
    assert icon, "manifest has no assets to fetch"
    asset = client.fetch_asset(icon["path"])
    assert asset.status == 200, f"asset fetch failed with {asset.status}"
    assert len(asset.body) > 0, "asset body was empty"
    etag = asset.headers.get("etag")
    not_modified = False
    if etag:
        cached = client.fetch_asset(icon["path"], {"if-none-match": etag})
        assert cached.status == 304, f"expected 304 for matching ETag, got {cached.status}"
        not_modified = True

    batched = client.fetch_batched({"path": "/panels/v1/settings", "method": "GET"})
    assert canonical(batched) == canonical(settings), "batched settings mismatch"

    widgets = manifest.get("widgets") or []
    widget = next(
        (w for w in widgets if isinstance((w.get("config") or {}).get("topic"), str)),
        next((w for w in widgets if w.get("topics")), None),
    )
    topic = ((widget or {}).get("config") or {}).get("topic") or ((widget or {}).get("topics") or ["telemetry"])[0]
    received = threading.Event()
    payload: list = []

    def handler(value):
        payload.append(value)
        received.set()

    unsubscribe = client.subscribe(topic, handler)
    client.sync_client_context({"latencyMode": "full", "visibleWidgets": [], "activeTopics": [topic]})
    assert received.wait(6.0), f"no polled/WebSocket payload received for topic {topic}"
    assert topic in client.diagnostics()["activeTopics"], "activeTopics not updated"

    client.publish("command", {"beep": True})
    unsubscribe()
    client.disconnect()

    print(
        json.dumps(
            {
                "client": "python",
                "url": args.url,
                "id": info["id"],
                "ws": info["capabilities"]["ws"],
                "batch": info["capabilities"]["batch"],
                "topic": topic,
                "patchedKey": patched_key,
                "etag": not_modified,
            }
        )
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001
        print(f"Python interop driver failed: {error}", file=sys.stderr)
        raise
