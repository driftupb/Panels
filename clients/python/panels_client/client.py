"""Generic Panels Python client SDK.

Stdlib-only by default (urllib for HTTP, polling fallback); optional httpx and
websockets adapters can be passed in or created with ``panels_client.adapters``.
"""

from __future__ import annotations

import json
import socket
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import quote, urlparse, urlunparse

from panels_sdk.protocol import (
    PANELS_API_VERSION,
    assert_valid_info,
    is_compatible_protocol,
    validate_batch_response,
    validate_ws_frame,
)

from .batcher import RequestBatcher
from .errors import AuthError, BatchRequestError, HttpError, NetworkError, RequestTimeoutError
from .limiter import ConcurrencyLimiter

POLL_INTERVALS = {"full": 200, "balanced": 500, "low-bandwidth": 1000, "minimal": 2500}


@dataclass
class FetchResponse:
    status: int
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""

    def text(self) -> str:
        return self.body.decode("utf-8", "replace")

    def json(self) -> Any:
        return json.loads(self.text())


def normalize_address(address: str) -> str:
    value = (address or "").strip()
    if not value:
        raise ValueError("Address is required")
    if not value.lower().startswith(("http://", "https://")):
        value = f"http://{value}"
    parsed = urlparse(value)
    if not parsed.hostname:
        raise ValueError("Invalid address")
    path = parsed.path.rstrip("/")
    return f"{parsed.scheme}://{parsed.netloc}{path}"


def to_websocket_url(base_url: str) -> str:
    parsed = urlparse(base_url)
    scheme = "wss" if parsed.scheme == "https" else "ws"
    path = f"{parsed.path.rstrip('/')}/panels/v1/ws"
    return urlunparse((scheme, parsed.netloc, path, "", "", ""))


