from __future__ import annotations

import threading
from collections import deque
from typing import Callable, TypeVar

T = TypeVar("T")


class ConcurrencyLimiter:
    """FIFO concurrency limiter honoring ``limits.maxConcurrentRequests``."""

    def __init__(self, limit: int = 6):
        self._limit = max(1, int(limit))
        self._active = 0
        self._peak = 0
        self._waiters: deque[threading.Event] = deque()
        self._cond = threading.Condition()

    @property
    def max(self) -> int:
        return self._limit

    @property
    def active_count(self) -> int:
        with self._cond:
            return self._active

    @property
    def pending_count(self) -> int:
        with self._cond:
            return len(self._waiters)

    @property
    def peak_count(self) -> int:
        with self._cond:
            return self._peak

    def set_limit(self, limit: int) -> None:
        with self._cond:
            self._limit = max(1, int(limit))
            self._wake()

    def _wake(self) -> None:
        while self._waiters and self._active < self._limit:
            waiter = self._waiters.popleft()
            self._active += 1
            if self._active > self._peak:
                self._peak = self._active
            waiter.set()

    def run(self, task: Callable[[], T]) -> T:
        event = threading.Event()
        with self._cond:
            if self._active < self._limit and not self._waiters:
                self._active += 1
                if self._active > self._peak:
                    self._peak = self._active
                granted = True
            else:
                self._waiters.append(event)
                granted = False
        if not granted:
            event.wait()
        try:
            return task()
        finally:
            with self._cond:
                self._active -= 1
                self._wake()
                self._cond.notify_all()
