from __future__ import annotations

import json
import threading
from concurrent.futures import Future
from typing import Any, Callable

from .errors import BatchRequestError


def canonical_json(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, (str, int, float, bool)):
        return json.dumps(value, separators=(",", ":"))
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, dict):
        parts = []
        for key in sorted(value.keys()):
            parts.append(json.dumps(key) + ":" + canonical_json(value[key]))
        return "{" + ",".join(parts) + "}"
    return str(value)


def stable_body(body: Any) -> str:
    if body is None:
        return ""
    if isinstance(body, str):
        return body
    return canonical_json(body)


def request_key(req: dict) -> str:
    method = str(req.get("method") or "GET").upper()
    return f"{method} {req.get('path','')} {stable_body(req.get('body'))}"


class _Pending:
    def __init__(self, request: dict, future: Future):
        self.request = request
        self.future = future


class RequestBatcher:
    """Coalesces requests within a frame window and deduplicates identical keys."""

    def __init__(
        self,
        send: Callable[[list[dict]], list[dict]],
        *,
        window_ms: float = 16,
        max_batch: int = 64,
    ):
        self._send = send
        self._window_ms = window_ms
        self._max_batch = max_batch
        self._pending: dict[str, _Pending] = {}
        self._inflight: dict[str, Future] = {}
        self._lock = threading.RLock()
        self._timer: threading.Timer | None = None
        self._next_id = 0
        self.batch_calls = 0
        self.subrequest_count = 0

    def enqueue(self, req: dict) -> Future:
        key = request_key(req)
        with self._lock:
            existing = self._inflight.get(key)
            if existing is not None and not existing.done():
                return existing
            pending_existing = self._pending.get(key)
            if pending_existing is not None:
                return pending_existing.future
            future: Future = Future()
            self._next_id += 1
            request = {**req, "id": f"b{self._next_id}"}
            self._pending[key] = _Pending(request, future)
            self._inflight[key] = future
            if len(self._pending) >= self._max_batch:
                self._flush_locked()
            elif self._timer is None:
                self._timer = threading.Timer(self._window_ms / 1000.0, self._timer_fired)
                self._timer.daemon = True
                self._timer.start()
            return future

    def _timer_fired(self) -> None:
        with self._lock:
            self._timer = None
            self._flush_locked()

    def flush(self) -> None:
        with self._lock:
            self._timer = None
            self._flush_locked()

    def _flush_locked(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None
        if not self._pending:
            return
        batch = list(self._pending.values())
        self._pending.clear()
        self.batch_calls += 1
        self.subrequest_count += len(batch)
        requests = [entry.request for entry in batch]
        try:
            responses = self._send(requests)
        except Exception as error:
            for entry in batch:
                if not entry.future.done():
                    entry.future.set_exception(error if isinstance(error, Exception) else BatchRequestError(str(error)))
                self._inflight.pop(request_key(entry.request), None)
            return
        by_id: dict[str, dict] = {}
        for index, response in enumerate(responses or []):
            if not isinstance(response, dict):
                continue
            rid = response.get("id")
            if rid is not None:
                by_id[str(rid)] = response
            elif len(responses) == len(batch):
                by_id[str(requests[index]["id"])] = response
        for entry in batch:
            response = by_id.get(str(entry.request["id"]))
            self._inflight.pop(request_key(entry.request), None)
            if not response:
                entry.future.set_exception(
                    BatchRequestError(f"No batch response for {entry.request.get('path')}", 502, response)
                )
                continue
            status = response.get("status")
            if not isinstance(status, int) or not (100 <= status <= 599):
                entry.future.set_exception(BatchRequestError("Invalid batch response", 502, response))
                continue
            if response.get("error") or status >= 400 or status == 0:
                entry.future.set_exception(
                    BatchRequestError(
                        response.get("error") or f"Request failed with status {status}",
                        status,
                        response.get("body"),
                    )
                )
                continue
            entry.future.set_result(response.get("body"))

    @property
    def pending_count(self) -> int:
        with self._lock:
            return len(self._pending)