def stdlib_fetch(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | str | None = None,
    timeout: float = 15,
) -> FetchResponse:
    data = body.encode("utf-8") if isinstance(body, str) else body
    request = urllib.request.Request(url, data=data, method=method.upper(), headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            resp_headers = {k.lower(): v for k, v in response.headers.items()}
            return FetchResponse(response.status, resp_headers, raw)
    except urllib.error.HTTPError as error:
        raw = error.read()
        resp_headers = {k.lower(): v for k, v in (error.headers or {}).items()}
        return FetchResponse(error.code, resp_headers, raw)
    except (socket.timeout, TimeoutError) as error:
        raise RequestTimeoutError(timeout * 1000) from error
    except urllib.error.URLError as error:
        if isinstance(error.reason, (socket.timeout, TimeoutError)):
            raise RequestTimeoutError(timeout * 1000) from error
        raise NetworkError(str(error.reason)) from error
    except OSError as error:
        raise NetworkError(str(error)) from error


def _safe_body(response: FetchResponse) -> Any:
    content_type = response.headers.get("content-type", "")
    try:
        if "application/json" in content_type:
            return response.json()
        text = response.text()
        try:
            return json.loads(text)
        except Exception:
            return text
    except Exception:
        return None


class PanelsClient:
    def __init__(
        self,
        *,
        fetch: Callable[..., FetchResponse] | None = None,
        websocket_factory: Callable[[str], Any] | None = None,
        probe_timeout_s: float = 3,
        request_timeout_s: float = 15,
        batch_window_ms: float = 16,
    ):
        self.id = "http"
        self._fetch = fetch or stdlib_fetch
        self._websocket_factory = websocket_factory
        self._probe_timeout_s = probe_timeout_s
        self._request_timeout_s = request_timeout_s
        self._batch_window_ms = batch_window_ms
        self._auth_paused = False
        self._ws_intentional_close = False
        self.base_url = ""
        self.info: dict | None = None
        self.credentials: dict[str, str] = {}
        self.limiter = ConcurrencyLimiter(6)
        self.batcher = RequestBatcher(self._dispatch_batch, window_ms=batch_window_ms)
        self._ws = None
        self._ws_open = False
        self._ws_thread: threading.Thread | None = None
        self._ws_stop = threading.Event()
        self._ws_lock = threading.RLock()
        self._reconnect_attempt = 0
        self._listeners: dict[str, list[Callable[[Any], None]]] = {}
        self._listeners_lock = threading.RLock()
        self._event_handlers: list[Callable[[dict], None]] = []
        self._event_lock = threading.RLock()
        self._context: dict[str, Any] = {
            "latencyMode": "full",
            "visibleWidgets": [],
            "activeTopics": [],
        }
        self._poll_stop: threading.Event | None = None
        self._poll_thread: threading.Thread | None = None
        self._poll_lock = threading.RLock()
        self._poll_running = False
        self._sync_lock = threading.RLock()
        self.polling_requests = 0
        self.batch_requests = 0

    # -- probing / connecting ------------------------------------------------------

    def probe(self, address: str) -> dict | None:
        try:
            base_url = normalize_address(address)
        except ValueError:
            return None
        started = time.monotonic()
        try:
            response = self._fetch(
                f"{base_url}/panels/v1/info",
                "GET",
                {"accept": "application/json"},
                None,
                self._probe_timeout_s,
            )
            if not (200 <= response.status < 300):
                return None
            info = assert_valid_info(response.json())
            if info.get("transport") != self.id:
                return None
            return {
                "transport": self.id,
                "baseUrl": base_url,
                "info": info,
                "latencyMs": int(round((time.monotonic() - started) * 1000)),
            }
        except Exception:
            return None

    def connect(self, profile: dict | str, credentials: dict[str, str] | None = None) -> dict:
        address = profile if isinstance(profile, str) else profile.get("lastAddress") or profile.get("address")
        base_url = normalize_address(str(address))
        self.base_url = base_url
        self.credentials = dict(credentials or (profile.get("credentials", {}) if isinstance(profile, dict) else {}))
        self._ws_intentional_close = False
        self._auth_paused = False

        probe = self.probe(base_url)
        if not probe:
            raise NetworkError(f"No Panels robot answered at {base_url}")
        info = probe["info"]
        if not is_compatible_protocol(info):
            raise ValueError(
                f"Robot speaks Panels protocol v{info.get('protocolVersion')}; this client supports v{PANELS_API_VERSION}"
            )
        self.info = info
        self.limiter.set_limit(int(info["limits"]["maxConcurrentRequests"]))

        mode = info.get("auth", {}).get("mode", "none")
        if mode == "key" and not self.credentials.get("key"):
            raise AuthError("key", "This robot requires an API key")
        if mode == "account" and not self.credentials.get("token"):
            raise AuthError("account", "This robot requires an account login")
        if mode != "none":
            self._verify_credentials()

        self._context = {
            "latencyMode": self._context.get("latencyMode", "full"),
            **(
                {"overrides": self._context["overrides"]}
                if self._context.get("overrides") is not None
                else {}
            ),
            "visibleWidgets": [],
            "activeTopics": [],
        }
        if info.get("capabilities", {}).get("ws") and self._websocket_factory is not None:
            self._start_ws()
        return info

    def _verify_credentials(self) -> None:
        try:
            self._raw_request("/panels/v1/settings", "GET", use_limiter=False)
        except HttpError as error:
            if error.status == 401:
                mode = (self.info or {}).get("auth", {}).get("mode", "none")
                raise AuthError("account" if mode == "account" else "key", "Credentials rejected", 401)
            if error.status in (404, 405):
                return
            raise

    def login(self, username: str, password: str) -> dict:
        if not self.base_url:
            raise RuntimeError("Not connected")
        response = self._fetch(
            f"{self.base_url}/panels/v1/auth/login",
            "POST",
            {"content-type": "application/json", "accept": "application/json"},
            json.dumps({"username": username, "password": password}),
            5,
        )
        if response.status in (401, 403):
            raise AuthError("account", "Invalid username or password", response.status)
        if not (200 <= response.status < 300):
            raise HttpError(response.status, _safe_body(response))
        data = response.json()
        token = data.get("token")
        if not token:
            raise RuntimeError("Login response did not include a token")
        self.credentials["token"] = token
        self._auth_paused = False
        return {"token": token, "expiresAt": data.get("expiresAt")}

    def disconnect(self) -> None:
        self._ws_intentional_close = True
        self._ws_stop.set()
        self._stop_polling()
        was_open = self._ws_open
        with self._ws_lock:
            conn = self._ws
            self._ws = None
            self._ws_open = False
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
        thread = self._ws_thread
        self._ws_thread = None
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=0.5)
        with self._listeners_lock:
            self._listeners.clear()
        self._context = {**self._context, "activeTopics": [], "visibleWidgets": []}
        with self._sync_lock:
            pass
        self.info = None
        self.credentials = {}
        self.base_url = ""
        if was_open:
            self._emit({"type": "connection", "state": "disconnected"})

    # -- HTTP ----------------------------------------------------------------------

    def _auth_headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        mode = (self.info or {}).get("auth", {}).get("mode", "none")
        if mode == "key" and self.credentials.get("key"):
            headers["authorization"] = f"Bearer {self.credentials['key']}"
        elif mode == "account" and self.credentials.get("token"):
            headers["authorization"] = f"Bearer {self.credentials['token']}"
        elif not mode and self.credentials.get("key"):
            headers["authorization"] = f"Bearer {self.credentials['key']}"
        return headers

    def _resolve_robot_url(self, path: str) -> str:
        if not path or path.startswith("//"):
            raise ValueError("Request path must be a robot-relative path")
        if path.lower().startswith(("http://", "https://")):
            if urlparse(path).netloc != urlparse(self.base_url).netloc:
                raise ValueError("Refusing cross-origin robot request")
            return path
        if not path.startswith("/"):
            raise ValueError("Request path must start with /")
        return f"{self.base_url}{path}"

    def _fetch_response(
        self,
        url: str,
        method: str,
        headers: dict[str, str],
        body: bytes | str | None = None,
        timeout: float | None = None,
    ) -> FetchResponse:
        return self._fetch(url, method, headers, body, timeout or self._request_timeout_s)

    def _handle_unauthorized(self, response: FetchResponse) -> None:
        mode = (self.info or {}).get("auth", {}).get("mode", "none")
        if mode != "none":
            self._notify_unauthorized(mode)
            raise AuthError(
                mode,
                "Session expired, log in again" if mode == "account" else "API key rejected",
                401,
            )
        raise HttpError(401, _safe_body(response), "Unauthorized")

    def _raw_request(
        self,
        path: str,
        method: str = "GET",
        body: Any = None,
        headers: dict[str, str] | None = None,
        *,
        use_limiter: bool = True,
    ) -> Any:
        url = self._resolve_robot_url(path)

        def run() -> Any:
            request_headers = dict(headers or {})
            request_headers.update(self._auth_headers())
            request_headers.setdefault("accept", "application/json")
            payload: bytes | str | None = None
            if body is not None:
                if isinstance(body, (dict, list)):
                    payload = json.dumps(body)
                    request_headers.setdefault("content-type", "application/json")
                else:
                    payload = body
            response = self._fetch_response(url, method, request_headers, payload)
            if response.status == 401:
                self._handle_unauthorized(response)
            if not (200 <= response.status < 300):
                raise HttpError(response.status, _safe_body(response))
            if response.status == 204:
                return None
            content_type = response.headers.get("content-type", "")
            if "application/json" in content_type:
                return response.json()
            text = response.text()
            try:
                return json.loads(text)
            except Exception:
                return text

        return self.limiter.run(run) if use_limiter else run()

    def request(
        self,
        path: str,
        method: str = "GET",
        body: Any = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        return self._raw_request(path, method, body, headers)

    def fetch_asset(self, path: str, headers: dict[str, str] | None = None) -> FetchResponse:
        url = path if path.lower().startswith(("http://", "https://")) else f"{self.base_url}{path}"
        same_origin = urlparse(url).netloc == urlparse(self.base_url).netloc

        def run() -> FetchResponse:
            request_headers = dict(headers or {})
            if same_origin:
                request_headers.update(self._auth_headers())
            response = self._fetch_response(url, "GET", request_headers)
            if response.status == 401:
                self._handle_unauthorized(response)
            return response

        return self.limiter.run(run)

    # -- batching ------------------------------------------------------------------

    def fetch_batched(self, req: dict) -> Any:
        path = req.get("path") or ""
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("Batch request path must be robot-relative")
        future = self.batcher.enqueue(req)
        try:
            return future.result()
        except BatchRequestError:
            raise
        except AuthError:
            raise
        except Exception as error:
            if isinstance(error, (HttpError, ValueError)):
                raise
            raise

    def _dispatch_batch(self, requests: list[dict]) -> list[dict]:
        if (self.info or {}).get("capabilities", {}).get("batch"):
            payload = [
                {
                    "id": request["id"],
                    "method": request.get("method") or "GET",
                    "path": request["path"],
                    **({"body": request["body"]} if "body" in request else {}),
                }
                for request in requests
            ]
            self.batch_requests += 1

            def run() -> list[dict]:
                headers = {
                    "content-type": "application/json",
                    "accept": "application/json",
                    **self._auth_headers(),
                }
                response = self._fetch_response(
                    f"{self.base_url}/panels/v1/batch",
                    "POST",
                    headers,
                    json.dumps(payload),
                )
                if response.status == 401:
                    self._handle_unauthorized(response)
                if not (200 <= response.status < 300):
                    raise HttpError(response.status, _safe_body(response))
                data = response.json()
                return data if isinstance(data, list) else []

            data = self.limiter.run(run)
            if any(isinstance(item, dict) and item.get("status") == 401 for item in data):
                mode = (self.info or {}).get("auth", {}).get("mode", "none")
                if mode != "none":
                    self._notify_unauthorized(mode)
                    raise AuthError(mode, "Credentials rejected", 401)
            out = []
            for index, item in enumerate(data):
                if not isinstance(item, dict):
                    continue
                entry = dict(item)
                if entry.get("id") is None and index < len(payload):
                    entry["id"] = payload[index].get("id")
                out.append(entry)
            return out

        # Fallback for robots without batching: deduplicated (by the batcher),
        # concurrency-limited individual dispatch, isolating partial errors.
        results: list[dict] = []
        for request in requests:
            method = str(request.get("method") or "GET").upper()
            try:
                body = request.get("body")
                if method == "GET" and body is not None:
                    body = None
                response_body = self._raw_request(request["path"], method, body)
                results.append({"id": request["id"], "status": 200, "body": response_body})
            except AuthError:
                raise
            except HttpError as error:
                results.append(
                    {
                        "id": request["id"],
                        "status": error.status,
                        "error": str(error),
                        **({"body": error.body} if error.body is not None else {}),
                    }
                )
            except Exception as error:
                results.append({"id": request["id"], "status": 500, "error": str(error)})
        return results

    # -- realtime / polling --------------------------------------------------------

    def _uses_websocket(self) -> bool:
        return bool(self.info and self.info.get("capabilities", {}).get("ws") and self._websocket_factory)

    def _topic_list(self) -> list[str]:
        with self._listeners_lock:
            return list(self._listeners.keys())

    def subscribe(self, topic: str, handler: Callable[[Any], None]) -> Callable[[], None]:
        with self._listeners_lock:
            handlers = self._listeners.setdefault(topic, [])
            is_new = not handlers
            handlers.append(handler)
        if is_new:
            if self._ws_open:
                self._send_ws({"type": "subscribe", "topic": topic})
            if not self._uses_websocket() and not self._auth_paused:
                self._ensure_polling()
                self._poll_once()
            self._after_subscriptions_changed()
        active = True
        lock = threading.Lock()

        def unsubscribe() -> None:
            nonlocal active
            with lock:
                if not active:
                    return
                active = False
            with self._listeners_lock:
                current = self._listeners.get(topic)
                if not current:
                    return
                if handler in current:
                    current.remove(handler)
                if current:
                    return
                self._listeners.pop(topic, None)
            if self._ws_open:
                self._send_ws({"type": "unsubscribe", "topic": topic})
            if not self._uses_websocket():
                if not self._topic_list():
                    self._stop_polling()
                else:
                    self._ensure_polling()
            self._after_subscriptions_changed()

        return unsubscribe

    def publish(self, topic: str, payload: Any = None) -> None:
        if self._ws_open and self._uses_websocket():
            self._send_ws({"type": "publish", "topic": topic, "payload": payload})
            return
        self.request(
            "/panels/v1/publish",
            "POST",
            {"topic": topic, "payload": payload},
        )

    def _build_context(self) -> dict:
        active = self._topic_list()
        self._context = {**self._context, "activeTopics": active}
        return dict(self._context)

    def _after_subscriptions_changed(self) -> None:
        if not self.info:
            return
        ctx = self._build_context()
        if self._ws_open and self._uses_websocket():
            self._send_ws({"type": "client.context", "context": ctx})
        if not self._uses_websocket() and self._topic_list() and not self._auth_paused:
            self._ensure_polling()

    def sync_client_context(self, ctx: dict) -> None:
        self._context = {
            "latencyMode": ctx.get("latencyMode", "full"),
            **({"overrides": ctx["overrides"]} if ctx.get("overrides") is not None else {}),
            "visibleWidgets": list(ctx.get("visibleWidgets") or []),
            "activeTopics": list(ctx.get("activeTopics") or []),
        }
        if self._ws_open and self._uses_websocket():
            self._send_ws({"type": "client.context", "context": self._context})
        if not self._uses_websocket() and self._topic_list():
            self._stop_polling()
            if not self._auth_paused:
                self._ensure_polling()

    def poll_interval_ms(self) -> int:
        base = POLL_INTERVALS.get(self._context.get("latencyMode", "full"), POLL_INTERVALS["full"])
        robot_max = (self.info or {}).get("limits", {}).get("maxTelemetryHz")
        override = (self._context.get("overrides") or {}).get("maxTelemetryHz")
        effective = float("inf")
        if isinstance(robot_max, (int, float)) and robot_max > 0:
            effective = robot_max
        if isinstance(override, (int, float)) and override > 0:
            effective = min(effective, override)
        if effective == float("inf"):
            return base
        return max(base, int(-(-1000 // max(0.001, effective))))

    def _ensure_polling(self) -> None:
        with self._poll_lock:
            if self._auth_paused or not self.info or self._uses_websocket():
                return
            if self._poll_thread is not None and self._poll_thread.is_alive():
                return
            stop = threading.Event()
            self._poll_stop = stop

            def loop() -> None:
                while not stop.is_set():
                    if stop.wait(self.poll_interval_ms() / 1000.0):
                        break
                    if not self.info or self._uses_websocket() or not self._topic_list():
                        break
                    self._poll_once()

            thread = threading.Thread(target=loop, name="panels-client-poll", daemon=True)
            self._poll_thread = thread
            thread.start()

    def _stop_polling(self) -> None:
        with self._poll_lock:
            stop = self._poll_stop
            thread = self._poll_thread
            self._poll_stop = None
            self._poll_thread = None
            if stop is not None:
                stop.set()
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=0.2)

    def _poll_once(self) -> None:
        if self._poll_running or not self._topic_list():
            return
        self._poll_running = True
        self.polling_requests += 1
        try:
            topics = self._topic_list()
            query = quote(",".join(topics), safe="")
            data = self.request(f"/panels/v1/poll?topics={query}")
            values = (data or {}).get("values", {}) if isinstance(data, dict) else {}
            for topic, payload in values.items():
                with self._listeners_lock:
                    handlers = list(self._listeners.get(topic, []))
                for handler in handlers:
                    try:
                        handler(payload)
                    except Exception:
                        pass
        except Exception:
            pass
        finally:
            self._poll_running = False

    # -- websocket -----------------------------------------------------------------

    def _start_ws(self) -> None:
        if not self._websocket_factory or not self.base_url:
            return
        self._ws_stop = threading.Event()
        self._ws_thread = threading.Thread(target=self._ws_main, name="panels-client-ws", daemon=True)
        self._ws_thread.start()

    def _ws_main(self) -> None:
        while not self._ws_stop.is_set() and not self._ws_intentional_close and not self._auth_paused:
            conn = None
            close_code: int | None = None
            try:
                conn = self._websocket_factory(to_websocket_url(self.base_url))
                with self._ws_lock:
                    self._ws = conn
                    self._ws_open = True
                self._reconnect_attempt = 0
                mode = (self.info or {}).get("auth", {}).get("mode", "none")
                if mode == "key" and self.credentials.get("key"):
                    self._send_ws({"type": "auth", "key": self.credentials["key"]})
                elif mode == "account" and self.credentials.get("token"):
                    self._send_ws({"type": "auth", "token": self.credentials["token"]})
                self._send_ws({"type": "client.context", "context": self._build_context()})
                for topic in self._topic_list():
                    self._send_ws({"type": "subscribe", "topic": topic})
                self._emit({"type": "connection", "state": "connected"})
                while not self._ws_stop.is_set() and not self._ws_intentional_close and not self._auth_paused:
                    raw = conn.recv()
                    if raw is None:
                        break
                    self._handle_ws_message(raw)
            except Exception as error:
                close_code = getattr(error, "code", None)
                rcvd = getattr(error, "rcvd", None)
                if close_code is None and rcvd is not None:
                    close_code = getattr(rcvd, "code", None)
            finally:
                with self._ws_lock:
                    if self._ws is conn:
                        self._ws = None
                        self._ws_open = False
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
            if self._ws_intentional_close or self._auth_paused or self._ws_stop.is_set():
                return
            if close_code in (4401, 1008):
                mode = (self.info or {}).get("auth", {}).get("mode", "none")
                if mode != "none":
                    self._notify_unauthorized(mode)
                    return
            self._emit({"type": "connection", "state": "reconnecting"})
            delay = min(5.0, 0.25 * (2 ** min(self._reconnect_attempt, 4)))
            self._reconnect_attempt += 1
            if self._ws_stop.wait(delay):
                return

    def _send_ws(self, frame: dict) -> None:
        with self._ws_lock:
            conn = self._ws
            if conn is None or not self._ws_open:
                return
            try:
                conn.send(json.dumps(frame))
            except Exception:
                pass

    def _handle_ws_message(self, raw: Any) -> None:
        try:
            frame = json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else str(raw))
        except Exception:
            return
        if not isinstance(frame, dict):
            return
        if not validate_ws_frame(frame).valid:
            return
        ftype = frame.get("type")
        if ftype == "error":
            message = str(frame.get("message") or "")
            mode = (self.info or {}).get("auth", {}).get("mode", "none")
            if mode != "none" and any(word in message.lower() for word in ("unauthor", "auth", "token", "key")):
                self._auth_paused = True
                self._stop_polling()
                self._emit({"type": "auth.required", "kind": mode})
                with self._ws_lock:
                    conn = self._ws
                    if conn is not None:
                        try:
                            conn.close()
                        except Exception:
                            pass
                return
        if ftype == "event":
            topic = str(frame.get("topic"))
            with self._listeners_lock:
                handlers = list(self._listeners.get(topic, []))
            for handler in handlers:
                try:
                    handler(frame.get("payload"))
                except Exception:
                    pass
        elif ftype == "assets.changed":
            self._emit({"type": "assets.changed", "assetsVersion": str(frame.get("assetsVersion"))})
        elif ftype == "settings.changed":
            self._emit({"type": "settings.changed", "settings": frame.get("settings") or {}})
        elif ftype == "notification":
            self._emit(
                {
                    "type": "notification",
                    "message": str(frame.get("message")),
                    "level": frame.get("level") or "info",
                }
            )
        elif ftype == "error":
            self._emit(
                {
                    "type": "notification",
                    "message": str(frame.get("message") or "Robot error"),
                    "level": "error",
                }
            )

    # -- events / diagnostics ------------------------------------------------------

    def on_event(self, handler: Callable[[dict], None]) -> Callable[[], None]:
        with self._event_lock:
            self._event_handlers.append(handler)

        def unsubscribe() -> None:
            with self._event_lock:
                if handler in self._event_handlers:
                    self._event_handlers.remove(handler)

        return unsubscribe

    def _emit(self, event: dict) -> None:
        with self._event_lock:
            handlers = list(self._event_handlers)
        for handler in handlers:
            try:
                handler(event)
            except Exception:
                pass

    def _notify_unauthorized(self, mode: str) -> None:
        if mode == "none":
            return
        self._auth_paused = True
        self._stop_polling()
        self._ws_stop.set()
        with self._ws_lock:
            conn = self._ws
            self._ws = None
            self._ws_open = False
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
        self._emit({"type": "auth.required", "kind": mode})

    def diagnostics(self) -> dict:
        with self._ws_lock:
            ws_open = self._ws_open
        return {
            "wsOpen": ws_open,
            "activeTopics": self._topic_list(),
            "context": dict(self._context),
            "limiterPeak": self.limiter.peak_count,
            "limiterMax": self.limiter.max,
            "pollingRequests": self.polling_requests,
            "batchRequests": self.batch_requests,
            "batchCalls": self.batcher.batch_calls,
            "batchSubrequestCount": self.batcher.subrequest_count,
        }
