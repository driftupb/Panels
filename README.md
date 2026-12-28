# Generic Panels

Robot-agnostic, cross-platform native dashboard built with **Tauri 2** + **SvelteKit 5**.
Connect to any robot on your LAN — from full Linux computers/web servers/Jetsons/Raspberry Pis down
to ESP32/RP2040/STM32 microcontrollers — and get schema-driven settings, cached assets with offline
viewing, automatic hot-reload, framework-agnostic Svelte/React/Vanilla widgets, and zero-JS
declarative widgets for embedded robots.

Architecture and detailed requirements live in [`PLAN.md`](./PLAN.md); release steps in
[`RELEASE.md`](./RELEASE.md); the agent porting skill in [`SKILL.md`](./SKILL.md).

## Layout

- `app/` — SvelteKit 5 + Tauri 2 application (`src/lib/transports` delegates to
  `@panels/client`; widget host, grid workspace UI, robots/settings/input stores) and
  `src-tauri/` Rust backend (on-disk asset cache, LAN UDP beacon + mDNS discovery,
  saved profiles/credentials; consumes `panels-client` for shared beacon/protocol parsing).
- `sdks/typescript/` — `@panels/sdk`: protocol types & validators, widget mount helpers,
  `@panels/sdk/vite` build helper for Svelte/React/Vanilla bundles, and the robot-side
  server SDK (`@panels/sdk/server` Fetch-API core + `@panels/sdk/server/node` Node
  HTTP/WS/compression/UDP-beacon adapter).
- `sdks/python/` — `panels-sdk` Python server SDK: stdlib core, stdlib HTTP polling +
  UDP beacon adapter, optional ASGI adapter with WebSocket support, protocol builders.
- `sdks/rust/` — Cargo workspace with `panels-protocol` (`no_std` wire builders/beacon),
  `panels-sdk` (std full-tier server with Axum adapter, WS, auth, batching, gzip,
  UDP beacon, mDNS) and `panels-embedded` (`no_std` zero-allocation MCU server with
  HTTP/1.1 codec over `embedded-io-async` and Embassy `embassy-net`/`embassy-time`
  adapter).
- `sdks/c/` — Arduino IDE library `Panels` (C99 core usable from C++): no-malloc JSON
  writer/builders, MCU core, bounded HTTP codec, `WiFiServer`/`WiFiClient`/`WiFiUDP`
  adapter, `.ino` example, host C99/C++17 tests, ASan/UBSan and POSIX interop harness.
- `clients/typescript/` — `@panels/client` extracted `PanelsClient` (probe, auth,
  concurrency limiter, batching/dedup, WS/poll fallback, assets, context).
- `clients/python/` — `panels-client` stdlib HTTP/polling client with optional
  `httpx`/`websockets` adapters.
- `clients/rust/` — `panels-client` std client (default `http` feature: blocking HTTP +
  WebSocket; `default-features = false`: shared protocol validation/beacon parsing).
- `protocol/fixtures.json` — shared golden conformance fixtures (info, beacon, manifest,
  settings, batch, WS frames, invalid cases) consumed by all SDKs; `protocol/interop.py`
  boots every example server and drives it with all clients.
- `examples/demo-robot/` (full-tier TS HTTP+WS), `examples/mcu-robot/` (TS polling MCU),
  `examples/python-robot/` (Python stdlib), `examples/rust-robot/` (classical Rust Axum +
  WS), `examples/rust-embedded-host/` (embedded Rust MCU host harness),
  `examples/rust-embassy-robot/` (compile-checked Embassy example), plus
  `examples/interop/` client drivers.
- `app/tests/unit`, `app/tests/e2e`, `sdks/*/tests`, `clients/*/tests`,
  `app/src-tauri/src/*` — unit, protocol/SDK, Rust and Playwright end-to-end tests.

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

Other runnable example robots:

```bash
PYTHONPATH=sdks/python python3 examples/python-robot/server.py   # http://127.0.0.1:4104
cargo run --manifest-path examples/rust-robot/Cargo.toml         # http://127.0.0.1:4103
cargo run --manifest-path examples/rust-embedded-host/Cargo.toml # http://127.0.0.1:4105
```

Arduino example: copy `sdks/c` to your Arduino `libraries/Panels` folder and open
`sdks/c/examples/PanelsRobot/PanelsRobot.ino`.

## Tests

Prerequisites: Bun + Node (Playwright browser for e2e), Python 3.10+, Rust toolchain with
`thumbv7em-none-eabihf` installed (`rustup target add thumbv7em-none-eabihf`), and a C/C++
compiler (`cc`/`c++` with sanitizer runtime; no CMake required).

```bash
bun run test:sdk            # TS protocol, fixture conformance, server SDK + Vite bundle builds
bun run test:client:ts      # TS client unit tests (also included in test:unit)
bun run test:unit           # app transport/batching/cache/UI unit tests + TS client
bun run test:sdk:py         # Python server SDK tests (incl. ASGI WebSocket adapter)
bun run test:client:py      # Python client tests (polling/batch/auth)
bun run test:sdk:rust       # panels-protocol + panels-sdk (incl. mDNS/axum/WS fixtures)
bun run test:sdk:rust-embedded # panels-embedded host tests + no_std target checks + Embassy example
bun run test:sdk:c          # C99/C++17 tests, ASan/UBSan, no-malloc gate, Arduino compile, POSIX harness
bun run test:client:rust    # Rust client protocol + HTTP/WS/polling integration tests
bun run test:rust           # app/src-tauri Rust unit tests (cache, discovery, profiles)
bun run test:interop        # 9 example servers x 3 clients + C/embedded-Rust beacon parity
bun run test:e2e            # Playwright against the real app + live demo/MCU robots
bun run test:examples       # build/check Rust examples and Embassy compile check
bun run check               # svelte-check
bun run test                # all suites above (including e2e)
```

See [`protocol/README.md`](./protocol/README.md), [`sdks/rust/README.md`](./sdks/rust/README.md),
[`sdks/c/README.md`](./sdks/c/README.md), [`sdks/python/README.md`](./sdks/python/README.md),
[`clients/rust/README.md`](./clients/rust/README.md), [`clients/python/README.md`](./clients/python/README.md),
and [`clients/typescript/README.md`](./clients/typescript/README.md) for per-package details.
