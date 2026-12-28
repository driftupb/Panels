# Example Robots

Dependency-light robots implementing the Panels wire protocol in every supported SDK.
All servers accept `PORT`/`HOST`-style environment configuration and expose
`/panels/v1/info` for readiness checks.

## TypeScript Demo Robot (full compute tier)

```bash
bun run --cwd examples/demo-robot build   # rebuild Svelte/React widget bundles into public/assets
node examples/demo-robot/server.mjs       # http://127.0.0.1:4101
```

Built on `@panels/sdk/server/node`. Environment overrides: `PORT` (4101), `HOST`, `ROBOT_ID`
(`demo-robot`), `ROBOT_NAME`, `ROBOT_EDITION` (`Demo Edition`), `AUTH_MODE` (`none` | `key` | `account`), `PANELS_KEY`,
`PANELS_USER`, `PANELS_PASS`, `BROADCAST=0` (disables UDP beacons), `DISCOVERY_PORT` (47777),
`EXTERNAL_ASSETS_BASE_URL`.

Endpoints include `/panels/v1/info`, `/auth/login`, `/manifest`, `/assets/*` (ETag + gzip/br),
`/settings` (GET/PATCH), `/batch`, `/poll`, `/publish`, `/actions/*`, `/status` and
`WS /panels/v1/ws`. Test controls: `POST /panels/v1/_test/bump-assets` (emits `assets.changed`),
`POST /panels/v1/_test/notification`, `POST /panels/v1/_test/expire-tokens`,
`GET /panels/v1/_test/stats`, `POST /panels/v1/_test/reset-stats`.

## TypeScript MCU Robot (embedded tier)

```bash
node examples/mcu-robot/server.mjs       # http://127.0.0.1:4102
```

Built on the same TS server SDK. Advertises `ws: false`, `batch: false`,
`maxConcurrentRequests: 2`, `maxTelemetryHz: 5`, `ROBOT_EDITION` (`MCU Edition`), zero-JS declarative widgets (`telemetry`,
`plot`, `controls`, `joystick`) and navlet (`badge`). Supports `GET /panels/v1/poll?topics=...`,
`POST /panels/v1/publish`, settings PATCH, ETag assets and `GET /panels/v1/_test/stats`.
`EXTERNAL_ASSETS_BASE_URL` exercises the manifest `assetsBaseUrl` path.

## Python Robot (stdlib tier)

```bash
PYTHONPATH=sdks/python python3 examples/python-robot/server.py   # http://127.0.0.1:4104
```

Serves the shared `protocol/fixtures.json` manifest/settings/assets (HTTP polling, batching,
key/account auth, UDP beacon optional). Env: `PANELS_HOST`, `PANELS_PORT`, `PANELS_AUTH_MODE`,
`PANELS_KEY`, `PANELS_USERNAME`, `PANELS_PASSWORD`, `PANELS_BEACON_PORT`,
`PANELS_BEACON_TARGET`. `examples/python-robot/server.py` also exposes `build_robot()`; wrap it
with `panels_sdk.adapters.asgi.asgi_app` for WebSocket support under uvicorn/Starlette.

## Classical Rust Robot (full tier, Axum)

```bash
cargo run --manifest-path examples/rust-robot/Cargo.toml          # http://127.0.0.1:4103
```

Built on `panels-sdk`: Axum HTTP + WebSocket server for the shared fixture with live telemetry
events, batching, assets/ETag/gzip, settings, key/account auth, optional UDP beacon and mDNS.
Env: `PANELS_HOST`, `PANELS_PORT`, `PANELS_AUTH_MODE`, `PANELS_KEY`, `PANELS_USERNAME`,
`PANELS_PASSWORD`, `PANELS_BEACON_PORT`/`PANELS_BEACON_TARGET`, `PANELS_MDNS=1` with
`PANELS_MDNS_IP`/`PANELS_MDNS_TARGET`. Test routes: `/panels/v1/_test/stats`,
`/panels/v1/_test/reset-stats`, `/panels/v1/_test/expire-tokens`, `/panels/v1/status`,
`/panels/v1/actions/*`.

## Embedded Rust Host Harness (MCU tier)

```bash
cargo run --manifest-path examples/rust-embedded-host/Cargo.toml  # http://127.0.0.1:4105
cargo run --manifest-path examples/rust-embedded-host/Cargo.toml -- --emit-beacon --port 4102 --host 127.0.0.1
```

Exercises the `panels-embedded` no-heap core and bounded HTTP codec over blocking TCP sockets:
`ws: false`, `batch: false`, declarative manifest, ETag asset, settings, polling
(`topics=...` client-context filtering), publish, key auth (`--key`), and UDP beacon JSON.

## Embassy Example (compile-checked)

`examples/rust-embassy-robot/` is a `no_std` library showing how a board task creates an
`embassy-net` `Stack`/`TcpSocket` and serves `panels_embedded::embassy::serve_forever`, plus
UDP beacon announcements:

```bash
cargo check --manifest-path examples/rust-embassy-robot/Cargo.toml --target thumbv7em-none-eabihf
```

## C POSIX Harness / Arduino Example

```bash
cc -std=c99 -Isdks/c/src sdks/c/src/panels.c sdks/c/src/panels_http.c \
  sdks/c/posix/panels_posix_robot.c -o /tmp/panels-c-robot
/tmp/panels-c-robot --port 4102 [--key secret]   # or --emit-beacon
```

The C POSIX harness is a host/test harness for the same embedded core library used by
`sdks/c/examples/PanelsRobot/PanelsRobot.ino` (ESP32/ESP8266 `WiFiServer`/`WiFiClient`/`WiFiUDP`).

## Cross-language Interop

```bash
bun run test:interop
```

Builds and boots the TypeScript demo/MCU, classical/embedded Rust, Python and C robots, then drives
each with the TypeScript, Python and Rust clients (including key/account auth configurations) and
checks beacon parity between C and embedded Rust.
