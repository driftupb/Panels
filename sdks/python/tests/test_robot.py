import asyncio
import json
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from panels_sdk import (
    PanelsRobot,
    Route,
    asset,
    build_beacon,
    declarative_navlet,
    declarative_widget,
    json_response,
    make_info,
    make_manifest,
    settings_field,
    settings_schema,
    settings_section,
    template,
    widget_group,
)
from panels_sdk.adapters.asgi import asgi_app
from panels_sdk.adapters.stdlib import StdlibServer, UdpBeacon

FIXTURES = json.loads(
    (Path(__file__).resolve().parents[3] / "protocol" / "fixtures.json").read_text()
)


def fixture_manifest():
    return FIXTURES["manifest"]


def make_robot(**overrides):
    settings = dict(FIXTURES["settings"])
    options = {
        "info": FIXTURES["info"],
        "manifest": fixture_manifest(),
        "settings": {"values": settings},
        "assets": {
            "icon.svg": {
                "content": "<svg/>",
                "contentType": "image/svg+xml",
                "kind": "icon",
                "sha256": "a" * 64,
                "etag": '"' + "a" * 64 + '"',
            }
        },
        "topics": {"telemetry": lambda robot, topic: {"battery": 90}},
    }
    options.update(overrides)
    return PanelsRobot(**options)


