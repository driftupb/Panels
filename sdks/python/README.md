# panels-sdk (Python)

Robot-side Generic Panels SDK, pure stdlib by default:

```python
from panels_sdk import PanelsRobot, make_info, make_manifest, declarative_widget, ...
from panels_sdk.adapters.stdlib import StdlibServer

robot = PanelsRobot(info, manifest, topics={"telemetry": lambda robot, topic: {"battery": 90}})
server = StdlibServer(robot, "0.0.0.0", 4100, discovery={"enabled": True})
server.serve_forever()
```

- `panels_sdk.protocol` — types, validators and declarative manifest/info/beacon builders.
- `panels_sdk.robot` — transport-neutral `PanelsRobot` core (HTTP, batch, auth, poll/publish, settings, WS sessions, stats).
- `panels_sdk.adapters.stdlib` — zero-dependency HTTP polling adapter + UDP beacon.
- `panels_sdk.adapters.asgi` — ASGI app with WebSocket support (works with uvicorn/Starlette/FastAPI).

Tests: `PYTHONPATH=sdks/python python3 -m unittest discover -s sdks/python/tests -v`

Example robot: `PYTHONPATH=sdks/python python3 examples/python-robot/server.py`
Env: `PANELS_HOST`, `PANELS_PORT`, `PANELS_AUTH_MODE` (`none`/`key`/`account`),
`PANELS_KEY`, `PANELS_USERNAME`, `PANELS_PASSWORD`, optional `PANELS_BEACON_PORT`.
The ASGI adapter's WebSocket auth/subscribe/event flow is covered by
`sdks/python/tests/test_robot.py::AsgiAdapterTests`.
