# Generic Panels Rust SDKs

Cargo workspace (`sdks/rust/`) with three crates:

- `panels-protocol` — `#![no_std]`, zero-dependency protocol v1 wire types,
  fixed-buffer `JsonWriter`, `InfoConfig`, `ManifestSpec`/declarative builders,
  and compact UDP beacon codec. Tested against `protocol/fixtures.json`.
- `panels-sdk` — classical std full-tier robot SDK: transport-neutral
  `PanelsRobot` core (info, manifest, ETag/gzip assets, settings, batch,
  key/account auth, poll/publish, settings broadcast, stats, WebSocket sessions
  with auth frame + `client.context` filtering), optional Axum adapter
  (`bind`/`serve`), UDP discovery beacon, and mDNS/DNS-SD responder
  (`_panels._tcp.local` PTR/SRV/TXT/A records).
- `panels-embedded` — embedded MCU-tier SDK (`#![no_std]`, `#![forbid(unsafe_code)]`,
  default zero-allocation):
  - effective info always advertises `ws: false`, `batch: false`,
    `declarativeOnly: true`, `none`/`key` auth, ETag static assets
  - `/panels/v1/info`, `/manifest`, `/assets/*`, `/settings` GET/PATCH,
    `/poll?topics=...` (client-context active-topic filtering; unknown topics
    omitted), `/publish`, `OPTIONS`, batch → 405, login → 404
  - compact UDP beacon builder (`EmbeddedRobot::beacon`)
  - bounded HTTP/1.1 codec over `embedded-io-async` (`--features embedded-io`)
  - Embassy adapter over `embassy-net` TCP/UDP + `embassy-time`
    (`--features embassy`)

## Classical usage

```rust
use panels_sdk::{PanelsRobot, PanelsRobotConfig, Request};

let robot = PanelsRobot::new(PanelsRobotConfig::new(
    || serde_json::json!({ /* /info */ }),
    || serde_json::json!({ /* /manifest */ }),
));
let response = robot.handle(Request::new("GET", "/panels/v1/info"));
```

See [`examples/rust-robot`](../../examples/rust-robot) for a complete Axum server
with WebSocket telemetry, batching, account/key auth, beacon and mDNS.
The Panels Tauri backend (`app/src-tauri`) depends on `panels-client` (with
default features disabled) for shared beacon parsing/validation.

## Embedded usage

```rust
use panels_embedded::{DeviceConfig, EmbeddedRobot, HttpRequest};

let mut robot = EmbeddedRobot::new(config, state);
let mut out = [0u8; 2048];
let meta = robot.handle(&HttpRequest::new("GET", "/panels/v1/info"), &mut out);
```

See [`examples/rust-embedded-host`](../../examples/rust-embedded-host) for a
runnable host harness (polling MCU tier over TCP sockets, used by the interop
matrix) and [`examples/rust-embassy-robot`](../../examples/rust-embassy-robot)
for the compile-checked Embassy example.

## Tests

```sh
cargo test --manifest-path sdks/rust/Cargo.toml -p panels-protocol -p panels-sdk
cargo test --manifest-path sdks/rust/Cargo.toml -p panels-embedded --features embedded-io

# no_std target checks (install once: rustup target add thumbv7em-none-eabihf)
cargo check --manifest-path sdks/rust/Cargo.toml -p panels-embedded \
  --target thumbv7em-none-eabihf --features embassy
cargo check --manifest-path examples/rust-embassy-robot/Cargo.toml \
  --target thumbv7em-none-eabihf
```

Root scripts: `bun run test:sdk:rust`, `bun run test:sdk:rust-embedded`.