def http_request(url, method="GET", headers=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    if data is not None:
        req.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, dict(res.headers), res.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


class RobotCoreTests(unittest.TestCase):
    def test_handle_info_manifest_assets_and_etag(self):
        robot = make_robot()
        res = robot.handle_request("GET", "/panels/v1/info")
        self.assertEqual(res.status, 200)
        self.assertEqual(json.loads(res.body), FIXTURES["info"])
        res = robot.handle_request("GET", "/panels/v1/manifest")
        self.assertEqual(json.loads(res.body), FIXTURES["manifest"])
        res = robot.handle_request("GET", "/panels/v1/assets/icon.svg")
        self.assertEqual(res.status, 200)
        self.assertEqual(res.body, b"<svg/>")
        etag = res.headers["etag"]
        res = robot.handle_request(
            "GET", "/panels/v1/assets/icon.svg", {"if-none-match": etag}
        )
        self.assertEqual(res.status, 304)
        self.assertEqual(robot.stats["assetNotModified"], 1)
        res = robot.handle_request(
            "GET", "/panels/v1/assets/icon.svg", {"accept-encoding": "gzip"}
        )
        self.assertEqual(res.headers.get("content-encoding"), "gzip")
        self.assertEqual(robot.handle_request("GET", "/panels/v1/assets/..%2Fx").status, 400)
        self.assertEqual(robot.handle_request("GET", "/panels/v1/assets/nope.svg").status, 404)
        # CORS preflight
        res = robot.handle_request("OPTIONS", "/panels/v1/info", {"origin": "http://app.local"})
        self.assertEqual(res.status, 204)
        self.assertEqual(res.headers["access-control-allow-origin"], "http://app.local")

    def test_settings_batch_and_validation(self):
        published = []
        robot = make_robot(
            on_publish=lambda topic, payload, ctx: published.append((topic, payload, ctx["source"])),
            routes=[
                Route("/panels/v1/status", lambda ctx: {"status": 200, "body": {"ok": True}}, "GET"),
                Route(
                    "/panels/v1/actions/*",
                    lambda ctx: {"status": 200, "body": {"action": ctx.path.split("/")[-1]}},
                    "POST",
                ),
                Route("/panels/v1/actions/fail", lambda ctx: json_response(422, {"error": "nope"}), "POST"),
            ],
        )
        res = robot.handle_request("PATCH", "/panels/v1/settings", body={"name": "new", "unknown": 1})
        self.assertEqual(json.loads(res.body), {**FIXTURES["settings"], "name": "new"})
        self.assertEqual(robot.stats["settingsUpdates"], 1)
        batch = [
            {"id": "a", "path": "/panels/v1/status"},
            {"id": "b", "path": "/panels/v1/settings", "method": "PATCH", "body": {"name": "Changed"}},
            {"id": "c", "path": "/panels/v1/actions/fail", "method": "POST"},
            {"id": "d", "path": "/panels/v1/missing"},
        ]
        res = robot.handle_request("POST", "/panels/v1/batch", body=batch)
        payload = json.loads(res.body)
        self.assertEqual(payload[0], {"id": "a", "status": 200, "body": {"ok": True}})
        self.assertEqual(payload[1]["body"]["name"], "Changed")
        self.assertEqual(payload[2], {"id": "c", "status": 422, "error": "nope", "body": {"error": "nope"}})
        self.assertEqual(payload[3], {"id": "d", "status": 404, "error": "batch target not found: /panels/v1/missing"})
        self.assertEqual(robot.stats["batchCalls"], 1)
        self.assertEqual(robot.stats["batchSubrequestCount"], 4)
        self.assertEqual(robot.stats["batchPaths"][0][0], "/panels/v1/status")

        res = robot.handle_request("GET", "/panels/v1/poll?topics=telemetry,unknown")
        self.assertEqual(json.loads(res.body), {"values": {"telemetry": {"battery": 90}}})
        res = robot.handle_request("POST", "/panels/v1/publish", body={"topic": "command", "payload": {"x": 1}})
        self.assertEqual(res.status, 200)
        self.assertEqual(published, [("command", {"x": 1}, "http")])
        self.assertEqual(robot.stats["publishes"], 1)
        self.assertEqual(robot.handle_request("POST", "/panels/v1/publish", body={}).status, 400)

        mcu = make_robot(
            info=make_info(
                "mcu",
                "MCU",
                edition="MCU Edition",
                auth_mode="none",
                ws=False,
                batch=False,
                declarative_only=True,
                max_concurrent_requests=2,
                max_telemetry_hz=5,
            ),
            manifest=make_manifest(
                "v1",
                widgets=[declarative_widget("w", "W", "telemetry", {"topic": "telemetry"})],
                navlets=[declarative_navlet("workspaces", "Workspaces", "workspaces")],
                templates=[template("T", [widget_group(0, 0, 4, 3, "w")], ["workspaces"])],
                settings_schema=settings_schema(
                    [settings_section("s", "S", [settings_field("x", "X", "boolean", default=True)])]
                ),
            ),
        )
        res = mcu.handle_request("POST", "/panels/v1/batch", body=[])
        self.assertEqual(res.status, 405)
        self.assertEqual(mcu.stats["batchAttempts"], 1)

    def test_key_and_account_auth(self):
        key_robot = make_robot(
            info=make_info("key-robot", "Key", edition="Key Edition", auth_mode="key"),
            auth={"key": "secret"},
        )
        self.assertEqual(key_robot.handle_request("GET", "/panels/v1/manifest").status, 401)
        res = key_robot.handle_request(
            "GET", "/panels/v1/manifest", {"authorization": "Bearer secret"}
        )
        self.assertEqual(res.status, 200)
        self.assertEqual(key_robot.stats["authFailures"], 1)

        account = make_robot(
            info=make_info("account-robot", "Account", edition="Account Edition", auth_mode="account"),
            auth={"username": "admin", "password": "pw", "tokenTtlMs": 60000},
        )
        res = account.handle_request("POST", "/panels/v1/auth/login", body={"username": "admin", "password": "bad"})
        self.assertEqual(res.status, 401)
        res = account.handle_request("POST", "/panels/v1/auth/login", body={"username": "admin", "password": "pw"})
        token = json.loads(res.body)["token"]
        self.assertRegex(token, r"^[a-f0-9]+$")
        self.assertEqual(
            account.handle_request("GET", "/panels/v1/settings", {"authorization": f"Bearer {token}"}).status,
            200,
        )
        account.expire_tokens()
        self.assertEqual(
            account.handle_request("GET", "/panels/v1/settings", {"authorization": f"Bearer {token}"}).status,
            401,
        )

    def test_ws_session_auth_context_and_events(self):
        robot = make_robot(
            info=make_info("ws-robot", "WS", edition="WS Edition", auth_mode="key"),
            auth={"key": "ws-key"},
        )
        sent = []
        closed = []
        session = robot.attach_ws_session(sent.append, lambda code, reason: closed.append((code, reason)))
        session.receive_text(json.dumps({"type": "subscribe", "topic": "telemetry"}))
        self.assertEqual(closed, [(4401, "unauthorized")])
        self.assertTrue(session.closed)

        sent2 = []
        closed2 = []
        session2 = robot.attach_ws_session(sent2.append, lambda code, reason: closed2.append((code, reason)))
        session2.receive_text(json.dumps({"type": "auth", "key": "ws-key"}))
        session2.receive_text(json.dumps({"type": "subscribe", "topic": "telemetry"}))
        self.assertEqual(sent2[-1], {"type": "subscribed", "topic": "telemetry"})
        session2.receive_text(
            json.dumps(
                {
                    "type": "client.context",
                    "context": {"latencyMode": "full", "visibleWidgets": [], "activeTopics": ["telemetry"]},
                }
            )
        )
        self.assertEqual(robot.stats["contextUpdates"], 1)
        robot.emit_event("telemetry", {"battery": 77}, throttle=False)
        self.assertEqual(sent2[-1]["type"], "event")
        self.assertEqual(sent2[-1]["payload"], {"battery": 77})
        session2.receive_text(
            json.dumps(
                {
                    "type": "client.context",
                    "context": {"latencyMode": "full", "visibleWidgets": [], "activeTopics": []},
                }
            )
        )
        before = len([f for f in sent2 if f["type"] == "event"])
        robot.emit_event("telemetry", {"battery": 60}, throttle=False)
        self.assertEqual(len([f for f in sent2 if f["type"] == "event"]), before)

        # Settings changes broadcast to authenticated sessions; publish fans out.
        robot.update_settings({"enabled": False}, "ws")
        self.assertEqual(sent2[-1]["type"], "settings.changed")
        session2.receive_text(json.dumps({"type": "publish", "topic": "telemetry", "payload": {"battery": 50}}))
        self.assertEqual(robot.stats["publishes"], 1)
        session2.close()
        self.assertEqual(robot.stats_snapshot()["wsClientsOpen"], 0)

    def test_beacon_packet_matches_fixture(self):
        robot = make_robot()
        beacon = UdpBeacon(robot, port=FIXTURES["beacon"]["port"], host="127.0.0.1", ttl_ms=2500)
        self.assertEqual(json.loads(beacon.packet()), FIXTURES["beacon"])


class StdlibServerTests(unittest.TestCase):
    def setUp(self):
        self.published = []
        self.robot = make_robot(
            on_publish=lambda topic, payload, ctx: self.published.append((topic, payload)),
            routes=[
                Route(
                    "/panels/v1/_test/stats",
                    lambda ctx: {"status": 200, "body": ctx.robot.stats_snapshot()},
                    "GET",
                    public=True,
                )
            ],
        )
        self.server = StdlibServer(self.robot, "127.0.0.1", 0, start=True)

    def tearDown(self):
        self.server.close()

    def test_http_roundtrip_over_real_socket(self):
        status, _headers, body = http_request(f"{self.server.url}/panels/v1/info")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["id"], "fixture-robot")
        status, headers, body = http_request(f"{self.server.url}/panels/v1/settings", "PATCH", body={"name": "Socket"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["name"], "Socket")
        status, _headers, body = http_request(f"{self.server.url}/panels/v1/poll?topics=telemetry")
        self.assertEqual(json.loads(body), {"values": {"telemetry": {"battery": 90}}})
        status, _headers, body = http_request(f"{self.server.url}/panels/v1/publish", "POST", body={"topic": "command", "payload": {"x": 2}})
        self.assertEqual(status, 200)
        self.assertEqual(self.published, [("command", {"x": 2})])
        status, _headers, body = http_request(f"{self.server.url}/panels/v1/batch", "POST", body=[{"id": "x", "path": "/panels/v1/_test/stats"}])
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)[0]["body"]["totalRequests"] >= 5, True)


