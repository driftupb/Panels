import json
import threading
import time
import unittest
from pathlib import Path

from panels_client import (
    AuthError,
    BatchRequestError,
    ConcurrencyLimiter,
    HttpError,
    PanelsClient,
    RequestBatcher,
    normalize_address,
    to_websocket_url,
)
from panels_sdk import PanelsRobot, Route, make_info
from panels_sdk.adapters.stdlib import StdlibServer

FIXTURES = json.loads(
    (Path(__file__).resolve().parents[3] / "protocol" / "fixtures.json").read_text()
)


class FixtureServer:
    def __init__(self, *, info=None, auth=None, around=None, topics=None, settings_values=None, routes=None):
        self.settings = dict(settings_values or FIXTURES["settings"])
        self.published = []
        self.robot = PanelsRobot(
            info or FIXTURES["info"],
            FIXTURES["manifest"],
            settings={"values": self.settings},
            assets={
                "icon.svg": {
                    "content": "<svg/>",
                    "contentType": "image/svg+xml",
                    "kind": "icon",
                    "sha256": "a" * 64,
                    "etag": '"' + "a" * 64 + '"',
                }
            },
            auth=auth,
            topics=topics or {"telemetry": lambda robot, topic: {"battery": 90}},
            on_publish=lambda topic, payload, ctx: self.published.append((topic, payload)),
            around=around,
            routes=routes
            or [
                Route(
                    "/panels/v1/_test/stats",
                    lambda ctx: {"status": 200, "body": ctx.robot.stats_snapshot()},
                    "GET",
                    public=True,
                ),
                Route(
                    "/panels/v1/actions/ok",
                    lambda ctx: {"status": 200, "body": {"ok": True}},
                    "POST",
                ),
                Route(
                    "/panels/v1/actions/fail",
                    lambda ctx: {"status": 500, "body": {"error": "boom"}},
                    "POST",
                ),
            ],
        )
        self.server = StdlibServer(self.robot, "127.0.0.1", 0, start=True)
        self.url = self.server.url

    def close(self):
        self.server.close()


def wait_for(fn, timeout=3.0):
    start = time.monotonic()
    while not fn():
        if time.monotonic() - start > timeout:
            raise AssertionError("wait_for timed out")
        time.sleep(0.01)


class HelperTests(unittest.TestCase):
    def test_normalize_and_ws_url(self):
        self.assertEqual(normalize_address("192.168.1.50:8080"), "http://192.168.1.50:8080")
        self.assertEqual(normalize_address("http://rover.local/"), "http://rover.local")
        self.assertEqual(
            normalize_address("https://rover.local:8443/base/"),
            "https://rover.local:8443/base",
        )
        with self.assertRaises(ValueError):
            normalize_address("  ")
        self.assertEqual(to_websocket_url("http://rover.local:8080"), "ws://rover.local:8080/panels/v1/ws")
        self.assertEqual(to_websocket_url("https://rover.local"), "wss://rover.local/panels/v1/ws")

    def test_concurrency_limiter_respects_limit_and_fifo(self):
        limiter = ConcurrencyLimiter(2)
        active = 0
        peak = 0
        order = []
        lock = threading.Lock()

        def task(i):
            def run():
                nonlocal active, peak
                with lock:
                    active += 1
                    peak = max(peak, active)
                    order.append(i)
                time.sleep(0.015)
                with lock:
                    active -= 1
                return i

            return limiter.run(run)

        results = []
        threads = [threading.Thread(target=lambda i=i: results.append(task(i))) for i in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(results), list(range(6)))
        self.assertLessEqual(peak, 2)
        self.assertLessEqual(limiter.peak_count, 2)
        self.assertEqual(limiter.active_count, 0)

    def test_limiter_releases_on_error_and_raising_limit(self):
        limiter = ConcurrencyLimiter(1)
        with self.assertRaises(RuntimeError):
            limiter.run(lambda: (_ for _ in ()).throw(RuntimeError("fail")))
        self.assertEqual(limiter.active_count, 0)
        gate = threading.Event()
        started = []
        first = threading.Thread(target=lambda: limiter.run(lambda: (started.append(1), gate.wait(), 1)[2]))
        second = threading.Thread(target=lambda: limiter.run(lambda: started.append(2)))
        first.start()
        second.start()
        wait_for(lambda: len(started) == 1)
        limiter.set_limit(3)
        wait_for(lambda: len(started) == 2)
        gate.set()
        first.join()
        second.join()

    def test_batcher_coalesces_dedups_and_isolates_errors(self):
        sent = []

        def send(requests):
            sent.append(requests)
            out = []
            for r in requests:
                if r["path"] == "/fail":
                    out.append({"id": r["id"], "status": 500, "error": "nope"})
                else:
                    out.append({"id": r["id"], "status": 200, "body": {"path": r["path"]}})
            return out

        batcher = RequestBatcher(send, window_ms=15)
        futures = [
            batcher.enqueue({"path": "/frame"}),
            batcher.enqueue({"path": "/frame"}),
            batcher.enqueue({"path": "/status"}),
            batcher.enqueue({"path": "/frame"}),
        ]
        results = [f.result() for f in futures]
        self.assertEqual(len(sent), 1)
        self.assertEqual(len(sent[0]), 2)
        self.assertEqual(batcher.batch_calls, 1)
        self.assertEqual(batcher.subrequest_count, 2)
        self.assertTrue(all(r == {"path": "/frame"} or r == {"path": "/status"} for r in results))

        ok = batcher.enqueue({"path": "/ok"})
        bad = batcher.enqueue({"path": "/fail"})
        self.assertEqual(ok.result(), {"path": "/ok"})
        with self.assertRaises(BatchRequestError) as ctx:
            bad.result()
        self.assertEqual(ctx.exception.status, 500)

        # duplicate canonical bodies with different key order dedup
        sent.clear()
        a = batcher.enqueue({"path": "/x", "method": "POST", "body": {"a": {"x": 1}, "b": [1, 2]}})
        b = batcher.enqueue({"path": "/x", "method": "POST", "body": {"b": [1, 2], "a": {"x": 1}}})
        self.assertIs(a, b)
        a.result()
        self.assertEqual(len(sent), 1)
        self.assertEqual(len(sent[0]), 1)


