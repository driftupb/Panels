"""Generic Panels Python client SDK."""

from .batcher import RequestBatcher, request_key
from .client import (
    FetchResponse,
    PanelsClient,
    normalize_address,
    stdlib_fetch,
    to_websocket_url,
)
from .errors import AuthError, BatchRequestError, HttpError, NetworkError, RequestTimeoutError
from .limiter import ConcurrencyLimiter

__all__ = [
    "PanelsClient",
    "FetchResponse",
    "normalize_address",
    "to_websocket_url",
    "stdlib_fetch",
    "RequestBatcher",
    "request_key",
    "ConcurrencyLimiter",
    "HttpError",
    "AuthError",
    "NetworkError",
    "RequestTimeoutError",
    "BatchRequestError",
]
