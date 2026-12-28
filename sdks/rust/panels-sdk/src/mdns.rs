use crate::robot::PanelsRobot;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

/// Configuration for the lightweight mDNS/DNS-SD announcer.
#[derive(Clone, Debug)]
pub struct MdnsConfig {
    pub enabled: bool,
    /// Multicast destination used for unsolicited announcements.
    pub multicast_target: String,
    /// Hostname used in SRV/A records; defaults to `<robot-id>.local`.
    pub hostname: Option<String>,
    /// IPv4 address advertised in the A record; defaults to `127.0.0.1`.
    pub ip: Option<Ipv4Addr>,
    pub interval_ms: u64,
    pub ttl_secs: u32,
}

impl Default for MdnsConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            multicast_target: "224.0.0.251:5353".into(),
            hostname: None,
            ip: None,
            interval_ms: 1000,
            ttl_secs: 120,
        }
    }
}

pub struct MdnsHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl MdnsHandle {
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for MdnsHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

fn encode_name(out: &mut Vec<u8>, name: &str) {
    for label in name.trim_end_matches('.').split('.') {
        let bytes = label.as_bytes();
        let len = bytes.len().min(63);
        out.push(len as u8);
        out.extend_from_slice(&bytes[..len]);
    }
    out.push(0);
}

fn sanitize_label(input: &str, fallback: &str) -> String {
    let cleaned: String = input
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches('-').to_string();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

fn write_record(
    out: &mut Vec<u8>,
    owner: &str,
    rtype: u16,
    class: u16,
    ttl: u32,
    rdata: &[u8],
) {
    encode_name(out, owner);
    out.extend_from_slice(&rtype.to_be_bytes());
    out.extend_from_slice(&class.to_be_bytes());
    out.extend_from_slice(&ttl.to_be_bytes());
    out.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
    out.extend_from_slice(rdata);
}

/// Build a DNS-SD response packet advertising `_panels._tcp.local` PTR, SRV,
/// TXT and A records for the robot. The layout is compatible with the Panels
/// app mDNS discovery parser (which reads answers from both multicast responses
/// and unicast query responses).
pub fn build_mdns_response(
    robot: &PanelsRobot,
    port: u16,
    hostname: Option<&str>,
    ip: Option<Ipv4Addr>,
    ttl_secs: u32,
) -> Vec<u8> {
    let info = robot.get_info();
    let id = info.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let name = info.get("name").and_then(|v| v.as_str()).unwrap_or(id);
    let edition = info.get("edition").and_then(|v| v.as_str()).unwrap_or("");
    let assets_version = info
        .get("assetsVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let auth_mode = info
        .pointer("/auth/mode")
        .and_then(|v| v.as_str())
        .unwrap_or("none");
    let protocol_version = info
        .get("protocolVersion")
        .and_then(|v| v.as_u64())
        .unwrap_or(1);
    let id_label = sanitize_label(id, "robot");
    let instance = format!("{id_label}._panels._tcp.local");
    let host_label = hostname
        .map(|h| h.trim_end_matches('.').to_string())
        .unwrap_or_else(|| format!("{id_label}.local"));
    let ip = ip.unwrap_or(Ipv4Addr::LOCALHOST);
    let ttl = ttl_secs.max(1);

    let mut rdata = Vec::new();
    encode_name(&mut rdata, &instance);

    let mut srv = Vec::new();
    srv.extend_from_slice(&0u16.to_be_bytes());
    srv.extend_from_slice(&0u16.to_be_bytes());
    srv.extend_from_slice(&port.to_be_bytes());
    encode_name(&mut srv, &host_label);

    let mut txt = Vec::new();
    let entries = [
        format!("id={id}"),
        format!("name={name}"),
        format!("edition={edition}"),
        format!("transport=http"),
        format!("assetsVersion={assets_version}"),
        format!("auth={auth_mode}"),
        format!("protocolVersion={protocol_version}"),
    ];
    for entry in entries {
        let bytes = entry.as_bytes();
        let len = bytes.len().min(255);
        txt.push(len as u8);
        txt.extend_from_slice(&bytes[..len]);
    }

    let mut packet = Vec::new();
    // Header: response + authoritative answer, 0 questions, 4 answers.
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&0x8400u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&4u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());
    packet.extend_from_slice(&0u16.to_be_bytes());

    write_record(&mut packet, "_panels._tcp.local", 12, 1, ttl, &rdata);
    write_record(&mut packet, &instance, 33, 1, ttl, &srv);
    write_record(&mut packet, &instance, 16, 1, ttl, &txt);
    write_record(&mut packet, &host_label, 1, 1, ttl, &ip.octets());
    packet
}

pub fn mdns_packet(robot: &PanelsRobot, port: u16, config: &MdnsConfig) -> Vec<u8> {
    build_mdns_response(
        robot,
        port,
        config.hostname.as_deref(),
        config.ip,
        config.ttl_secs,
    )
}

/// Start a background mDNS announcer that sends unsolicited DNS-SD responses
/// to the mDNS multicast group. Returns `Ok(None)` when disabled.
pub fn start_mdns(
    robot: Arc<PanelsRobot>,
    port: u16,
    config: MdnsConfig,
) -> std::io::Result<Option<MdnsHandle>> {
    if !config.enabled {
        return Ok(None);
    }
    let target: SocketAddr = config
        .multicast_target
        .parse()
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid mDNS target"))?;
    let socket = UdpSocket::bind("0.0.0.0:0")?;
    let _ = socket.set_multicast_ttl_v4(255);
    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = stop.clone();
    let thread = std::thread::Builder::new()
        .name("panels-mdns".into())
        .spawn(move || {
            while !stop_thread.load(Ordering::Relaxed) {
                let packet = mdns_packet(&robot, port, &config);
                if !packet.is_empty() {
                    let _ = socket.send_to(&packet, target);
                }
                std::thread::sleep(Duration::from_millis(config.interval_ms.max(100)));
            }
        })?;
    Ok(Some(MdnsHandle {
        stop,
        thread: Some(thread),
    }))
}