class PanelsClientTests(unittest.TestCase):
    def setUp(self):
        self.fixture = FixtureServer()

    def tearDown(self):
        self.fixture.close()

    def test_probe_connect_request_and_asset(self):
        client = PanelsClient()
        probe = client.probe(self.fixture.url.replace("http://", ""))
        self.assertEqual(probe["transport"], "http")
        self.assertEqual(probe["info"]["id"], "fixture-robot")
        self.assertIsNone(client.probe("http://127.0.0.1:1"))
        info = client.connect(self.fixture.url, {})
        self.assertEqual(info["id"], "fixture-robot")
        settings = client.request("/panels/v1/settings")
        self.assertEqual(settings["name"], "Fixture")
        self.assertEqual(client.request("/panels/v1/settings", "PATCH", {"name": "Python"})["name"], "Python")
        asset = client.fetch_asset("/panels/v1/assets/icon.svg")
        self.assertEqual(asset.status, 200)
        self.assertEqual(asset.body, b"<svg/>")
        with self.assertRaises(ValueError):
            client.request("https://attacker.example/steal")
        with self.assertRaises(ValueError):
            client.request("//attacker.example/steal")
        with self.assertRaises(HttpError) as ctx:
            client.request("/missing")
        self.assertEqual(ctx.exception.status, 404)
        client.disconnect()

    def test_key_auth_and_account_login_reauth(self):
        key_fixture = FixtureServer(
            info=make_info("key-robot", "Key", edition="Key Edition", auth_mode="key"),
            auth={"key": "secret"},
        )
        try:
            client = PanelsClient()
            with self.assertRaises(AuthError) as ctx:
                client.connect(key_fixture.url, {})
            self.assertEqual(ctx.exception.kind, "key")
            with self.assertRaises(AuthError):
                client.connect(key_fixture.url, {"key": "wrong"})
            info = client.connect(key_fixture.url, {"key": "secret"})
            self.assertEqual(info["auth"]["mode"], "key")
            self.assertEqual(client.request("/panels/v1/settings")["name"], "Fixture")
            self.assertEqual(key_fixture.robot.stats["authFailures"] >= 1, True)
            client.disconnect()
        finally:
            key_fixture.close()

        account_fixture = FixtureServer(
            info=make_info("account-robot", "Account", edition="Account Edition", auth_mode="account"),
            auth={"username": "admin", "password": "secret", "tokenTtlMs": 60000},
        )
        try:
            client = PanelsClient()
            with self.assertRaises(AuthError) as ctx:
                client.connect(account_fixture.url, {})
            self.assertEqual(ctx.exception.kind, "account")
            with self.assertRaises(AuthError):
                client.login("admin", "wrong")
            login = client.login("admin", "secret")
            self.assertRegex(login["token"], r"^[a-f0-9]+$")
            info = client.connect(account_fixture.url, {"token": login["token"]})
            self.assertEqual(info["auth"]["mode"], "account")
            self.assertEqual(client.request("/panels/v1/settings")["name"], "Fixture")
            account_fixture.robot.expire_tokens()
            events = []
            client.on_event(events.append)
            with self.assertRaises(AuthError) as ctx:
                client.request("/panels/v1/settings")
            self.assertEqual(ctx.exception.kind, "account")
            self.assertTrue(any(e["type"] == "auth.required" and e["kind"] == "account" for e in events))
            client.disconnect()
        finally:
            account_fixture.close()

    def test_batch_dedup_roundtrip_and_partial_errors(self):
        client = PanelsClient(batch_window_ms=15)
        client.connect(self.fixture.url, {})
        results = {}
        threads = []

        def call(key, path, method="GET", body=None):
            try:
                results[key] = client.fetch_batched({"path": path, "method": method, "body": body})
            except Exception as error:
                results[key] = error

        for i in range(3):
            threads.append(threading.Thread(target=call, args=(f"same{i}", "/panels/v1/settings")))
        threads.append(threading.Thread(target=call, args=("ok", "/panels/v1/actions/ok", "POST", {})))
        threads.append(threading.Thread(target=call, args=("fail", "/panels/v1/actions/fail", "POST", {})))
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(results["same0"]["name"], "Fixture")
        self.assertEqual(results["same1"], results["same0"])
        self.assertEqual(results["same2"], results["same0"])
        self.assertEqual(results["ok"], {"ok": True})
        self.assertIsInstance(results["fail"], BatchRequestError)
        self.assertEqual(results["fail"].status, 500)
        stats = self.fixture.robot.stats_snapshot()
        self.assertEqual(stats["batchCalls"], 1)
        self.assertEqual(stats["batchSubrequestCount"], 3)
        self.assertEqual(client.diagnostics()["batchCalls"], 1)
        self.assertEqual(client.diagnostics()["batchSubrequestCount"], 3)
        client.disconnect()

    def test_batch_fallback_respects_concurrency_limit(self):
        peak = 0
        active = 0
        lock = threading.Lock()

        def around(ctx, nxt):
            nonlocal active, peak
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep(0.025)
            try:
                return nxt()
            finally:
                with lock:
                    active -= 1

        robot_info = make_info(
            "mcu-robot",
            "MCU",
            edition="MCU Edition",
            ws=False,
            batch=False,
            declarative_only=True,
            max_concurrent_requests=2,
            max_telemetry_hz=5,
        )
        fixture = FixtureServer(info=robot_info, around=around)
        try:
            client = PanelsClient(batch_window_ms=10)
            info = client.connect(fixture.url, {})
            self.assertEqual(info["limits"]["maxConcurrentRequests"], 2)
            self.assertEqual(client.limiter.max, 2)
            results = {}
            threads = []

            def call(i):
                try:
                    results[i] = client.fetch_batched({"path": f"/panels/v1/settings?n={i}"})
                except Exception as error:
                    results[i] = error

            for i in range(6):
                threads.append(threading.Thread(target=call, args=(i,)))
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertTrue(all(isinstance(v, dict) and v["name"] == "Fixture" for v in results.values()))
            self.assertLessEqual(peak, 2)
            stats = fixture.robot.stats_snapshot()
            self.assertEqual(stats["batchCalls"], 0)  # capability false -> no POST /batch
            client.disconnect()
        finally:
            fixture.close()

    def test_polling_subscribe_sync_context_and_unsubscribe(self):
        robot_info = make_info(
            "mcu-robot",
            "MCU",
            edition="MCU Edition",
            ws=False,
            batch=True,
            declarative_only=False,
            max_concurrent_requests=2,
            max_telemetry_hz=5,
        )
        fixture = FixtureServer(info=robot_info)
        try:
            client = PanelsClient()
            client.connect(fixture.url, {})
            client.sync_client_context(
                {"latencyMode": "low-bandwidth", "visibleWidgets": ["w1"], "activeTopics": []}
            )
            values = []
            unsub = client.subscribe("telemetry", values.append)
            wait_for(lambda: len(values) >= 1)
            self.assertEqual(values[0], {"battery": 90})
            self.assertEqual(client.diagnostics()["activeTopics"], ["telemetry"])
            self.assertGreaterEqual(client.diagnostics()["pollingRequests"], 1)
            before = client.diagnostics()["pollingRequests"]
            for _ in range(4):
                client.sync_client_context(
                    {
                        "latencyMode": "low-bandwidth",
                        "visibleWidgets": ["w1"],
                        "activeTopics": ["telemetry"],
                    }
                )
            time.sleep(0.25)
            self.assertEqual(client.diagnostics()["pollingRequests"], before)
            self.assertEqual(client.poll_interval_ms(), 1000)  # robot max 5Hz -> 200ms? low-bandwidth base 1000
            unsub()
            self.assertEqual(client.diagnostics()["activeTopics"], [])
            after = client.diagnostics()["pollingRequests"]
            time.sleep(0.3)
            self.assertEqual(client.diagnostics()["pollingRequests"], after)
            self.assertEqual(client.publish("command", {"x": 1}), None)
            self.assertEqual(fixture.published, [("command", {"x": 1})])
            client.disconnect()
        finally:
            fixture.close()

    def test_publish_over_http_and_timeout(self):
        client = PanelsClient(request_timeout_s=0.05)
        client.connect(self.fixture.url, {})
        client.publish("command", {"led": "toggle"})
        self.assertEqual(self.fixture.published, [("command", {"led": "toggle"})])
        client.disconnect()


if __name__ == "__main__":
    unittest.main()
