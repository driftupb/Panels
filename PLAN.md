# Generic Panels — Architecture & Implementation Plan

## Vision

**Generic Panels** is a robot-agnostic, cross-platform native dashboard (Desktop Linux/Windows, Android Standard, and Android Nintendo Switch) with in-app updates, built with **Tauri 2** and **SvelteKit 5**.

Panels can connect to **any robot** — from full computers, web servers, Jetsons, and Raspberry Pis down to constrained embedded microcontrollers (ESP32, RP2040-W, STM32). On first connect and whenever robot assets change, Panels downloads and caches static assets locally, hot-reloads custom widgets/navlets, adapts to the robot's capabilities and settings schema, and switches cleanly between saved robots.

---

## 1. Repository Layout (`Panels/`)

Modeled on `ControlHub` (Tauri 2 + SvelteKit 5 + native Android/Switch plugins) and `agntik` (framework-agnostic ESM plugin runtime):

- `app/` — Native Panels application (SvelteKit 5 + Tauri 2)
  - `src-tauri/` — Rust backend, Tauri plugins (`http`, `remora-updater`, `native`, optional `switch-input`), plus native modules for **LAN discovery**, **on-disk asset cache**, and **saved robot profile storage**.
  - `src/lib/` — Grid/workspace layout engine, topbar, notifications, themes, global settings, robot switcher, transport registry, plugin host, unified input manager, and built-in widgets/navlets.
  - `tests/unit/` — Frontend unit & integration tests.
  - `tests/e2e/` — End-to-end Playwright test suite.
- `sdk/` (`@panels/sdk`) — Lightweight TypeScript SDK & Vite build helper (`panelsConfig(metaUrl, { framework: 'svelte' | 'react' | 'vanilla' })`, protocol/manifest/settings/transport/input types, mount helpers, `PANELS_API_VERSION`).
- `examples/demo-robot/` — Reference HTTP+WS robot server with both a **Svelte** widget and a **React** widget, schema-driven settings, latency/bandwidth adaptation, batched endpoints, and live hot-reload trigger.
- `examples/mcu-robot/` — Simulated constrained microcontroller robot (`ws: false`, `batch: false`, `maxConcurrentRequests: 2`, zero-JS declarative widgets) for testing embedded-tier behavior.
- `SKILL.md` — Agent skill that inspects any robot codebase and ports it to Panels.
- `Cargo.toml`, `RELEASE.md` — Rust workspace and cross-platform release documentation (Desktop Linux/Windows, Android Standard, Android Switch).

---

## 2. Dashboard-Side Transport Abstraction & Auto-Detection

All transport protocols are implemented natively inside Panels (`app/src/lib/transports/` + Rust helpers where native sockets are required) — **no transport plugins**.

### `TransportAdapter` Interface
- `id: string` (only `"http"` implemented initially)
- `probe(address: string): Promise<RobotProbeResult | null>` — detects whether an endpoint speaks this transport and retrieves robot metadata (`id`, `name`, `edition`, `iconUrl`, `description`, `protocolVersion`, `assetsVersion`, `auth.mode`, `capabilities`, `limits`).
- `connect(profile, credentials)` / `disconnect()`
- `request(path, init)` — authenticated HTTP/RPC call respecting `limits.maxConcurrentRequests`.
- `fetchBatched(req)` — queues concurrent requests into a single round-trip with deduplication.
- `subscribe(topic, handler)` / `publish(topic, payload)` — realtime streams (WebSocket for HTTP transport, automatic polling fallback when `capabilities.ws === false`).
- `fetchAsset(path)` — binary/text asset retrieval for the disk cache.
- `syncClientContext(ctx)` — pushes global latency mode + active/visible widget & topic subscriptions to the robot.

### Transport Registry & Auto-Detection
- Ordered list of built-in adapters (`[HttpTransport]` initially; future transports such as gRPC, ROSBridge, WebRTC, MAVLink, or Serial/BLE simply implement `TransportAdapter` and register here).
- When a user enters a manual address or selects a discovered robot, Panels probes registered adapters to auto-detect the transport protocol, robot name, icon, capabilities, and auth mode.

---

## 3. LAN Discovery, Saved Robots & Authentication

