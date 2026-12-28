# Shared Protocol Fixtures & Interop

- `fixtures.json` is the single source of truth for Panels protocol v1 golden
  payloads: `info`, `beacon`, `manifest` (declarative builtin widgets/navlets,
  templates, settingsSchema), `settings`, `batchRequest`/`batchResponse`,
  client/server WebSocket frames and invalid validation cases.
- SDK conformance tests consume it directly:
  - TypeScript: `sdks/typescript/tests/fixtures.test.ts`
  - Python: `sdks/python/tests/test_protocol.py` / `test_robot.py`
  - Rust: `sdks/rust/panels-protocol/tests/fixtures.rs`,
    `sdks/rust/panels-embedded/tests/embedded_core.rs`,
    `sdks/rust/panels-client` protocol tests
  - C: `sdks/c/tests/test_sdk.c` compares the exact manifest/info/beacon JSON
- `interop.py` builds and boots every example server (TypeScript demo/MCU,
  classical Rust, embedded Rust host, Python stdlib, C POSIX harness), drives
  each with all three clients (TypeScript, Python, Rust), exercises
  none/key/account auth, settings patch, ETag/304, batch/poll fallback,
  subscribe/context/publish, and compares C vs embedded-Rust beacon packets.

Run: `bun run test:interop` (builds required binaries automatically; uses
`bun`, `cargo`, `cc`, and `python3`). The separate `no_std` target checks in
`bun run test:sdk:rust-embedded` require `rustup target add thumbv7em-none-eabihf`.
