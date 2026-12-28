//! Embassy adapter for `embassy-net` TCP/UDP sockets and `embassy-time`.
//!
//! Create a TCP listening socket with `TcpSocket::new(stack, rx, tx)` and call
//! `serve_forever` (or `serve_one` in your own accept loop). UDP discovery
//! beacons use `send_beacon` / `beacon_loop` with an `embassy-net` `UdpSocket`.

use crate::http::{serve_connection, HttpIoError};
use crate::{EmbeddedRobot, ResponseMeta};
use embassy_net::tcp::TcpSocket;
use embassy_net::udp::{SendError, UdpSocket};
use embassy_net::{IpEndpoint, Stack};
use embassy_time::{Duration, Ticker};
use panels_protocol::BeaconOptions;

/// Serve a single accepted TCP connection on a listening socket, then close it.
pub async fn serve_one<C>(
    robot: &mut EmbeddedRobot<'_, C>,
    socket: &mut TcpSocket<'_>,
    port: u16,
    request_buf: &mut [u8],
    response_buf: &mut [u8],
) -> Result<ResponseMeta<'static>, HttpIoError> {
    socket
        .accept(port)
        .await
        .map_err(|_| HttpIoError::BadRequest)?;
    let result = {
        let (mut reader, mut writer) = socket.split();
        serve_connection(robot, &mut reader, &mut writer, request_buf, response_buf).await
    };
    socket.close();
    result
}

/// Accept and serve HTTP connections forever on a listening `TcpSocket`.
pub async fn serve_forever<C>(
    robot: &mut EmbeddedRobot<'_, C>,
    socket: &mut TcpSocket<'_>,
    port: u16,
    request_buf: &mut [u8],
    response_buf: &mut [u8],
) -> ! {
    loop {
        let _ = serve_one(robot, socket, port, request_buf, response_buf).await;
    }
}

/// Send one discovery beacon packet using an Embassy UDP socket.
pub async fn send_beacon<C>(
    robot: &EmbeddedRobot<'_, C>,
    udp: &UdpSocket<'_>,
    options: BeaconOptions<'_>,
    target: IpEndpoint,
) -> Result<usize, SendError> {
    let mut buf = [0u8; 512];
    let length = robot
        .beacon(options, &mut buf)
        .map_err(|_| SendError::NoRoute)?;
    udp.send_to(&buf[..length], target).await?;
    Ok(length)
}

/// Convenience helper that binds an ephemeral UDP socket and broadcasts beacons.
pub async fn beacon_loop<C>(
    robot: &EmbeddedRobot<'_, C>,
    stack: Stack<'_>,
    rx_meta: &mut [embassy_net::udp::PacketMetadata],
    rx_buf: &mut [u8],
    tx_meta: &mut [embassy_net::udp::PacketMetadata],
    tx_buf: &mut [u8],
    port: u16,
    target: IpEndpoint,
    ttl_ms: u32,
    interval_ms: u64,
) -> ! {
    let mut udp = UdpSocket::new(stack, rx_meta, rx_buf, tx_meta, tx_buf);
    let _ = udp.bind(0u16);
    let options = BeaconOptions {
        port,
        host: None,
        path: None,
        ttl_ms,
    };
    let mut ticker = Ticker::every(Duration::from_millis(interval_ms));
    loop {
        ticker.next().await;
        let _ = send_beacon(robot, &udp, options, target).await;
    }
}