### LAN Auto-Discovery (Rust `src-tauri`)
- **Dual listener** for maximum compatibility across Linux/ROS and embedded devices:
  - **mDNS / DNS-SD** (`_panels._tcp.local.`) for Jetsons, Raspberry Pis, full computers, web servers, and ESP-IDF/Arduino with mDNS.
  - **UDP broadcast beacon** (compact ~150-byte JSON packet on a well-known port) so bare-metal C, MicroPython, or Rust Embassy microcontrollers can announce themselves with minimal code and no mDNS daemon.
- Deduplicates discovered robots by `id`, tracks online/offline transitions with staleness expiry, and emits live updates to the frontend.

### Robot List, Saved Profiles & Switching
- Persists previously connected robots (ID, name, cached icon, last address, detected transport, auth mode, credentials/token).
- Displays all discovered and saved robots in one list with live **online/offline** status indicators.
- Supports **manual address entry** (e.g. `192.168.1.50:8080`, `http://rover.local`).
- **Single active robot at a time** (no mixing widgets from different robots): switching robots cleanly disconnects the active transport, unmounts robot UI, swaps per-robot layout presets (`layout:<robot_id>`), and loads the target robot.
- **Offline viewing**: saved robots that are offline can still be opened from the local disk cache with a clear disconnected banner, allowing users to inspect layouts/presets or wait for reconnection.

### Authentication Modes (LAN-First)
Advertised by the robot in `GET /panels/v1/info`:
- `none` — Direct connection without credentials (default for trusted LANs).
- `key` — User enters an API key / bearer token; sent as `Authorization: Bearer <key>` (and WS auth).
- `account` — Panels renders a username + password login form, `POST /panels/v1/auth/login` -> receives a session/JWT token, persists it per robot profile, and prompts for re-login cleanly on `401`.

---

## 4. Robot HTTP+WS Protocol Contract (`/panels/v1/*`)

- `GET /panels/v1/info` — Lightweight unauthenticated probe:
  ```json
  {
    "id": "robot-01",
    "name": "Rover Alpha",
    "edition": "Rover Edition",
    "icon": "/panels/v1/assets/icon.svg",
    "transport": "http",
    "protocolVersion": 1,
    "assetsVersion": "sha256-or-semver",
    "auth": { "mode": "none" },
    "capabilities": {
      "ws": true,
      "batch": true,
      "settings": true,
      "declarativeOnly": false
    },
    "limits": {
      "maxConcurrentRequests": 6,
      "maxTelemetryHz": 60
    }
  }
  ```
- `POST /panels/v1/auth/login` — For `account` mode (`{ username, password } -> { token, expiresAt? }`).
- `GET /panels/v1/manifest` — Full robot declaration:
  - `assetsVersion`, optional external `assetsBaseUrl` (for flash-constrained MCUs), and `assets[]` (`path`, optional `sha256`, `kind: "bundle" | "style" | "icon" | "static"`).
  - `widgets[]` — Custom ESM widgets (`entry`, `mountName`) **or** declarative built-in widget configs (`builtin`, `config`), plus `id`, `name`, `minW`, `minH`, `maxW`, `maxH`, `topics?`.
  - `navlets[]` — Custom ESM navlets or declarative built-in navlets.
  - `templates[]` — Default workspace layout presets for this robot.
  - `settingsSchema` — Typed sections and fields (`boolean`, `number`, `range`, `string`, `select`, `action`).
- `GET /panels/v1/assets/*` — Static assets (supports `gzip`/`br` compression and `ETag`).
- `GET /panels/v1/settings` & `PATCH /panels/v1/settings` — Read/update robot settings values.
- `POST /panels/v1/batch` — Batched request endpoint (array of sub-requests -> array of responses in one HTTP round-trip).
- `WS /panels/v1/ws` — Bidirectional realtime channel:
  - Pub/sub telemetry & control (`subscribe`, `unsubscribe`, `publish`, `event`).
  - Client context sync (`client.context`: global latency profile + currently visible widgets & active topics).
  - Server push events: `assets.changed` (`{ assetsVersion }`) for **automatic hot-reload**, `settings.changed`, and `notification`.

---

## 5. Tiered Device Support (Full Compute -> Edge Linux -> Embedded MCU)

