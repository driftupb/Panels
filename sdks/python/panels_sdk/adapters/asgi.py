"""Optional ASGI adapter (Starlette/FastAPI/uvicorn compatible, zero deps).

Supports HTTP and WebSocket endpoints, including RFC 6455 text frames,
authentication-first-frame semantics, subscriptions and server push frames.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Awaitable, Callable

from ..robot import PanelsRobot, WsSession


class PanelsASGIApp:
    def __init__(self, robot: PanelsRobot):
        self.robot = robot

    async def __call__(
        self,
        scope: dict,
        receive: Callable[[], Awaitable[dict]],
        send: Callable[[dict], Awaitable[None]],
    ) -> None:
        scope_type = scope.get("type")
        if scope_type == "lifespan":
            while True:
                message = await receive()
                if message["type"] == "lifespan.startup":
                    await send({"type": "lifespan.startup.complete"})
                elif message["type"] == "lifespan.shutdown":
                    await send({"type": "lifespan.shutdown.complete"})
                    return
        if scope_type == "http":
            await self._handle_http(scope, receive, send)
        elif scope_type == "websocket":
            await self._handle_ws(scope, receive, send)

    async def _handle_http(
        self,
        scope: dict,
        receive: Callable[[], Awaitable[dict]],
        send: Callable[[dict], Awaitable[None]],
    ) -> None:
        body_parts: list[bytes] = []
        while True:
            message = await receive()
            if message["type"] == "http.request":
                body_parts.append(message.get("body", b"") or b"")
                if not message.get("more_body", False):
                    break
            elif message["type"] == "http.disconnect":
                break
        body = b"".join(body_parts)
        headers = {
            k.decode("latin-1").lower(): v.decode("latin-1")
            for k, v in scope.get("headers", [])
        }
        path = scope.get("path", "/")
        query = scope.get("query_string", b"")
        target = path + (f"?{query.decode('latin-1')}" if query else "")
        response = await asyncio.to_thread(
            self.robot.handle_request,
            scope.get("method", "GET"),
            target,
            headers,
            body,
        )
        raw_headers = [
            (k.encode("latin-1"), v.encode("latin-1"))
            for k, v in response.headers.items()
        ]
        await send({"type": "http.response.start", "status": response.status, "headers": raw_headers})
        await send({"type": "http.response.body", "body": response.body})

    async def _handle_ws(
        self,
        scope: dict,
        receive: Callable[[], Awaitable[dict]],
        send: Callable[[dict], Awaitable[None]],
    ) -> None:
        loop = asyncio.get_running_loop()
        outgoing: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()

        def enqueue_send(frame: dict) -> None:
            loop.call_soon_threadsafe(outgoing.put_nowait, ("send", frame))

        def enqueue_close(code: int, reason: str) -> None:
            loop.call_soon_threadsafe(outgoing.put_nowait, ("close", (code, reason)))

        await send({"type": "websocket.accept"})
        session: WsSession = self.robot.attach_ws_session(enqueue_send, enqueue_close)

        async def sender() -> None:
            while True:
                kind, payload = await outgoing.get()
                if kind == "send":
                    await send({"type": "websocket.send", "text": json.dumps(payload)})
                else:
                    code, reason = payload
                    await send({"type": "websocket.close", "code": code, "reason": reason})
                    return

        async def receiver() -> None:
            while True:
                message = await receive()
                mtype = message.get("type")
                if mtype == "websocket.receive":
                    data = message.get("text")
                    if data is None and message.get("bytes") is not None:
                        await asyncio.to_thread(session.receive_text, message["bytes"])
                    elif data is not None:
                        await asyncio.to_thread(session.receive_text, data)
                elif mtype == "websocket.disconnect":
                    return

        send_task = asyncio.create_task(sender())
        recv_task = asyncio.create_task(receiver())
        try:
            done, pending = await asyncio.wait(
                {send_task, recv_task}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in pending:
                task.cancel()
            for task in pending:
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass
            for task in done:
                # Surface unexpected task exceptions during testing.
                try:
                    task.result()
                except asyncio.CancelledError:
                    pass
        finally:
            session.close()


def asgi_app(robot: PanelsRobot) -> PanelsASGIApp:
    return PanelsASGIApp(robot)
