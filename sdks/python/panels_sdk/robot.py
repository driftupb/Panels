"""Transport-neutral Panels robot server core.

The core is synchronous and dependency-free: adapters (the stdlib HTTP server,
the optional ASGI adapter, or custom glue) translate their runtime into
``handle_request`` calls and WebSocket frames into ``WsSession.receive_text``.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import json
import secrets
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

from .protocol import (
    PANELS_API_VERSION,
    is_compatible_protocol,
    validate_batch_response,
    validate_info,
    validate_manifest,
    validate_ws_frame,
)

WS_INTERVALS = {"full": 100, "balanced": 250, "low-bandwidth": 1000, "minimal": 2500}


@dataclass
class Response:
    status: int
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""


@dataclass
class RouteContext:
    method: str
    path: str
    url: Any
    headers: dict[str, str]
    body: Any
    text: str
    robot: "PanelsRobot"


@dataclass
class Route:
    path: str
    handler: Callable[[RouteContext], Any]
    method: str | list[str] | None = None
    public: bool = False


def json_response(status: int, data: Any, headers: dict[str, str] | None = None) -> Response:
    body = json.dumps(data, separators=(",", ":")).encode("utf-8")
    out = {
        "content-type": "application/json; charset=utf-8",
        "content-length": str(len(body)),
    }
    if headers:
        out.update({k.lower(): v for k, v in headers.items()})
    return Response(status, out, body)


def _now_ms() -> int:
    return int(time.time() * 1000)


def _to_bytes(content: Any) -> bytes:
    return content.encode("utf-8") if isinstance(content, str) else bytes(content)


def _route_methods(route: Route) -> list[str] | None:
    if route.method is None:
        return None
    if isinstance(route.method, str):
        return [route.method.upper()]
    return [m.upper() for m in route.method]


def _route_matches(route: Route, method: str, path: str) -> bool:
    methods = _route_methods(route)
    if methods is not None and method not in methods:
        return False
    if route.path.endswith("*"):
        return path.startswith(route.path[:-1])
    return route.path == path


def find_route(routes: list[Route], method: str, path: str, public_only: bool | None = None) -> Route | None:
    candidates = [
        r for r in routes if public_only is None or bool(r.public) == public_only
    ]
    for route in candidates:
        if not route.path.endswith("*") and _route_matches(route, method, path):
            return route
    for route in candidates:
        if route.path.endswith("*") and _route_matches(route, method, path):
            return route
    return None


class PanelsRobot:
    def __init__(
        self,
        info: dict | Callable[[], dict],
        manifest: dict | Callable[[], dict],
        *,
        settings: dict | None = None,
        assets: dict | Callable[[], dict] | None = None,
        auth: dict | None = None,
        routes: list[Route | dict] | None = None,
        topics: dict[str, Callable[[Any, str], Any]] | Callable[[], dict] | None = None,
        on_publish: Callable[[str, Any, dict], Any] | None = None,
        on_settings_change: Callable[[dict, dict], Any] | None = None,
        on_context: Callable[[dict, Any], Any] | None = None,
        around: Callable[[dict, Callable[[], Response]], Response] | None = None,
        compress: dict[str, Callable[[bytes], bytes]] | None = None,
        ws_interval_base_ms: dict[str, int] | None = None,
    ):
        self._info = info
        self._manifest = manifest
        self._settings = settings or {}
        self._assets = assets
        self._auth = auth or {}
        self._routes: list[Route] = [
            r if isinstance(r, Route) else Route(**r) for r in (routes or [])
        ]
        self._topics = topics
        self._on_publish = on_publish
        self._on_settings_change = on_settings_change
        self._on_context = on_context
        self._around = around
        self._compress = compress
        self._ws_interval_base_ms = ws_interval_base_ms or WS_INTERVALS
        self._setting_values: dict[str, Any] | None = None
        self._asset_version_override: str | None = None
        self._tokens: dict[str, int] = {}
        self._sessions: set[WsSession] = set()
        self._next_client_id = 1
        self._lock = threading.RLock()
        self.stats: dict[str, Any] = {
            "startedAt": _now_ms(),
            "requestCounts": {},
            "totalRequests": 0,
            "assetDownloads": 0,
            "assetNotModified": 0,
            "batchCalls": 0,
            "batchSubrequestCount": 0,
            "batchAttempts": 0,
            "batchPaths": [],
            "authFailures": 0,
            "logins": 0,
            "wsConnections": 0,
            "contextUpdates": 0,
            "eventsSent": 0,
            "publishes": 0,
            "settingsUpdates": 0,
            "contextHistory": [],
            "lastPublish": None,
            "assetContentHash": {},
        }

    # -- info / manifest / settings ------------------------------------------------

    def get_info(self) -> dict:
        raw = self._info() if callable(self._info) else self._info
        if self._asset_version_override:
            raw = {**raw, "assetsVersion": self._asset_version_override}
        result = validate_info(raw)
        if not result.valid:
            raise ValueError(f"Invalid info: {'; '.join(result.errors)}")
        info = dict(result.value)
        mode = self._auth.get("mode") or info.get("auth", {}).get("mode", "none")
        if mode != info.get("auth", {}).get("mode"):
            info["auth"] = {**info.get("auth", {}), "mode": mode}
        return info

    def get_manifest(self) -> dict:
        raw = self._manifest() if callable(self._manifest) else self._manifest
        if self._asset_version_override:
            raw = {**raw, "assetsVersion": self._asset_version_override}
        result = validate_manifest(raw)
        if not result.valid:
            raise ValueError(f"Invalid manifest: {'; '.join(result.errors)}")
        return dict(result.value)

    def get_settings(self) -> dict:
        if self._setting_values is not None:
            return dict(self._setting_values)
        values = self._settings.get("values")
        if values is None:
            return {}
        resolved = values() if callable(values) else values
        return dict(resolved)

    def update_settings(self, patch: dict, source: str = "http") -> dict:
        current = self.get_settings()
        manifest = None
        try:
            manifest = self.get_manifest()
        except Exception:
            manifest = None
        schema_keys = []
        if manifest and manifest.get("settingsSchema"):
            for section in manifest["settingsSchema"].get("sections", []):
                schema_keys.extend(f["key"] for f in section.get("fields", []) if "key" in f)
        allowed = set(self._settings.get("keys") or schema_keys or current.keys())
        update_fn = self._settings.get("update")
        if update_fn is not None:
            next_values = dict(update_fn(dict(patch or {}), {"current": current, "robot": self}))
        else:
            next_values = dict(current)
            for key, value in (patch or {}).items():
                if key in allowed:
                    next_values[key] = value
        changed = any(
            current.get(k) != next_values.get(k)
            or (k in current) != (k in next_values)
            for k in set(current) | set(next_values)
        )
        self._setting_values = dict(next_values)
        if changed:
            self.stats["settingsUpdates"] += 1
            if self._on_settings_change:
                self._on_settings_change(dict(next_values), dict(patch or {}))
            self.broadcast({"type": "settings.changed", "settings": next_values})
        return next_values

    # -- stats / auth helpers ------------------------------------------------------

    def reset_stats(self) -> None:
        s = self.stats
        for key in (
            "requestCounts",
            "totalRequests",
            "assetDownloads",
            "assetNotModified",
            "batchCalls",
            "batchSubrequestCount",
            "batchAttempts",
            "batchPaths",
            "authFailures",
            "logins",
            "wsConnections",
            "contextUpdates",
            "eventsSent",
            "publishes",
            "settingsUpdates",
            "contextHistory",
        ):
            s[key] = {} if key in ("requestCounts",) else [] if key in ("batchPaths", "contextHistory") else 0

    def stats_snapshot(self) -> dict:
        active: set[str] = set()
        for session in self._sessions:
            active.update(session.topics)
        with self._lock:
            snapshot = json.loads(json.dumps(self.stats, default=str))
        snapshot.update(
            {
                "uptimeMs": _now_ms() - self.stats["startedAt"],
                "wsClientsOpen": len(self._sessions),
                "subscriptions": sum(len(s.topics) for s in self._sessions),
                "activeTopics": sorted(active),
                "clientContexts": [dict(s.context) for s in self._sessions],
                "settings": self.get_settings(),
            }
        )
        return snapshot

    def expire_tokens(self) -> None:
        self._tokens.clear()

    def set_assets_version(self, version: str | None) -> None:
        self._asset_version_override = version

    def _auth_mode(self) -> str:
        return self._auth.get("mode") or self.get_info().get("auth", {}).get("mode", "none")

    @staticmethod
    def _bearer(headers: dict[str, str]) -> str:
        header = ""
        for key, value in headers.items():
            if key.lower() == "authorization":
                header = value
                break
        parts = header.split(None, 1)
        return parts[1].strip() if len(parts) == 2 and parts[0].lower() == "bearer" else ""

    def _valid_key(self, key: str) -> bool:
        verify = self._auth.get("verifyKey") or self._auth.get("verify_key")
        if verify is not None:
            return bool(verify(key))
        return bool(self._auth.get("key")) and key == self._auth.get("key")

    def _valid_token(self, token: str) -> bool:
        verify = self._auth.get("verifyToken") or self._auth.get("verify_token")
        if verify is not None and verify(token):
            return True
        expires = self._tokens.get(token)
        return bool(expires and expires > _now_ms())

    def is_authorized(self, headers: dict[str, str]) -> bool:
        mode = self._auth_mode()
        if mode == "none":
            return True
        bearer = self._bearer(headers)
        if not bearer:
            return False
        if mode == "key":
            return self._valid_key(bearer)
        if mode == "account":
            return self._valid_token(bearer)
        return False

    def _handle_login(self, body: Any) -> tuple[int, dict]:
        mode = self._auth_mode()
        if mode != "account":
            return 404, {"error": "account auth is disabled"}
        payload = body if isinstance(body, dict) else {}
        username = payload.get("username") if isinstance(payload.get("username"), str) else ""
        password = payload.get("password") if isinstance(payload.get("password"), str) else ""
        login = self._auth.get("login")
        result = None
        if login is not None:
            result = login(username, password)
        elif (
            isinstance(self._auth.get("username"), str)
            and isinstance(self._auth.get("password"), str)
            and username == self._auth.get("username")
            and password == self._auth.get("password")
        ):
            ttl = self._auth.get("tokenTtlMs", self._auth.get("token_ttl_ms", 60 * 60 * 1000))
            result = {"token": secrets.token_hex(18), "expiresAt": _now_ms() + ttl}
        if not result or not result.get("token"):
            self.stats["authFailures"] += 1
            return 401, {"error": "invalid credentials"}
        ttl = self._auth.get("tokenTtlMs", self._auth.get("token_ttl_ms", 60 * 60 * 1000))
        expires_at = result.get("expiresAt") or _now_ms() + ttl
        self._tokens[result["token"]] = expires_at
        self.stats["logins"] += 1
        return 200, {"token": result["token"], "expiresAt": expires_at}

    # -- assets --------------------------------------------------------------------

    def _current_assets(self) -> dict[str, dict]:
        raw = self._assets
        if raw is None:
            return {}
        resolved = raw() if callable(raw) else raw
        out: dict[str, dict] = {}
        for name, asset in resolved.items():
            content = _to_bytes(asset.get("content", b""))
            sha = asset.get("sha256") or hashlib.sha256(content).hexdigest()
            self.stats["assetContentHash"][name] = sha
            out[name] = {**asset, "content": content, "sha256": sha}
        return out

    def _serve_asset(self, name: str, headers: dict[str, str]) -> Response:
        if not name or ".." in name or "/" in name or "\\" in name:
            return json_response(400, {"error": "bad asset path"})
        asset = self._current_assets().get(name)
        if not asset:
            return json_response(404, {"error": "asset not found"})
        content = _to_bytes(asset["content"])
        etag = asset.get("etag") or f'"{asset["sha256"]}"'
        base_headers = {
            "content-type": asset.get("contentType") or asset.get("content_type") or "application/octet-stream",
            "etag": etag,
            "cache-control": "no-cache",
            "vary": "Accept-Encoding",
        }
        base_headers.update({k.lower(): v for k, v in (asset.get("headers") or {}).items()})
        if_none_match = next((v for k, v in headers.items() if k.lower() == "if-none-match"), None)
        if if_none_match == etag:
            self.stats["assetNotModified"] += 1
            return Response(304, base_headers, b"")
        accept = next((v for k, v in headers.items() if k.lower() == "accept-encoding"), "")
        body = content
        compress = self._compress or {}
        br = compress.get("br")
        gz = compress.get("gzip")
        if "br" in accept and br is not None:
            body = br(content)
            base_headers["content-encoding"] = "br"
        elif "gzip" in accept:
            body = gz(content) if gz is not None else gzip.compress(content)
            base_headers["content-encoding"] = "gzip"
        base_headers["content-length"] = str(len(body))
        self.stats["assetDownloads"] += 1
        return Response(200, base_headers, body)

    # -- routing -------------------------------------------------------------------

    def _invoke_route(self, route: Route, ctx: RouteContext) -> Response:
        result = route.handler(ctx)
        if isinstance(result, Response):
            return result
        if result is None:
            return json_response(200, {"ok": True})
        if isinstance(result, dict):
            status = int(result.get("status", 200))
            headers = result.get("headers") or {}
            if "body" not in result:
                return Response(status, {k.lower(): v for k, v in headers.items()}, b"")
            body = result["body"]
            if isinstance(body, bytes):
                out_headers = {"content-type": "application/octet-stream", **headers}
                return Response(status, {k.lower(): v for k, v in out_headers.items()}, body)
            return json_response(status, body, headers)
        return json_response(200, result)

    def _dispatch_subrequest(self, sub: Any) -> dict:
        if not isinstance(sub, dict) or not isinstance(sub.get("path"), str):
            return {"status": 400, "error": "invalid batch request"}
        method = str(sub.get("method") or "GET").upper()
        path = sub["path"]
        if not path.startswith("/") or path.startswith("//"):
            return {"status": 400, "error": "invalid batch path"}
        parsed = urlparse(f"http://batch.local{path}")
        try:
            if parsed.path == "/panels/v1/settings":
                if method == "PATCH":
                    patch = sub.get("body", {})
                    if not isinstance(patch, dict):
                        return {"status": 400, "error": "invalid body"}
                    return {"status": 200, "body": self.update_settings(patch, "batch")}
                if method == "GET":
                    return {"status": 200, "body": self.get_settings()}
                return {"status": 405, "error": "method not allowed"}
            if parsed.path == "/panels/v1/manifest" and method == "GET":
                return {"status": 200, "body": self.get_manifest()}
            if parsed.path == "/panels/v1/poll" and method == "GET":
                return {"status": 200, "body": self._poll(parsed)}
            route = find_route(self._routes, method, parsed.path)
            if route is not None:
                body = sub.get("body")
                text = "" if body is None else json.dumps(body)
                ctx = RouteContext(
                    method=method,
                    path=parsed.path,
                    url=parsed,
                    headers={},
                    body=body if body is not None else {},
                    text=text,
                    robot=self,
                )
                result = route.handler(ctx)
                if isinstance(result, Response):
                    try:
                        payload = json.loads(result.body.decode("utf-8")) if result.body else None
                    except Exception:
                        payload = result.body.decode("utf-8", "replace")
                    if 200 <= result.status < 400:
                        out = {"status": result.status}
                        if payload is not None:
                            out["body"] = payload
                        return out
                    error = payload.get("error") if isinstance(payload, dict) else None
                    out = {"status": result.status, "error": str(error or payload or "request failed")}
                    if payload is not None:
                        out["body"] = payload
                    return out
                if result is None:
                    return {"status": 200, "body": {"ok": True}}
                status = int(result.get("status", 200))
                if status >= 400:
                    body_out = result.get("body", {})
                    error = body_out.get("error") if isinstance(body_out, dict) else None
                    out = {"status": status, "error": str(error or "request failed")}
                    if "body" in result:
                        out["body"] = body_out
                    return out
                return {"status": status, "body": result.get("body")}
            return {"status": 404, "error": f"batch target not found: {parsed.path}"}
        except Exception as error:  # pragma: no cover - defensive isolation
            return {"status": 500, "error": str(error)}

    def _poll(self, url: Any) -> dict:
        query = parse_qs(url.query)
        raw = query.get("topics", [""])[0]
        topics = [t.strip() for t in raw.split(",") if t.strip()]
        providers = self._topics() if callable(self._topics) else (self._topics or {})
        values: dict[str, Any] = {}
        for topic in topics:
            provider = providers.get(topic)
            if provider is None:
                continue
            try:
                values[topic] = provider(self, topic)
            except TypeError:
                values[topic] = provider(topic)
        return {"values": values}

    def _dispatch(
        self,
        method: str,
        url: Any,
        headers: dict[str, str],
        text: str,
        body: Any,
    ) -> Response:
        path = url.path
        if path == "/panels/v1/info" and method == "GET":
            return json_response(200, self.get_info())

        route_ctx = RouteContext(method, path, url, headers, body, text, self)

        public_route = find_route(self._routes, method, path, True)
        if public_route is not None:
            return self._invoke_route(public_route, route_ctx)

        if path == "/panels/v1/auth/login" and method == "POST":
            status, payload = self._handle_login(body)
            return json_response(status, payload)

        if path.startswith("/panels/v1/assets/") and method == "GET":
            if not self.is_authorized(headers):
                self.stats["authFailures"] += 1
                return json_response(401, {"error": "unauthorized"})
            from urllib.parse import unquote

            name = unquote(path[len("/panels/v1/assets/") :])
            return self._serve_asset(name, headers)

        if not self.is_authorized(headers):
            self.stats["authFailures"] += 1
            return json_response(401, {"error": "unauthorized"})

        if path == "/panels/v1/manifest" and method == "GET":
            return json_response(200, self.get_manifest())

        if path == "/panels/v1/settings":
            if method == "GET":
                return json_response(200, self.get_settings())
            if method == "PATCH":
                if not isinstance(body, dict):
                    return json_response(400, {"error": "invalid body"})
                return json_response(200, self.update_settings(body, "http"))
            return json_response(405, {"error": "method not allowed"})

        if path == "/panels/v1/batch":
            self.stats["batchAttempts"] += 1
            info = self.get_info()
            if not info.get("capabilities", {}).get("batch"):
                return json_response(405, {"error": "batching disabled on this robot"})
            if method != "POST":
                return json_response(405, {"error": "method not allowed"})
            if not isinstance(body, list):
                return json_response(400, {"error": "batch body must be an array"})
            self.stats["batchCalls"] += 1
            self.stats["batchSubrequestCount"] += len(body)
            self.stats["batchPaths"].append(
                [s.get("path") if isinstance(s, dict) else None for s in body]
            )
            if len(self.stats["batchPaths"]) > 100:
                self.stats["batchPaths"].pop(0)
            responses = []
            for index, sub in enumerate(body):
                result = self._dispatch_subrequest(sub)
                sub_id = sub.get("id") if isinstance(sub, dict) else None
                responses.append({"id": sub_id if sub_id is not None else f"s{index}", **result})
            return json_response(200, responses)

        if path == "/panels/v1/publish" and method == "POST":
            if not isinstance(body, dict) or not isinstance(body.get("topic"), str):
                return json_response(400, {"error": "topic required"})
            self.publish(body["topic"], body.get("payload"), "http")
            return json_response(200, {"ok": True})

        if path == "/panels/v1/poll" and method == "GET":
            return json_response(200, self._poll(url))

        protected = find_route(self._routes, method, path, False)
        if protected is not None:
            return self._invoke_route(protected, route_ctx)

        return json_response(404, {"error": "not found"})

    def _with_cors(self, response: Response, headers: dict[str, str]) -> Response:
        merged = dict(response.headers)
        origin = next((v for k, v in headers.items() if k.lower() == "origin"), "*")
        merged.update(
            {
                "access-control-allow-origin": origin,
                "access-control-allow-headers": "authorization, content-type, accept, if-none-match",
                "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
                "access-control-expose-headers": "etag,content-encoding,content-type",
            }
        )
        return Response(response.status, merged, response.body)

    def handle_request(
        self,
        method: str,
        target: str,
        headers: dict[str, str] | None = None,
        body: bytes | str = b"",
    ) -> Response:
        method = method.upper()
        normalized_headers = {str(k).lower(): str(v) for k, v in (headers or {}).items()}
        if method == "OPTIONS":
            return self._with_cors(Response(204), normalized_headers)
        url = urlparse(target if "://" in target else f"http://robot.local{target}")
        self.stats["totalRequests"] += 1
        self.stats["requestCounts"][url.path] = self.stats["requestCounts"].get(url.path, 0) + 1

        if isinstance(body, str):
            raw_bytes = body.encode("utf-8")
        elif isinstance(body, (bytes, bytearray)):
            raw_bytes = bytes(body)
        elif body is None:
            raw_bytes = b""
        else:
            raw_bytes = json.dumps(body, separators=(",", ":")).encode("utf-8")
        text = raw_bytes.decode("utf-8", "replace") if raw_bytes else ""
        parsed_body: Any = {}
        if text:
            try:
                parsed_body = json.loads(text)
            except Exception:
                parsed_body = None

        def run() -> Response:
            try:
                return self._dispatch(method, url, normalized_headers, text, parsed_body)
            except Exception as error:
                return json_response(500, {"error": str(error)})

        try:
            if self._around is not None:
                response = self._around(
                    {"method": method, "path": url.path, "url": url}, run
                )
            else:
                response = run()
        except Exception as error:
            response = json_response(500, {"error": str(error)})
        return self._with_cors(response, normalized_headers)

    # -- publish / websocket -------------------------------------------------------

    def publish(self, topic: str, payload: Any, source: str = "http") -> None:
        self.stats["publishes"] += 1
        self.stats["lastPublish"] = {"topic": topic, "payload": payload, "ts": _now_ms()}
        if self._on_publish is not None:
            self._on_publish(topic, payload, {"robot": self, "source": source})
        self.emit_event(topic, payload, throttle=False)

    def broadcast(self, frame: dict) -> None:
        for session in list(self._sessions):
            if session.authenticated:
                session.send(frame)

    def notify(self, message: str, level: str = "info") -> None:
        self.broadcast({"type": "notification", "message": message, "level": level})

    def broadcast_assets_changed(self, assets_version: str, override: bool = False) -> None:
        if override:
            self.set_assets_version(assets_version)
        self.broadcast({"type": "assets.changed", "assetsVersion": assets_version})

    def _client_interval(self, session: "WsSession", info: dict) -> int:
        base = self._ws_interval_base_ms.get(session.context.get("latencyMode", "full"), 100)
        effective = float("inf")
        robot_max = info.get("limits", {}).get("maxTelemetryHz")
        override = (session.context.get("overrides") or {}).get("maxTelemetryHz")
        if isinstance(robot_max, (int, float)) and robot_max > 0:
            effective = robot_max
        if isinstance(override, (int, float)) and override > 0:
            effective = min(effective, override)
        if effective == float("inf"):
            return base
        return max(base, int(-(-1000 // max(0.001, effective))))

    def emit_event(self, topic: str, payload: Any, *, throttle: bool = True) -> None:
        info = self.get_info()
        now = _now_ms()
        for session in list(self._sessions):
            if not session.authenticated or topic not in session.topics:
                continue
            if session.context_received and topic not in session.context.get("activeTopics", []):
                continue
            if throttle:
                interval = self._client_interval(session, info)
                last = session.last_sent.get(topic, 0)
                if now - last < interval:
                    continue
                session.last_sent[topic] = now
            session.send({"type": "event", "topic": topic, "payload": payload, "ts": now})

    def attach_ws_session(
        self,
        send: Callable[[dict], None],
        close: Callable[[int, str], None] | None = None,
    ) -> "WsSession":
        session = WsSession(self, send, close)
        self._sessions.add(session)
        self.stats["wsConnections"] += 1
        return session

    def detach_ws_session(self, session: "WsSession") -> None:
        self._sessions.discard(session)


class WsSession:
    def __init__(
        self,
        robot: PanelsRobot,
        send: Callable[[dict], None],
        close: Callable[[int, str], None] | None = None,
    ):
        self.robot = robot
        self.id = robot._next_client_id
        robot._next_client_id += 1
        self._send_raw = send
        self._close = close
        self.authenticated = robot._auth_mode() == "none"
        self.topics: set[str] = set()
        self.context: dict = {"latencyMode": "full", "visibleWidgets": [], "activeTopics": []}
        self.context_received = False
        self.last_sent: dict[str, int] = {}
        self.closed = False

    def send(self, frame: dict) -> None:
        try:
            self._send_raw(frame)
            self.robot.stats["eventsSent"] += 1
        except Exception:
            pass

    def _close_unauthorized(self) -> None:
        self.robot.stats["authFailures"] += 1
        self.send({"type": "error", "message": "unauthorized"})
        self.closed = True
        if self._close is not None:
            try:
                self._close(4401, "unauthorized")
            except Exception:
                pass
        self.robot.detach_ws_session(self)

    def _valid_ws_credential(self, frame: dict) -> bool:
        mode = self.robot._auth_mode()
        if mode == "none":
            return True
        if mode == "key":
            return isinstance(frame.get("key"), str) and self.robot._valid_key(frame["key"])
        if mode == "account":
            return isinstance(frame.get("token"), str) and self.robot._valid_token(frame["token"])
        return False

    def receive_text(self, raw: str | bytes) -> None:
        try:
            text = raw.decode("utf-8") if isinstance(raw, bytes) else raw
            frame = json.loads(text)
        except Exception:
            self.send({"type": "error", "message": "invalid JSON frame"})
            return
        if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
            return
        if frame["type"] == "auth":
            if not self._valid_ws_credential(frame):
                self._close_unauthorized()
                return
            self.authenticated = True
            return
        if not self.authenticated:
            self._close_unauthorized()
            return
        validation = validate_ws_frame(frame)
        if not validation.valid:
            self.send({"type": "error", "message": "; ".join(validation.errors) or "invalid frame"})
            return
        ftype = frame["type"]
        if ftype == "subscribe":
            self.topics.add(frame["topic"])
            self.send({"type": "subscribed", "topic": frame["topic"]})
        elif ftype == "unsubscribe":
            self.topics.discard(frame["topic"])
            self.send({"type": "unsubscribed", "topic": frame["topic"]})
        elif ftype == "publish":
            self.robot.publish(frame["topic"], frame.get("payload"), "ws")
        elif ftype == "client.context":
            ctx = frame["context"]
            self.context = {
                "latencyMode": ctx.get("latencyMode", "full"),
                **({"overrides": ctx["overrides"]} if "overrides" in ctx else {}),
                "visibleWidgets": list(ctx.get("visibleWidgets") or []),
                "activeTopics": list(ctx.get("activeTopics") or []),
            }
            self.context_received = True
            self.robot.stats["contextUpdates"] += 1
            self.robot.stats["contextHistory"].append(dict(self.context))
            if len(self.robot.stats["contextHistory"]) > 100:
                self.robot.stats["contextHistory"].pop(0)
            if self.robot._on_context is not None:
                self.robot._on_context(dict(self.context), self)

    def close(self) -> None:
        self.closed = True
        self.robot.detach_ws_session(self)

    def info(self) -> dict:
        return {
            "id": self.id,
            "topics": sorted(self.topics),
            "context": dict(self.context),
            "contextReceived": self.context_received,
        }


def ws_accept_key(sec_websocket_key: str) -> str:
    """RFC 6455 Sec-WebSocket-Accept value (shared by stdlib/ASGI WebSocket adapters)."""
    magic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    digest = hashlib.sha1((sec_websocket_key + magic).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")