| Tier | Examples | Transport & Capabilities | UI Strategy |
|---|---|---|---|
| **Full / Edge Linux** | PC, Web Server, Jetson, Raspberry Pi | HTTP + WS, batching, mDNS + UDP, high concurrency | Custom **Svelte** or **React** widgets via `@panels/sdk` + built-ins |
| **Constrained / Embedded MCU** | ESP32, RP2040-W, STM32, MicroPython, Embassy | HTTP (+ optional WS), UDP beacon, `limits.maxConcurrentRequests` (e.g. `2`), polling fallback if `ws: false` | **Zero-JS declarative built-in widgets** (manifest only), tiny gzipped **Vanilla JS** bundles, or external `assetsBaseUrl` |

- **Socket-safe concurrency**: Panels enforces `limits.maxConcurrentRequests` for both asset downloads and API calls so lwIP/embedded TCP stacks are never exhausted.
- **Graceful fallbacks**:
  - `capabilities.ws: false` -> throttled HTTP polling driven by Latency Mode and widget visibility.
  - `capabilities.batch: false` -> client-side request deduplication + concurrency-limited dispatch.
  - Optional per-file `sha256` -> MCUs can rely solely on `assetsVersion` or `ETag`.

---

## 6. Fast Caching, Hot-Reload & Framework-Agnostic UI Runtime

### On-Disk Asset Cache (Rust `src-tauri`)
- Cached per robot under `<app_cache_dir>/robots/<robot_id>/` with `cache-index.json` tracking `assetsVersion` and per-file hashes/ETags.
- On connect: if `assetsVersion` matches, zero network asset downloads occur; if changed, only modified files are downloaded atomically.
- Cached assets are served locally for instant startup and full offline viewing.

### Automatic Hot-Reload
- When the robot emits `assets.changed` over WebSocket (or a newer `assetsVersion` is detected on reconnect), Panels fetches the updated manifest and changed files, imports the new ESM bundle with a cache-busted URL, and remounts active widgets/navlets in place without restarting Panels or losing layout state.

### Framework-Agnostic Widget Host & `@panels/sdk`
- Inspired by `agntik`'s `plugin-host.ts` and `core/vite.ts`:
  - Panels exposes a shared host runtime (`globalThis.__PANELS_RUNTIME__`) and mounts any widget/navlet via `mount(target, props) -> { destroy(): void }`.
  - `@panels/sdk/vite` provides `panelsConfig(metaUrl, { framework: 'svelte' | 'react' | 'vanilla' })` that compiles ESM bundles and bakes in `panelsApiVersion` for compatibility checks.
- Every mounted widget/navlet receives `PanelsWidgetContext`:
  - `transport` (`request`, `fetchBatched`, `subscribe`, `publish`)
  - `settings` (reactive read/write to robot settings)
  - `globalSettings` (reactive theme + latency/bandwidth mode)
  - `input` (unified Gamepad + Nintendo Switch Joy-Con/Pro controller API)
  - `notifications` (push toast/alert)
  - `visibility` (reactive boolean indicating whether the widget is currently rendered/visible)
  - Inherited Panels CSS theme tokens (`--bg*`, `--text*`, `--border*`, `--primary`, `--accent`, etc.)

---

## 7. Global Settings, Latency Mode, Visibility Streaming & Batching

### Global Panels Settings (`SettingsOverlay`)
Rendered alongside the active robot's schema-driven settings:
- **Theme**: All 8 Panels themes (`graphite`, `midnight`, `forest`, `oxblood`, `violet`, `ocean`, `copper`, `contrast`).
- **Latency / Edge Bandwidth Mode**: `full` | `balanced` | `low-bandwidth` | `minimal` (plus optional overrides like max telemetry Hz / stream quality). Sent immediately to the robot via `client.context` on connect and on change, and exposed reactively to widgets.

### Render-Only Streaming
- The workspace/grid manager tracks which widgets and navlets are actively rendered on the current viewport.
- Hidden or off-workspace widgets pause/unsubscribe their topics, and Panels syncs the active topic list to the robot so edge devices only stream data currently needed on screen.

