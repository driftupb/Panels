//! Classical (std) Generic Panels robot SDK — full tier.
//!
//! Provides a transport-neutral `PanelsRobot` core (HTTP semantics, auth,
//! batching, settings, polling/publishing, WebSocket sessions, stats) plus an
//! optional `axum` adapter and UDP beacon helper.

pub mod robot;
pub mod beacon;
pub mod mdns;

#[cfg(feature = "axum")]
pub mod axum_adapter;

pub use robot::{
    Asset, AuthConfig, PanelsRobot, PanelsRobotConfig, Request, Response, Route, RouteContext,
    RouteResponse, StaticRoute, WsCloser, WsSender,
};
pub use beacon::{BeaconHandle, DiscoveryConfig};
pub use mdns::{mdns_packet, start_mdns, MdnsConfig, MdnsHandle};

#[cfg(feature = "axum")]
pub use axum_adapter::{bind, serve, ServerHandle};
