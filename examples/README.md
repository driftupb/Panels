# Example Robots

Both examples are dependency-light Node HTTP servers that implement the Panels wire protocol.

## Demo Robot (full compute tier)

```bash
bun run --cwd examples/demo-robot build   # rebuild Svelte/React widget bundles into public/assets
node examples/demo-robot/server.mjs
```

Environment overrides: `PORT` (4101), `ROBOT_ID` (`demo-robot`), `ROBOT_NAME`, `AUTH_MODE`
(`none` | `key` | `account`), `PANELS_KEY`, `PANELS_USER`, `PANELS_PASS`, `BROADCAST` (`0` disables
UDP beacons), `DISCOVERY_PORT` (47777), `EXTERNAL_ASSETS_BASE_URL`.

Endpoints include `/panels/v1/info`, `/auth/login`, `/manifest`, `/assets/*` (ETag + gzip/br),
`/settings` (GET/PATCH), `/batch`, `/poll`, `/publish`, `/actions/*`, `/status` and
`WS /panels/v1/ws`. Test controls: `POST /panels/v1/_test/bump-assets` (emits `assets.changed`),
`POST /_test/notification`, `POST /_test/expire-tokens`, `GET /_test/stats`.

## MCU Robot (embedded tier)

```bash
node examples/mcu-robot/server.mjs
```

`ws: false`, `batch: false`, `maxConcurrentRequests: 2`, `maxTelemetryHz: 5`, zero-JS declarative
widgets (`telemetry`, `plot`, `controls`, `joystick`) and navlet (`badge`). Supports
`GET /panels/v1/poll?topics=...` polling, `POST /panels/v1/publish`, settings PATCH, ETag assets and
`GET /panels/v1/_test/stats` (concurrency/peak/poll stats). `EXTERNAL_ASSETS_BASE_URL` exercises the
manifest `assetsBaseUrl` path.
