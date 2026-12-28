# panels-client (Rust)

Rust client SDK for Generic Panels robots (`clients/rust/`, standalone Cargo
package).

```rust
use panels_client::{Credentials, PanelsClient};

let client = PanelsClient::new();
let probe = client.probe("127.0.0.1:4100").expect("robot reachable");
let info = client.connect("127.0.0.1:4100", Credentials::default()).unwrap();
let settings = client.request("/panels/v1/settings", "GET", None).unwrap();
let sub = client.subscribe("telemetry", |payload| println!("{payload}"));
client.publish("command", Some(serde_json::json!({"beep": true}))).unwrap();
drop(sub);
client.disconnect();
```

Features:

- Default `http` feature: blocking HTTP via `reqwest`, WebSocket via
  `tungstenite` with auth frame, `client.context`, reconnect and automatic
  polling fallback when `capabilities.ws == false`.
- Probe/connect/login/disconnect, key/account/none auth, concurrency limiter,
  request batching + dedup with `batch: false` fallback, ETag asset fetch.
- `default-features = false`: dependency-free shared protocol validation and
  UDP beacon parsing (`parse_beacon_payload`, `validate_info`,
  `validate_manifest`, `validate_settings_schema`, `validate_ws_frame`,
  `validate_batch_request/response`). This mode is used by `app/src-tauri`.
- `examples/interop_driver.rs` is the Rust client driver used by
  `bun run test:interop` against all example robot servers.

Tests: `cargo test --manifest-path clients/rust/Cargo.toml`.
