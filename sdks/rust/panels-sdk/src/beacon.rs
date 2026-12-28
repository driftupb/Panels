use crate::robot::PanelsRobot;
use panels_protocol::{write_beacon, BeaconOptions, InfoConfig, JsonWriter};
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct DiscoveryConfig {
    pub discovery_port: u16,
    pub target: String,
    /// Advertised host; defaults to `"127.0.0.1"` when unset.
    pub host: Option<String>,
    /// Optional URL path prefix advertised in the beacon.
    pub path: Option<String>,
    pub interval_ms: u64,
    pub ttl_ms: u32,
    pub enabled: bool,
}

impl Default for DiscoveryConfig {
    fn default() -> Self {
        Self {
            discovery_port: 47777,
            target: "127.0.0.1".into(),
            host: None,
            path: None,
            interval_ms: 500,
            ttl_ms: 2500,
            enabled: true,
        }
    }
}

pub struct BeaconHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl BeaconHandle {
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for BeaconHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Build a beacon packet from the robot's current `/info` value.
pub fn build_packet(robot: &PanelsRobot, port: u16, host: Option<&str>, path: Option<&str>, ttl_ms: u32) -> Vec<u8> {
    let info = robot.get_info();
    let id = info.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let name = info.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let icon = info.get("icon").and_then(|v| v.as_str());
    let description = info.get("description").and_then(|v| v.as_str());
    let transport = info
        .get("transport")
        .and_then(|v| v.as_str())
        .unwrap_or("http");
    let assets_version = info
        .get("assetsVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("v1");
    let edition = info.get("edition").and_then(|v| v.as_str()).unwrap_or("");
    let auth_mode = info
        .pointer("/auth/mode")
        .and_then(|v| v.as_str())
        .unwrap_or("none");
    let config = InfoConfig {
        id,
        name,
        edition,
        icon,
        description,
        transport,
        protocol_version: info
            .get("protocolVersion")
            .and_then(|v| v.as_u64())
            .unwrap_or(1) as u32,
        assets_version,
        auth_mode,
        ws: info.pointer("/capabilities/ws").and_then(|v| v.as_bool()).unwrap_or(false),
        batch: info.pointer("/capabilities/batch").and_then(|v| v.as_bool()).unwrap_or(false),
        settings: info.pointer("/capabilities/settings").and_then(|v| v.as_bool()).unwrap_or(true),
        declarative_only: info
            .pointer("/capabilities/declarativeOnly")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        max_concurrent_requests: info
            .pointer("/limits/maxConcurrentRequests")
            .and_then(|v| v.as_u64())
            .unwrap_or(6) as u32,
        max_telemetry_hz: info
            .pointer("/limits/maxTelemetryHz")
            .and_then(|v| v.as_u64())
            .unwrap_or(60) as u32,
    };
    let options = BeaconOptions {
        port,
        host,
        path,
        ttl_ms,
    };
    let mut buf = vec![0u8; 1024];
    let mut writer = JsonWriter::new(&mut buf);
    if write_beacon(&config, options, &mut writer).is_err() {
        return Vec::new();
    }
    writer.as_bytes().to_vec()
}

pub fn beacon_packet(robot: &PanelsRobot, port: u16, config: &DiscoveryConfig) -> Vec<u8> {
    let default_host = "127.0.0.1".to_string();
    let host = config.host.as_deref().unwrap_or(default_host.as_str());
    build_packet(robot, port, Some(host), config.path.as_deref(), config.ttl_ms)
}

pub fn start_beacon(
    robot: Arc<PanelsRobot>,
    port: u16,
    config: DiscoveryConfig,
) -> std::io::Result<Option<BeaconHandle>> {
    if !config.enabled {
        return Ok(None);
    }
    let socket = UdpSocket::bind("0.0.0.0:0")?;
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let target = format!("{}:{}", config.target, config.discovery_port);
    let thread = std::thread::Builder::new()
        .name("panels-beacon".into())
        .spawn(move || {
            while !stop_thread.load(Ordering::Relaxed) {
                let packet = beacon_packet(&robot, port, &config);
                if !packet.is_empty() {
                    let _ = socket.send_to(&packet, &target);
                }
                std::thread::sleep(Duration::from_millis(config.interval_ms.max(50)));
            }
        })?;
    Ok(Some(BeaconHandle {
        stop,
        thread: Some(thread),
    }))
}