### Automatic Request Batching & Deduplication
- `context.transport.fetchBatched(req)` coalesces requests issued within a short frame window (~16ms) into a single `POST /panels/v1/batch` call.
- Identical request keys (e.g. N camera widgets fetching the same camera frame or status endpoint) are deduplicated into **1** network request and fanned out to all callers.

---

## 8. Built-In Core Components & `SKILL.md`

### Built-In Robot-Agnostic Components
- **Navlets**: `Workspaces`, `Robot Status / Connection`, plus declarative metric/badge navlets.
- **Widgets**: `Gamepad / Controller` (wired to unified Gamepad + Switch input API), `Logs / Console` (subscribes to `panels.logs`), plus declarative `Telemetry / KPI`, `Live Plot`, `Controls / Actions`, and `Joystick` widgets for zero-JS/MCU robots.

### `Panels/SKILL.md`
A dedicated agent skill for porting any robot codebase (Python, Rust, C/C++, Node/Bun, ROS2, Arduino, MicroPython, Embassy) to Panels:
1. Inspects the robot's hardware tier (Full/Edge Linux vs. Embedded MCU) and existing telemetry, control, camera, and config interfaces.
2. Scaffolds `/panels/v1/*` HTTP (+ optional WS) endpoints, auth mode, batching, latency/visibility hooks, and mDNS/UDP discovery.
3. Either configures zero-JS declarative widgets (for MCUs) or scaffolds a `panels-ui/` project using `@panels/sdk` (Svelte, React, or Vanilla JS) with custom widgets, navlets, and default templates.
4. Wires `assets.changed` hot-reload and validates the integration end-to-end against Panels.

---

## 9. End-to-End & Full Test Coverage Plan

No CI workflow is added yet; all test suites will be runnable locally with clear scripts.

1. **SDK & Protocol Contract Tests (`sdk/`)**
   - Schema validation for `/panels/v1/info`, `/panels/v1/manifest`, `settingsSchema`, declarative widget configs, and WS frames.
   - Build tests for `@panels/sdk/vite` verifying **Svelte**, **React**, and **Vanilla JS** bundles compile cleanly, embed `panelsApiVersion`, and export valid `mounts`.

2. **Frontend Core & Transport Unit/Integration Tests (`app/tests/unit/`)**
   - `HttpTransport` & Transport Registry: `probe` auto-detection, auth modes (`none`, `key`, `account` + `401` re-auth), `ws: false` polling fallback, `batch: false` dedup+queue fallback.
   - Concurrency limiter (`limits.maxConcurrentRequests`) verified under artificial latency.
   - Request batcher coalescing + deduplication (N identical requests -> 1 HTTP call) and partial error handling.
   - Visibility-aware streaming (unmount/workspace switch unsubscribes topics and updates `client.context`).
   - Cache & hot-reload (cache hit = 0 downloads, partial update = diff-only downloads, `assets.changed` live remount without layout loss, offline cached viewing).
   - Per-robot layout preset isolation, schema-driven settings, and unified Gamepad/Switch input normalization.

3. **Rust Backend Tests (`app/src-tauri/` — `cargo test`)**
   - On-disk asset cache manager (atomic writes, SHA-256 verification, invalidation, corruption recovery, offline reads).
   - LAN discovery parser & deduplicator (mDNS records + UDP beacon JSON packets, stale expiry, online/offline transitions).
   - Saved robot profile store & credential persistence.

4. **End-to-End Playwright Tests (`app/tests/e2e/`)**
   Runs against the real Panels app + two live test robots (`examples/demo-robot` and `examples/mcu-robot`):
   - Discovery, online/offline status, and manual address auto-detection (transport, name, icon).
   - Auth flows (`none`, `key` rejection & acceptance, `account` login, persistence across reload, `401` re-auth).
   - Multi-robot switching (Demo Robot with Svelte + React widgets <-> MCU Robot with zero-JS declarative widgets), verifying full dashboard swap, zero leaked subscriptions, and per-robot layout persistence.
   - Offline cached dashboard viewing & clean reconnect.
   - Live hot-reload triggered by `assets.changed` over WS without page reload.
   - Global Latency Mode sync, N-widget request batching/deduplication (asserting 1 network request), and workspace visibility unsubscribing.
   - Schema-driven settings, global themes, and built-in widgets/navlets.
