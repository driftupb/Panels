# Generic Panels

Robot-agnostic, cross-platform native dashboard built with **Tauri 2** + **SvelteKit 5**.
Connect to any robot on your LAN — from full Linux computers/web servers/Jetsons/Raspberry Pis down
to ESP32/RP2040/STM32 microcontrollers — and get schema-driven settings, cached assets with offline
viewing, automatic hot-reload, framework-agnostic Svelte/React/Vanilla widgets, and zero-JS
declarative widgets for embedded robots.

Architecture and detailed requirements live in [`PLAN.md`](./PLAN.md); release steps in
[`RELEASE.md`](./RELEASE.md); the agent porting skill in [`SKILL.md`](./SKILL.md).

## Layout

- `app/` — SvelteKit 5 + Tauri 2 application (`src/lib/transports`, `src/lib/robot`, `src/lib/host`,
  built-in widgets/navlets, grid workspace UI adapted from ControlHub) and `src-tauri/` Rust
  backend (on-disk asset cache, LAN UDP beacon + mDNS discovery, saved profiles/credentials).
- `sdk/` — `@panels/sdk`: protocol types & validators, widget mount helpers, `@panels/sdk/vite`
  build helper for Svelte/React/Vanilla ESM bundles.
- `examples/demo-robot/` — full-tier HTTP+WS robot with Svelte + React widgets, batching,
  schema settings, auth modes (`none`/`key`/`account`), UDP beacon, latency/visibility adaptation
  and `assets.changed` hot reload.
- `examples/mcu-robot/` — constrained MCU profile (`ws: false`, `batch: false`,
  `maxConcurrentRequests: 2`), zero-JS declarative widgets and polling fallback.
- `app/tests/unit`, `app/tests/e2e`, `sdk/tests`, `app/src-tauri/src/*` — unit, SDK build,
  Rust and Playwright end-to-end tests.

## Quick start

```bash
bun install
bun run build:examples

# terminals
node examples/demo-robot/server.mjs     # http://127.0.0.1:4101
node examples/mcu-robot/server.mjs      # http://127.0.0.1:4102
bun run dev                             # http://127.0.0.1:5173
```

Robots broadcast UDP beacons on port `47777`; the Vite dev server bridges them to `/api/discover`
so LAN discovery works in the browser without the native shell. The Tauri backend runs the same
discovery logic natively (UDP + mDNS).

## Tests

```bash
bun run test:sdk      # protocol schema validation + Svelte/React/Vanilla bundle builds
bun run test:unit     # transport, batching, concurrency, cache, visibility, layouts, input, settings
bun run test:rust     # Rust asset cache, discovery parsers/dedup, profile/credential store
bun run test:e2e      # Playwright against the real app + live demo/MCU robots
bun run check         # svelte-check
bun run test          # all of the above (including e2e)
```
