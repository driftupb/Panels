# panels-client (Python)

```python
from panels_client import PanelsClient

client = PanelsClient()
info = client.connect("127.0.0.1:4100", {})
settings = client.request("/panels/v1/settings")
values = client.fetch_batched({"path": "/panels/v1/status"})
unsub = client.subscribe("telemetry", lambda payload: print(payload))
client.publish("command", {"led": "toggle"})
```

- Stdlib core: probe, auth (`none`/`key`/`account`), concurrency limiter,
  coalescing/dedup batcher, HTTP polling fallback, asset/settings calls, events.
- Optional adapters (`panels_client.adapters`): `httpx` HTTP transport and
  `websockets` realtime transport (`make_httpx_client(websockets=True)`).

Tests: `PYTHONPATH=sdks/python:clients/python python3 -m unittest discover -s clients/python/tests -v`
