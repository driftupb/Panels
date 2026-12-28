---
name: panels-port
description: Port any robot codebase (Python, Rust, C/C++, Node/Bun, ROS2, Arduino, MicroPython, Embassy) to the Generic Panels protocol. Inspects the robot tier and interfaces, adds /panels/v1/* endpoints, auth, discovery, batching, visibility/latency hooks, zero-JS declarative widgets or an @panels/sdk widget project, hot-reload, and validates end-to-end.
---

# Porting a robot to Generic Panels

This skill turns an existing robot codebase into a Panels-compatible robot. Always work in the
robot's own repository; Panels only needs a manifest and the `/panels/v1/*` HTTP (+ optional WS) API.

## 1. Inspect the robot

Determine the hardware/software tier and what is already available:

1. **Compute tier**
   - **Full / Edge Linux**: PC, web server, Jetson, Raspberry Pi, ROS2, Node/Bun/Python/Rust services.
     Can serve gzipped ES modules, WebSocket, batching, mDNS, and high concurrency.
   - **Constrained MCU**: ESP32, RP2040-W, STM32, MicroPython, Embassy, bare-metal C/Rust.
     Prefer static/declarative manifest widgets and the compact UDP beacon; keep sockets and JSON small.
2. **Existing interfaces to map into Panels**
   - Telemetry topics (battery, IMU, odometry, sensors, logs) -> `event` topics.
   - Control endpoints (drive, actions, calibration, settings) -> `publish`, `POST /actions/*`,
     `settingsSchema` fields (`boolean`, `number`, `range`, `string`, `select`, `action`).
   - Camera/media streams -> `camera` topic or static assets; declare `topics` on widgets.
   - Configuration -> typed `settingsSchema` sections with defaults.
3. Note limits: max concurrent sockets (e.g. lwIP budget of 2), max telemetry rate, whether WS/compression
   is realistic, and whether an external `assetsBaseUrl` (CDN/robot web server) is better for bundles.

## 2. Implement the protocol contract

All endpoints live under `/panels/v1/`:

- `GET /panels/v1/info` — **unauthenticated lightweight probe**
  ```json
  {
    "id": "robot-01", "name": "Rover Alpha",
    "edition": "Rover Edition",
    "icon": "/panels/v1/assets/icon.svg",
    "transport": "http", "protocolVersion": 1, "assetsVersion": "v1",
    "auth": { "mode": "none" },
    "capabilities": { "ws": true, "batch": true, "settings": true, "declarativeOnly": false },
    "limits": { "maxConcurrentRequests": 6, "maxTelemetryHz": 60 }
  }
  ```
  `edition` is required and names the Panels logo subtitle shown while connected (e.g. `"Rover Edition"`).
- `POST /panels/v1/auth/login` for `account` mode: `{username,password} -> {token,expiresAt?}`.
  Use `none` for trusted LANs, `key` for `Authorization: Bearer <key>`, `account` for JWT/session tokens.
  Return `401` on missing/expired credentials; Panels prompts cleanly for re-auth.
- `GET /panels/v1/manifest` — `assetsVersion`, optional `assetsBaseUrl`, `assets[]`
  (`path`, `sha256` optional, `kind: bundle|style|icon|static`), `widgets[]`, `navlets[]`,
  `templates[]`, `settingsSchema`. Validate it with `validateManifest` from `@panels/sdk`.
- `GET /panels/v1/assets/*` — supports `ETag`/`304` and `gzip`/`br` where available.
- `GET/PATCH /panels/v1/settings` — read and update typed settings values.
- `POST /panels/v1/batch` — array of `{id,method,path,body?}` -> array of
  `{id,status,body?,error?}`; partial failures are isolated per sub-request. Return `405` if
  `capabilities.batch` is false.
- `WS /panels/v1/ws` — frames:
  - client: `subscribe`, `unsubscribe`, `publish`, `client.context`
  - server: `event`, `subscribed`, `unsubscribed`, `assets.changed`, `settings.changed`, `notification`, `error`
  - For `ws: false`, implement `GET /panels/v1/poll?topics=a,b` returning
    `{ "values": { "topic": payload } }` and `POST /panels/v1/publish`.
- **Auth on WS**: browsers cannot set custom headers. After the socket opens, Panels sends
  `{"type":"auth","key":"..."}` or `{"type":"auth","token":"..."}` as the first frame; accept the
  upgrade, validate that frame before streaming, and reply with `{"type":"error","message":"unauthorized"}`
  then close code `4401` on failure. Never put credentials in query strings/logs.
- **client.context**: respect `latencyMode` (`full`, `balanced`, `low-bandwidth`, `minimal`) and
  `overrides.maxTelemetryHz`; only emit events for topics currently in `activeTopics` (and visible
  widgets). This is how edge devices avoid streaming off-screen widgets.

## 3. Discovery (LAN)

Advertise the robot through either or both:

- **UDP beacon** (recommended for MCUs): every 0.5–2s send a compact JSON packet to UDP port
  `47777` (configurable with `PANELS_DISCOVERY_PORT`):
  ```json
  {
    "t": "panels.beacon", "id": "mcu-01", "name": "Pico Node", "port": 8080,
    "transport": "http", "protocolVersion": 1, "assetsVersion": "mcu-1",
    "edition": "Pico Edition",
    "auth": { "mode": "none" },
    "capabilities": { "ws": false, "batch": false, "settings": true, "declarativeOnly": true },
    "limits": { "maxConcurrentRequests": 2, "maxTelemetryHz": 5 },
    "icon": "/panels/v1/assets/icon.svg", "ttlMs": 2500
  }
  ```
- **mDNS / DNS-SD** service `_panels._tcp.local` with TXT keys `id`, `name`, `edition`,
  `transport`, `assetsVersion`, `authMode`, `ws`, `batch`, `settings`, `declarativeOnly`,
  `maxConcurrentRequests`, `maxTelemetryHz`, `ttlMs`, `icon`, `description`, and an SRV record
  pointing at the robot host/port.

## 4. Build the UI

### Embedded / zero-JS (MCU)

Declare widgets and navlets as `builtin` entries with declarative `config`:

- widgets: `telemetry` (metrics list), `plot` (topic/field/min/max/samples), `controls`
  (buttons publishing topic/payload), `joystick` (virtual joystick topic)
- navlets: `workspaces`, `connection`, `badge` (label/topic/field/unit)
- templates: grid layout groups (`x,y,w,h` on a 36x12 grid = six 12x6 workspaces) and navlets

No JavaScript bundle is required.

### Full compute (Svelte / React / Vanilla)

1. Scaffold `panels-ui/` in the robot repo:
   ```bash
   npm create vite@latest panels-ui -- --template vanilla-ts
   npm install @panels/sdk
   npm install -D @sveltejs/vite-plugin-svelte svelte   # or @vitejs/plugin-react react react-dom
   ```
2. Create `panels-ui/vite.config.ts`:
   ```ts
   import { panelsConfig } from "@panels/sdk/vite"
   export default panelsConfig(import.meta.url, {
     framework: "svelte", // or "react" | "vanilla"
     entry: "index.ts",
     outDir: "../public/panels-assets",
     fileName: "widgets.js",
   })
   ```
3. Export `panelsApiVersion = 1` and `mount` (or `mounts = { name: mount }`) that render using
   `PanelsWidgetContext`; tear down subscriptions/roots in `destroy()`.
4. Measure and set `sha256` for each asset in the manifest, serve styles as `kind: "style"`.
5. Add widgets/navlets/templates to `manifest()` and rebuild before changing `assetsVersion`.

## 5. Hot reload & validation

- Trigger `assets.changed` with the new `assetsVersion` over WS whenever builds change (or let
  Panels detect a newer `assetsVersion` on reconnect). Panels downloads only changed assets, loads
  new bundles with cache-busted URLs, and remounts active widgets without losing layout.
- Verify with the real app:
  1. Run the robot, open Panels, confirm discovery or manual address auto-detects name/icon/tier.
  2. Connect, check telemetry/controls, and inspect server counters: concurrent requests must never
     exceed `limits.maxConcurrentRequests`.
  3. Toggle Latency Mode and switch workspaces: confirm `client.context` and `activeTopics` update
     and off-screen topics stop streaming.
  4. Change a setting through Panels and confirm the robot applies it (and emits `settings.changed`).
  5. Bump `assetsVersion`: confirm only changed assets download and widgets remount in place.
  6. Stop the robot and reload Panels: confirm the cached dashboard is viewable offline and
     reconnects cleanly when the robot returns.
  7. For auth modes, test missing/wrong credentials, login persistence across reload, and `401`
     re-auth prompts.

Reference implementations: `examples/demo-robot` (Svelte + React widgets, WS, batch, auth modes)
and `examples/mcu-robot` (zero-JS declarative, HTTP polling, concurrency limit 2).
