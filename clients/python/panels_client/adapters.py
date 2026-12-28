"""Optional third-party adapters (httpx HTTP transport, websockets sync client).

The base client is stdlib-only; import these helpers when those packages are
installed to get keep-alive/httpx integration or full WebSocket streaming.
"""

from __future__ import annotations

from typing import Any

from .client import FetchResponse, PanelsClient


def httpx_fetch(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | str | None = None,
    timeout: float = 15,
) -> FetchResponse:
    import httpx  # type: ignore

    with httpx.Client(timeout=timeout, follow_redirects=True) as client:
        response = client.request(method, url, headers=headers or {}, content=body)
        return FetchResponse(
            response.status_code,
            {k.lower(): v for k, v in response.headers.items()},
            response.content,
        )


def websockets_connection(url: str, *, open_timeout: float = 5) -> Any:
    from websockets.sync.client import connect  # type: ignore

    return connect(url, open_timeout=open_timeout)


def make_httpx_client(*, websockets: bool = False, **kwargs: Any) -> PanelsClient:
    factory = websockets_connection if websockets else None
    return PanelsClient(fetch=httpx_fetch, websocket_factory=factory, **kwargs)
