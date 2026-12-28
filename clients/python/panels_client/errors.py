from __future__ import annotations


class HttpError(Exception):
    def __init__(self, status: int, body=None, message: str | None = None):
        super().__init__(message or f"HTTP {status}")
        self.status = status
        self.body = body


class AuthError(Exception):
    def __init__(self, kind: str, message: str | None = None, status: int = 401):
        default = {
            "key": "API key required",
            "account": "Login required",
        }.get(kind, "Unauthorized")
        super().__init__(message or default)
        self.kind = kind
        self.status = status


class NetworkError(Exception):
    pass


class RequestTimeoutError(Exception):
    def __init__(self, ms: float):
        super().__init__(f"Request timed out after {ms:g}ms")
        self.ms = ms


class BatchRequestError(Exception):
    def __init__(self, message: str, status: int = 500, body=None):
        super().__init__(message)
        self.status = status
        self.body = body
