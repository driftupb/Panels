"""Zero-dependency stdlib HTTP adapter for MCU-style/polling Panels robots.

WebSockets are intentionally not implemented here (use the ASGI adapter for
full-tier robots with realtime streams). UDP beacon discovery is included.
"""

from __future__ import annotations

import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from ..protocol import build_beacon
from ..robot import PanelsRobot


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PanelsStdlib/1.0"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Quiet by default; uncomment for debugging.
        return

    def _handle(self) -> None:
        robot: PanelsRobot = self.server.robot  # type: ignore[attr-defined]
        length = int(self.headers.get("Content-Length", "0") or "0")
        body = self.rfile.read(length) if length > 0 else b""
        headers = {k.lower(): v for k, v in self.headers.items()}
        response = robot.handle_request(self.command, self.path, headers, body)
        self.send_response(response.status)
        for key, value in response.headers.items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD" and response.body:
            self.wfile.write(response.body)

    do_GET = _handle
    do_POST = _handle
    do_PATCH = _handle
    do_PUT = _handle
    do_DELETE = _handle
    do_OPTIONS = _handle
    do_HEAD = _handle


class _HTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class UdpBeacon:
    def __init__(
        self,
        robot: PanelsRobot,
        *,
        port: int,
        discovery_port: int = 47777,
        target: str = "127.0.0.1",
        host: str = "127.0.0.1",
        interval: float = 0.5,
        ttl_ms: int = 2500,
        path: str | None = None,
    ):
        self.robot = robot
        self.port = port
        self.discovery_port = discovery_port
        self.target = target
        self.host = host
        self.interval = interval
        self.ttl_ms = ttl_ms
        self.path = path
        self._stop = threading.Event()
        self._sock: socket.socket | None = None
        self._thread: threading.Thread | None = None

    def packet(self) -> bytes:
        info = self.robot.get_info()
        beacon = build_beacon(
            info,
            self.port,
            host=self.host,
            ttl_ms=self.ttl_ms,
            path=self.path,
        )
        return json.dumps(beacon, separators=(",", ":")).encode("utf-8")

    def send_once(self) -> None:
        if self._sock is None:
            self._sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            self._sock.bind(("0.0.0.0", 0))
        self._sock.sendto(self.packet(), (self.target, self.discovery_port))

    def start(self) -> "UdpBeacon":
        def loop() -> None:
            while not self._stop.is_set():
                try:
                    self.send_once()
                except OSError:
                    pass
                self._stop.wait(self.interval)

        self._thread = threading.Thread(target=loop, name="panels-beacon", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._stop.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None

    def __enter__(self) -> "UdpBeacon":
        return self.start()

    def __exit__(self, *exc: Any) -> None:
        self.stop()


def send_udp_beacon(robot: PanelsRobot, port: int, **kwargs: Any) -> bytes:
    beacon = UdpBeacon(robot, port=port, **kwargs)
    packet = beacon.packet()
    beacon.send_once()
    beacon.stop()
    return packet


class RunningStdlibServer:
    def __init__(self, server: _HTTPServer, robot: PanelsRobot, beacon: UdpBeacon | None):
        self._server = server
        self.robot = robot
        self._beacon = beacon
        self._thread: threading.Thread | None = None

    @property
    def host(self) -> str:
        return self._server.server_address[0]

    @property
    def port(self) -> int:
        return self._server.server_address[1]

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}"

    def serve_forever(self) -> None:
        try:
            self._server.serve_forever(poll_interval=0.1)
        finally:
            self.close()

    def start(self) -> "RunningStdlibServer":
        if self._thread is None:
            self._thread = threading.Thread(
                target=self._server.serve_forever,
                kwargs={"poll_interval": 0.1},
                name="panels-stdlib",
                daemon=True,
            )
            self._thread.start()
        return self

    def close(self) -> None:
        if self._beacon is not None:
            self._beacon.stop()
        try:
            self._server.shutdown()
        except Exception:
            pass
        try:
            self._server.server_close()
        except Exception:
            pass

    def __enter__(self) -> "RunningStdlibServer":
        return self.start()

    def __exit__(self, *exc: Any) -> None:
        self.close()


class StdlibServer(RunningStdlibServer):
    """Construct and start a stdlib HTTP Panels robot server."""

    def __init__(
        self,
        robot: PanelsRobot,
        host: str = "127.0.0.1",
        port: int = 4100,
        *,
        discovery: dict | None = None,
        start: bool = True,
    ):
        httpd = _HTTPServer((host, port), _Handler)
        httpd.robot = robot  # type: ignore[attr-defined]
        actual_port = httpd.server_address[1]
        beacon = None
        if discovery and discovery.get("enabled", True):
            beacon = UdpBeacon(
                robot,
                port=actual_port,
                discovery_port=discovery.get("port", 47777),
                target=discovery.get("target", "127.0.0.1"),
                host=discovery.get("host", host if host != "0.0.0.0" else "127.0.0.1"),
                interval=discovery.get("interval", 0.5),
                ttl_ms=discovery.get("ttlMs", discovery.get("ttl_ms", 2500)),
                path=discovery.get("path"),
            )
            if start:
                beacon.start()
        super().__init__(httpd, robot, beacon)
        if start:
            self.start()


def serve_stdlib(
    robot: PanelsRobot,
    host: str = "127.0.0.1",
    port: int = 4100,
    *,
    discovery: dict | None = None,
    background: bool = False,
) -> RunningStdlibServer:
    server = StdlibServer(robot, host, port, discovery=discovery, start=True)
    if not background:
        server.serve_forever()
    return server
