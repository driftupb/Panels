//! Compile-checked Embassy adapter example for `panels-embedded`.
//!
//! This crate is a `no_std` library: the board-specific entry point creates an
//! `embassy-net` `Stack` (DHCP or static IPv4), builds an `EmbeddedRobot`
//! with static declarative manifest tables, and calls the helpers below from
//! its `#[embassy_executor::task]`s. Keeping the example as a library lets CI
//! compile-check the complete Embassy API surface for a no_std target without
//! depending on a specific MCU HAL/peripheral driver.
//!
//! Compile check (Cortex-M4F):
//!   cargo check --manifest-path examples/rust-embassy-robot/Cargo.toml \
//!       --target thumbv7em-none-eabihf

#![no_std]

use embassy_net::tcp::TcpSocket;
use embassy_net::udp::UdpSocket;
use embassy_net::{IpEndpoint, Stack};
use panels_embedded::embassy::{send_beacon, serve_forever, serve_one};
use panels_embedded::http::HttpIoError;
use panels_embedded::panels_protocol::BeaconOptions;
use panels_embedded::{EmbeddedRobot, ResponseMeta};

/// Serve HTTP connections forever on `port` (for example port 4102) using a
/// listening `embassy-net` TCP socket. All buffers are caller-owned static
/// buffers; the core performs no heap allocation.
pub async fn serve_http<C>(
    robot: &mut EmbeddedRobot<'_, C>,
    stack: Stack<'static>,
    port: u16,
    rx_buffer: &'static mut [u8],
    tx_buffer: &'static mut [u8],
    request_buffer: &mut [u8],
    response_buffer: &mut [u8],
) -> ! {
    let mut socket = TcpSocket::new(stack, rx_buffer, tx_buffer);
    serve_forever(robot, &mut socket, port, request_buffer, response_buffer).await
}

/// Serve a single accepted connection (useful when sharing an accept loop with
/// other services or sleeping between accepts).
pub async fn serve_http_once<C>(
    robot: &mut EmbeddedRobot<'_, C>,
    socket: &mut TcpSocket<'_>,
    port: u16,
    request_buffer: &mut [u8],
    response_buffer: &mut [u8],
) -> Result<ResponseMeta<'static>, HttpIoError> {
    serve_one(robot, socket, port, request_buffer, response_buffer).await
}

/// Send one compact UDP discovery beacon packet to `target` (typically the
/// mDNS/beacon multicast address or a broker/host).
pub async fn announce<C>(
    robot: &EmbeddedRobot<'_, C>,
    udp: &UdpSocket<'_>,
    http_port: u16,
    target: IpEndpoint,
) -> Result<usize, embassy_net::udp::SendError> {
    send_beacon(
        robot,
        udp,
        BeaconOptions {
            port: http_port,
            host: None,
            path: None,
            ttl_ms: 2500,
        },
        target,
    )
    .await
}
