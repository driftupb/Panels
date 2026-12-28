//! Generic Panels Rust client SDK + shared protocol validation/beacon parsing.
//!
//! The default `http` feature enables the blocking HTTP/polling/WebSocket
//! client used by the Panels app and Rust consumers. With
//! `default-features = false`, only the dependency-free shared protocol
//! validation and UDP beacon parser are built (adopted by `app/src-tauri`).

#[cfg(feature = "http")]
pub mod batcher;
#[cfg(feature = "http")]
pub mod client;
#[cfg(feature = "http")]
pub mod limiter;
pub mod protocol;

#[cfg(feature = "http")]
pub use batcher::{BatchRequestInput, BatchResponse, RequestBatcher, WireBatchRequest};
#[cfg(feature = "http")]
pub use client::{
    normalize_address, to_websocket_url, ClientError, Credentials, EventHandle, FetchResponse,
    LoginResult, PanelsClient, PanelsClientOptions, ProbeResult, Subscription,
};
#[cfg(feature = "http")]
pub use limiter::ConcurrencyLimiter;
pub use protocol::{
    is_compatible_protocol, parse_beacon_payload, validate_batch_request, validate_batch_response,
    validate_info, validate_manifest, validate_settings_schema, validate_ws_frame,
    BeaconCapabilities, BeaconLimits, ParsedBeacon, PANELS_API_VERSION,
};