class AsgiAdapterTests(unittest.TestCase):
    def test_asgi_http_request(self):
        robot = make_robot()
        app = asgi_app(robot)

        async def run():
            scope = {
                "type": "http",
                "method": "GET",
                "path": "/panels/v1/info",
                "query_string": b"",
                "headers": [],
            }

            async def receive():
                return {"type": "http.request", "body": b"", "more_body": False}

            sent = []

            async def send(message):
                sent.append(message)

            await app(scope, receive, send)
            return sent

        sent = asyncio.run(run())
        self.assertEqual(sent[0]["type"], "http.response.start")
        self.assertEqual(sent[0]["status"], 200)
        self.assertEqual(json.loads(sent[1]["body"])["id"], "fixture-robot")

    def test_asgi_websocket_auth_subscribe_and_event_push(self):
        robot = make_robot(
            info=make_info("ws-asgi", "WS ASGI", edition="ASGI Edition", auth_mode="key"),
            auth={"key": "ws-secret"},
        )
        app = asgi_app(robot)

        async def run():
            scope = {
                "type": "websocket",
                "path": "/panels/v1/ws",
                "query_string": b"",
                "headers": [],
            }
            incoming: asyncio.Queue = asyncio.Queue()
            sent = []

            async def receive():
                return await incoming.get()

            async def send(message):
                sent.append(message)

            await incoming.put({"type": "websocket.connect"})
            await incoming.put(
                {
                    "type": "websocket.receive",
                    "text": json.dumps({"type": "auth", "key": "ws-secret"}),
                }
            )
            await incoming.put(
                {
                    "type": "websocket.receive",
                    "text": json.dumps({"type": "subscribe", "topic": "telemetry"}),
                }
            )
            task = asyncio.create_task(app(scope, receive, send))
            for _ in range(200):
                texts = [json.loads(m["text"]) for m in sent if m["type"] == "websocket.send"]
                if any(f.get("type") == "subscribed" for f in texts):
                    break
                await asyncio.sleep(0.01)
            self.assertEqual(sent[0]["type"], "websocket.accept")
            robot.emit_event("telemetry", {"battery": 42}, throttle=False)
            event = None
            for _ in range(200):
                texts = [json.loads(m["text"]) for m in sent if m["type"] == "websocket.send"]
                event = next((f for f in texts if f.get("type") == "event"), None)
                if event is not None:
                    break
                await asyncio.sleep(0.01)
            self.assertEqual(event["topic"], "telemetry")
            self.assertEqual(event["payload"], {"battery": 42})
            await incoming.put({"type": "websocket.disconnect", "code": 1000})
            await asyncio.wait_for(task, timeout=2)
            self.assertEqual(robot.stats_snapshot()["wsClientsOpen"], 0)

        asyncio.run(run())



if __name__ == "__main__":
    unittest.main()
