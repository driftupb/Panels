use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;

pub const DEFAULT_TTL_MS: u64 = 2500;
pub const DEFAULT_FORGET_MS: u64 = 30_000;
pub const MDNS_SERVICE: &str = "_panels._tcp.local";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Capabilities {
    #[serde(default)]
    pub ws: bool,
    #[serde(default)]
    pub batch: bool,
    #[serde(default)]
    pub settings: bool,
    #[serde(default, rename = "declarativeOnly")]
    pub declarative_only: bool,
}

impl Default for Capabilities {
    fn default() -> Self {
        Self {
            ws: true,
            batch: true,
            settings: true,
            declarative_only: false,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Limits {
    #[serde(default = "default_max_concurrent", rename = "maxConcurrentRequests")]
    pub max_concurrent_requests: u32,
    #[serde(default = "default_max_telemetry_hz", rename = "maxTelemetryHz")]
    pub max_telemetry_hz: f64,
}

fn default_max_concurrent() -> u32 {
    6
}
fn default_max_telemetry_hz() -> f64 {
    60.0
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_concurrent_requests: default_max_concurrent(),
            max_telemetry_hz: default_max_telemetry_hz(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct DiscoveryRobot {
    pub id: String,
    pub name: String,
    pub address: String,
    pub transport: String,
    #[serde(rename = "assetsVersion")]
    pub assets_version: String,
    #[serde(rename = "authMode")]
    pub auth_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub capabilities: Capabilities,
    pub limits: Limits,
    pub online: bool,
    #[serde(rename = "lastSeen")]
    pub last_seen: u64,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiscoveryEvent {
    Online(String),
    Offline(String),
}

impl fmt::Display for DiscoveryEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DiscoveryEvent::Online(id) => write!(f, "online:{id}"),
            DiscoveryEvent::Offline(id) => write!(f, "offline:{id}"),
        }
    }
}

#[derive(Debug, Deserialize)]
struct BeaconAuth {
    #[serde(default)]
    mode: Option<String>,
}

/// Compact UDP beacon packet sent by microcontrollers:
/// `{"t":"panels.beacon","id":"...","name":"...","port":8080,...}`
#[derive(Debug, Deserialize)]
struct UdpBeacon {
    #[serde(rename = "t", default)]
    kind: Option<String>,
    id: String,
    #[serde(default)]
    name: String,
    port: u16,
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    transport: Option<String>,
    #[serde(default, rename = "protocolVersion")]
    protocol_version: Option<u32>,
    #[serde(default, rename = "assetsVersion")]
    assets_version: Option<String>,
    #[serde(default)]
    auth: Option<BeaconAuth>,
    #[serde(default, rename = "authMode")]
    auth_mode: Option<String>,
    #[serde(default)]
    icon: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    capabilities: Option<Capabilities>,
    #[serde(default)]
    limits: Option<Limits>,
    #[serde(default, rename = "ttlMs")]
    ttl_ms: Option<u64>,
}

#[derive(Clone, Debug)]
pub struct ParsedBeacon {
    pub robot: DiscoveryRobot,
    pub ttl_ms: u64,
    pub protocol_version: u32,
}

fn normalize_host(host: &str, is_ipv6: bool) -> String {
    if is_ipv6 {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

pub fn parse_udp_beacon(payload: &[u8], source_ip: &str, now_ms: u64) -> Result<ParsedBeacon, String> {
    let beacon: UdpBeacon = serde_json::from_slice(payload).map_err(|e| format!("invalid beacon JSON: {e}"))?;
    if let Some(kind) = &beacon.kind {
        if kind != "panels.beacon" {
            return Err(format!("unexpected beacon type: {kind}"));
        }
    }
    if beacon.id.trim().is_empty() {
        return Err("beacon id must not be empty".into());
    }
    if beacon.port == 0 {
        return Err("beacon port must be > 0".into());
    }
    if let Some(version) = beacon.protocol_version {
        if version != 1 {
            return Err(format!("unsupported panels protocolVersion: {version}"));
        }
    }
    // Prefer the actual UDP source address so a payload cannot redirect a robot id
    // to an arbitrary host (id-collision / address hijack).
    let host = if !source_ip.trim().is_empty() {
        source_ip
    } else {
        beacon
            .host
            .as_deref()
            .filter(|h| !h.trim().is_empty() && *h != "0.0.0.0" && *h != "::")
            .unwrap_or("127.0.0.1")
    };
    let is_ipv6 = host.contains(':') && !host.starts_with('[');
    let path = beacon.path.unwrap_or_default();
    let path = if path.is_empty() || path.starts_with('/') {
        path
    } else {
        format!("/{path}")
    };
    let transport = beacon.transport.unwrap_or_else(|| "http".to_string());
    let scheme = if transport == "https" { "https" } else { "http" };
    let address = format!(
        "{scheme}://{}:{}{}",
        normalize_host(host, is_ipv6),
        beacon.port,
        path
    );
    let id = beacon.id.trim().to_string();
    let name = if beacon.name.trim().is_empty() {
        id.clone()
    } else {
        beacon.name
    };
    let auth_mode = beacon
        .auth
        .and_then(|a| a.mode)
        .or(beacon.auth_mode)
        .unwrap_or_else(|| "none".to_string());
    let robot = DiscoveryRobot {
        id,
        name,
        address,
        transport,
        assets_version: beacon.assets_version.unwrap_or_default(),
        auth_mode,
        icon: beacon.icon,
        description: beacon.description,
        capabilities: beacon.capabilities.unwrap_or_default(),
        limits: beacon.limits.unwrap_or_default(),
        online: true,
        last_seen: now_ms,
        source: "udp".to_string(),
    };
    Ok(ParsedBeacon {
        robot,
        ttl_ms: beacon.ttl_ms.unwrap_or(DEFAULT_TTL_MS).clamp(100, 60_000),
        protocol_version: beacon.protocol_version.unwrap_or(1),
    })
}

pub fn parse_mdns_txt(entries: &[String]) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for entry in entries {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        match entry.split_once('=') {
            Some((key, value)) => {
                map.insert(key.trim().to_string(), value.trim().to_string());
            }
            None => {
                map.insert(entry.to_string(), "true".to_string());
            }
        }
    }
    map
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MdnsRecord {
    pub service: String,
    pub instance: String,
    pub host: String,
    pub port: u16,
    pub txt: BTreeMap<String, String>,
}

fn txt_get<'a>(txt: &'a BTreeMap<String, String>, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(value) = txt.get(*key) {
            return Some(value.as_str());
        }
    }
    None
}

fn txt_bool(txt: &BTreeMap<String, String>, keys: &[&str], default: bool) -> bool {
    match txt_get(txt, keys) {
        Some(value) => matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"),
        None => default,
    }
}

pub fn mdns_record_to_robot(record: &MdnsRecord, now_ms: u64) -> Result<(DiscoveryRobot, u64), String> {
    if !record.service.eq_ignore_ascii_case(MDNS_SERVICE) && !record.service.to_ascii_lowercase().contains("_panels._tcp") {
        return Err(format!("unexpected mDNS service: {}", record.service));
    }
    if record.port == 0 {
        return Err("mDNS SRV port must be > 0".into());
    }
    let host = record
        .host
        .trim()
        .trim_end_matches('.')
        .trim()
        .to_string();
    if host.is_empty() {
        return Err("mDNS record is missing a host address".into());
    }
    let txt = &record.txt;
    let id = txt_get(txt, &["id", "robotId", "robot_id"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            record
                .instance
                .split('.')
                .next()
                .unwrap_or("robot")
                .trim()
                .to_string()
        });
    let name = txt_get(txt, &["name", "robotName"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| id.clone());
    let transport = txt_get(txt, &["transport"]).unwrap_or("http").to_string();
    let scheme = if transport == "https" { "https" } else { "http" };
    let is_ipv6 = host.contains(':') && !host.starts_with('[');
    let address = format!("{scheme}://{}:{}", normalize_host(&host, is_ipv6), record.port);
    let auth_mode = txt_get(txt, &["authMode", "auth", "auth_mode"])
        .unwrap_or("none")
        .to_string();
    let capabilities = Capabilities {
        ws: txt_bool(txt, &["ws"], true),
        batch: txt_bool(txt, &["batch"], true),
        settings: txt_bool(txt, &["settings"], true),
        declarative_only: txt_bool(txt, &["declarativeOnly", "declarative_only"], false),
    };
    let limits = Limits {
        max_concurrent_requests: txt_get(txt, &["maxConcurrentRequests", "max_concurrent_requests"])
            .and_then(|v| v.parse().ok())
            .unwrap_or(6),
        max_telemetry_hz: txt_get(txt, &["maxTelemetryHz", "max_telemetry_hz"])
            .and_then(|v| v.parse().ok())
            .unwrap_or(60.0),
    };
    let ttl_ms = txt_get(txt, &["ttlMs", "ttl_ms"])
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(DEFAULT_TTL_MS)
        .clamp(100, 60_000);
    let robot = DiscoveryRobot {
        id,
        name,
        address,
        transport,
        assets_version: txt_get(txt, &["assetsVersion", "assets_version", "version"])
            .unwrap_or("")
            .to_string(),
        auth_mode,
        icon: txt_get(txt, &["icon"]).map(|s| s.to_string()),
        description: txt_get(txt, &["description", "desc"]).map(|s| s.to_string()),
        capabilities,
        limits,
        online: true,
        last_seen: now_ms,
        source: "mdns".to_string(),
    };
    Ok((robot, ttl_ms))
}

// ---------------------------------------------------------------------------
// Minimal DNS packet reader for mDNS responses
// ---------------------------------------------------------------------------

fn read_u16(bytes: &[u8], pos: usize) -> Result<u16, String> {
    bytes
        .get(pos..pos + 2)
        .map(|b| u16::from_be_bytes([b[0], b[1]]))
        .ok_or_else(|| "truncated DNS packet".to_string())
}

fn read_u32(bytes: &[u8], pos: usize) -> Result<u32, String> {
    bytes
        .get(pos..pos + 4)
        .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
        .ok_or_else(|| "truncated DNS packet".to_string())
}

fn decode_name(packet: &[u8], start: usize) -> Result<(String, usize), String> {
    let mut labels: Vec<String> = Vec::new();
    let mut pos = start;
    let mut jumped = false;
    let mut next_pos = start;
    let mut visited = HashSet::new();
    let mut steps = 0usize;
    loop {
        if pos >= packet.len() {
            return Err("truncated DNS name".into());
        }
        if !visited.insert(pos) || steps > 128 {
            return Err("DNS name compression loop".into());
        }
        steps += 1;
        let len = packet[pos];
        if len == 0 {
            if !jumped {
                next_pos = pos + 1;
            }
            break;
        }
        if len & 0b1100_0000 == 0b1100_0000 {
            if pos + 1 >= packet.len() {
                return Err("truncated DNS pointer".into());
            }
            let pointer = (((len & 0b0011_1111) as usize) << 8) | packet[pos + 1] as usize;
            if !jumped {
                next_pos = pos + 2;
                jumped = true;
            }
            pos = pointer;
            continue;
        }
        if len & 0b1100_0000 != 0 {
            return Err("unsupported DNS label type".into());
        }
        let len = len as usize;
        let label_start = pos + 1;
        let label_end = label_start + len;
        if label_end > packet.len() {
            return Err("truncated DNS label".into());
        }
        labels.push(String::from_utf8_lossy(&packet[label_start..label_end]).into_owned());
        pos = label_end;
    }
    Ok((labels.join("."), next_pos))
}

fn decode_txt(rdata: &[u8]) -> Result<BTreeMap<String, String>, String> {
    let mut strings = Vec::new();
    let mut pos = 0;
    while pos < rdata.len() {
        let len = rdata[pos] as usize;
        pos += 1;
        if pos + len > rdata.len() {
            return Err("truncated TXT record".into());
        }
        strings.push(String::from_utf8_lossy(&rdata[pos..pos + len]).into_owned());
        pos += len;
    }
    Ok(parse_mdns_txt(&strings))
}

#[derive(Default)]
struct MdnsBuilder {
    service: String,
    instance: String,
    port: Option<u16>,
    target: Option<String>,
    txt: BTreeMap<String, String>,
}

/// Parse an mDNS response packet containing `_panels._tcp.local` PTR, SRV,
/// TXT and A records into discovery entries.
pub fn parse_mdns_packet(
    packet: &[u8],
    resolved_address: Option<&str>,
    now_ms: u64,
) -> Result<Vec<DiscoveryRobot>, String> {
    if packet.len() < 12 {
        return Err("packet shorter than DNS header".into());
    }
    let flags = read_u16(packet, 2)?;
    let is_response = (flags & 0x8000) != 0;
    if !is_response {
        return Ok(vec![]);
    }
    let qdcount = read_u16(packet, 4)? as usize;
    let ancount = read_u16(packet, 6)? as usize;
    let nscount = read_u16(packet, 8)? as usize;
    let arcount = read_u16(packet, 10)? as usize;

    let mut pos = 12usize;
    for _ in 0..qdcount {
        let (_, next) = decode_name(packet, pos)?;
        pos = next + 4;
        if pos > packet.len() {
            return Err("truncated DNS question".into());
        }
    }

    let mut builders: HashMap<String, MdnsBuilder> = HashMap::new();
    let mut a_records: HashMap<String, String> = HashMap::new();

    for _ in 0..(ancount + nscount + arcount) {
        let (owner, next) = decode_name(packet, pos)?;
        pos = next;
        if pos + 10 > packet.len() {
            return Err("truncated DNS record header".into());
        }
        let rtype = read_u16(packet, pos)?;
        let _rclass = read_u16(packet, pos + 2)?;
        let _ttl = read_u32(packet, pos + 4)?;
        let rdlen = read_u16(packet, pos + 8)? as usize;
        let rdata_start = pos + 10;
        let rdata_end = rdata_start + rdlen;
        if rdata_end > packet.len() {
            return Err("truncated DNS rdata".into());
        }
        let rdata = &packet[rdata_start..rdata_end];
        pos = rdata_end;

        let owner_lower = owner.trim_end_matches('.').to_ascii_lowercase();
        let is_panels_instance = owner_lower.ends_with("._panels._tcp.local");
        let is_panels_service = owner_lower == "_panels._tcp.local";
        match rtype {
            12 => {
                // PTR
                if is_panels_service {
                    if let Ok((target, _)) = decode_name(packet, rdata_start) {
                        let entry = builders.entry(target.to_ascii_lowercase()).or_default();
                        entry.service = owner;
                        entry.instance = target;
                    }
                }
            }
            33 => {
                // SRV - only for Panels service instances
                if is_panels_instance && rdlen >= 6 {
                    let port = read_u16(rdata, 4)?;
                    let (target, _) = decode_name(packet, rdata_start + 6)?;
                    let entry = builders.entry(owner_lower.clone()).or_default();
                    if entry.instance.is_empty() {
                        entry.instance = owner.clone();
                    }
                    entry.service = MDNS_SERVICE.to_string();
                    entry.port = Some(port);
                    entry.target = Some(target);
                }
            }
            16 => {
                // TXT - only for Panels service instances
                if is_panels_instance {
                    let txt = decode_txt(rdata)?;
                    let entry = builders.entry(owner_lower.clone()).or_default();
                    if entry.instance.is_empty() {
                        entry.instance = owner.clone();
                    }
                    entry.service = MDNS_SERVICE.to_string();
                    entry.txt.extend(txt);
                }
            }
            1 => {
                // A
                if rdlen == 4 {
                    let ip = format!("{}.{}.{}.{}", rdata[0], rdata[1], rdata[2], rdata[3]);
                    a_records.insert(owner.trim_end_matches('.').to_ascii_lowercase(), ip);
                }
            }
            _ => {}
        }
    }

    let mut robots = Vec::new();
    let mut seen = HashSet::new();
    for builder in builders.into_values() {
        let instance = if builder.instance.is_empty() {
            continue;
        } else {
            builder.instance.clone()
        };
        if !seen.insert(instance.to_ascii_lowercase()) {
            continue;
        }
        let host = builder
            .target
            .as_deref()
            .map(|t| t.trim_end_matches('.').to_ascii_lowercase())
            .and_then(|target| a_records.get(&target).cloned())
            .or_else(|| resolved_address.map(|s| s.to_string()));
        let Some(host) = host else { continue };
        let Some(port) = builder.port else { continue };
        let record = MdnsRecord {
            service: if builder.service.is_empty() {
                MDNS_SERVICE.to_string()
            } else {
                builder.service
            },
            instance,
            host,
            port,
            txt: builder.txt,
        };
        if let Ok((robot, _)) = mdns_record_to_robot(&record, now_ms) {
            robots.push(robot);
        }
    }
    Ok(robots)
}

/// Build a minimal DNS-SD PTR query for `_panels._tcp.local`.
pub fn build_mdns_query() -> Vec<u8> {
    let mut packet = vec![0u8; 12];
    packet[4..6].copy_from_slice(&1u16.to_be_bytes()); // QDCOUNT=1
    for label in ["_panels", "_tcp", "local"] {
        packet.push(label.len() as u8);
        packet.extend_from_slice(label.as_bytes());
    }
    packet.push(0);
    packet.extend_from_slice(&12u16.to_be_bytes()); // PTR
    packet.extend_from_slice(&1u16.to_be_bytes()); // IN
    packet
}

// ---------------------------------------------------------------------------
// Deduplicating registry with online/offline transitions
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct Entry {
    robot: DiscoveryRobot,
    ttl_ms: u64,
}

#[derive(Debug, Default)]
pub struct DiscoveryRegistry {
    entries: HashMap<String, Entry>,
    forget_ms: u64,
}

impl DiscoveryRegistry {
    pub fn new() -> Self {
        Self {
            entries: HashMap::new(),
            forget_ms: DEFAULT_FORGET_MS,
        }
    }

    pub fn with_forget_ms(forget_ms: u64) -> Self {
        Self {
            entries: HashMap::new(),
            forget_ms,
        }
    }

    fn ingest(&mut self, mut robot: DiscoveryRobot, ttl_ms: u64, now_ms: u64) -> Option<DiscoveryEvent> {
        robot.online = true;
        robot.last_seen = now_ms;
        let id = robot.id.clone();
        if let Some(existing) = self.entries.get_mut(&id) {
            let was_online = existing.robot.online;
            if robot.icon.is_none() {
                robot.icon = existing.robot.icon.clone();
            }
            if robot.description.is_none() {
                robot.description = existing.robot.description.clone();
            }
            existing.robot = robot;
            existing.ttl_ms = ttl_ms.clamp(100, 60_000);
            if !was_online {
                Some(DiscoveryEvent::Online(id))
            } else {
                None
            }
        } else {
            self.entries.insert(
                id.clone(),
                Entry {
                    robot,
                    ttl_ms: ttl_ms.clamp(100, 60_000),
                },
            );
            Some(DiscoveryEvent::Online(id))
        }
    }

    pub fn ingest_udp(
        &mut self,
        payload: &[u8],
        source_ip: &str,
        now_ms: u64,
    ) -> Result<Option<DiscoveryEvent>, String> {
        let parsed = parse_udp_beacon(payload, source_ip, now_ms)?;
        Ok(self.ingest(parsed.robot, parsed.ttl_ms, now_ms))
    }

    pub fn ingest_mdns(
        &mut self,
        record: &MdnsRecord,
        now_ms: u64,
    ) -> Result<Option<DiscoveryEvent>, String> {
        let (robot, ttl_ms) = mdns_record_to_robot(record, now_ms)?;
        Ok(self.ingest(robot, ttl_ms, now_ms))
    }

    pub fn ingest_robot(
        &mut self,
        robot: DiscoveryRobot,
        ttl_ms: u64,
        now_ms: u64,
    ) -> Option<DiscoveryEvent> {
        self.ingest(robot, ttl_ms, now_ms)
    }

    /// Mark stale entries offline and forget entries that have been offline past the forget window.
    pub fn prune(&mut self, now_ms: u64) -> Vec<DiscoveryEvent> {
        let mut events = Vec::new();
        let mut to_remove = Vec::new();
        for (id, entry) in self.entries.iter_mut() {
            let age = now_ms.saturating_sub(entry.robot.last_seen);
            if entry.robot.online && age > entry.ttl_ms {
                entry.robot.online = false;
                events.push(DiscoveryEvent::Offline(id.clone()));
            }
            if !entry.robot.online && age > self.forget_ms {
                to_remove.push(id.clone());
            }
        }
        for id in to_remove {
            self.entries.remove(&id);
        }
        events.sort_by(|a, b| a.to_string().cmp(&b.to_string()));
        events
    }

    pub fn list(&mut self, now_ms: u64) -> Vec<DiscoveryRobot> {
        self.prune(now_ms);
        self.snapshot(now_ms)
    }

    pub fn snapshot(&self, now_ms: u64) -> Vec<DiscoveryRobot> {
        let mut robots: Vec<DiscoveryRobot> = self
            .entries
            .values()
            .map(|entry| {
                let mut robot = entry.robot.clone();
                let age = now_ms.saturating_sub(robot.last_seen);
                robot.online = robot.online && age <= entry.ttl_ms;
                robot
            })
            .collect();
        robots.sort_by(|a, b| {
            b.online
                .cmp(&a.online)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                .then_with(|| a.id.cmp(&b.id))
        });
        robots
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn beacon_json(overrides: &str) -> Vec<u8> {
        let mut value: serde_json::Value = serde_json::json!({
            "t": "panels.beacon",
            "id": "robot-01",
            "name": "Rover Alpha",
            "port": 8080,
            "transport": "http",
            "protocolVersion": 1,
            "assetsVersion": "v1",
            "auth": {"mode": "none"},
            "capabilities": {"ws": true, "batch": true, "settings": true, "declarativeOnly": false},
            "limits": {"maxConcurrentRequests": 6, "maxTelemetryHz": 60},
            "ttlMs": 2000
        });
        if let Ok(patch) = serde_json::from_str::<serde_json::Value>(overrides) {
            for (k, v) in patch.as_object().unwrap() {
                value[k] = v.clone();
            }
        }
        serde_json::to_vec(&value).unwrap()
    }

    #[test]
    fn parses_udp_beacon_and_falls_back_to_source_ip() {
        let packet = beacon_json("{}");
        let parsed = parse_udp_beacon(&packet, "192.168.1.50", 1000).unwrap();
        assert_eq!(parsed.robot.id, "robot-01");
        assert_eq!(parsed.robot.name, "Rover Alpha");
        assert_eq!(parsed.robot.address, "http://192.168.1.50:8080");
        assert_eq!(parsed.robot.source, "udp");
        assert_eq!(parsed.robot.auth_mode, "none");
        assert!(parsed.robot.capabilities.ws);
        assert_eq!(parsed.ttl_ms, 2000);
        assert_eq!(parsed.protocol_version, 1);
        assert!(parsed.robot.online);

        let explicit = beacon_json(r#"{"host":"rover.local","path":"/base"}"#);
        let parsed2 = parse_udp_beacon(&explicit, "10.0.0.2", 5).unwrap();
        // Payload host is ignored in favour of the actual UDP source address.
        assert_eq!(parsed2.robot.address, "http://10.0.0.2:8080/base");
    }

    #[test]
    fn rejects_malformed_beacons() {
        assert!(parse_udp_beacon(b"not json", "1.2.3.4", 0).is_err());
        assert!(parse_udp_beacon(&beacon_json(r#"{"id":""}"#), "1.2.3.4", 0).is_err());
        assert!(parse_udp_beacon(&beacon_json(r#"{"port":0}"#), "1.2.3.4", 0).is_err());
        assert!(parse_udp_beacon(&beacon_json(r#"{"t":"other"}"#), "1.2.3.4", 0).is_err());
        assert!(parse_udp_beacon(&beacon_json(r#"{"protocolVersion":2}"#), "1.2.3.4", 0).is_err());
    }

    #[test]
    fn clamps_beacon_ttl_and_builds_mdns_query() {
        let parsed = parse_udp_beacon(&beacon_json(r#"{"ttlMs":99999999}"#), "10.0.0.2", 1).unwrap();
        assert_eq!(parsed.ttl_ms, 60_000);
        let parsed2 = parse_udp_beacon(&beacon_json(r#"{"ttlMs":1}"#), "10.0.0.2", 1).unwrap();
        assert_eq!(parsed2.ttl_ms, 100);
        let query = build_mdns_query();
        assert_eq!(&query[4..6], &1u16.to_be_bytes());
        assert_eq!(&query[query.len() - 4..], &[0, 12, 0, 1]);
    }

    #[test]
    fn parses_compact_mcu_beacon_with_auth_mode_alias() {
        let packet = br#"{"id":"mcu-1","name":"Pico","port":4102,"authMode":"key","capabilities":{"ws":false,"batch":false,"settings":true,"declarativeOnly":true},"limits":{"maxConcurrentRequests":2,"maxTelemetryHz":5}}"#;
        let parsed = parse_udp_beacon(packet, "192.168.4.2", 42).unwrap();
        assert_eq!(parsed.robot.auth_mode, "key");
        assert!(!parsed.robot.capabilities.ws);
        assert!(parsed.robot.capabilities.declarative_only);
        assert_eq!(parsed.robot.limits.max_concurrent_requests, 2);
        assert_eq!(parsed.robot.limits.max_telemetry_hz, 5.0);
        assert_eq!(parsed.ttl_ms, DEFAULT_TTL_MS);
    }

    #[test]
    fn deduplicates_by_id_and_tracks_online_offline_transitions() {
        let mut registry = DiscoveryRegistry::with_forget_ms(10_000);
        let packet = beacon_json("{}");
        assert_eq!(
            registry.ingest_udp(&packet, "192.168.1.50", 1000).unwrap(),
            Some(DiscoveryEvent::Online("robot-01".into()))
        );
        assert_eq!(registry.ingest_udp(&packet, "192.168.1.50", 1500).unwrap(), None);
        assert_eq!(registry.len(), 1);

        // A second source (mDNS) with the same id updates the address, never duplicates.
        let record = MdnsRecord {
            service: MDNS_SERVICE.into(),
            instance: "robot-01._panels._tcp.local".into(),
            host: "192.168.1.51".into(),
            port: 9090,
            txt: parse_mdns_txt(&["id=robot-01".into(), "name=Rover Alpha".into()]),
        };
        assert_eq!(registry.ingest_mdns(&record, 2000).unwrap(), None);
        assert_eq!(registry.len(), 1);
        let list = registry.list(2000);
        assert_eq!(list[0].address, "http://192.168.1.51:9090");
        assert_eq!(list[0].source, "mdns");

        // TTL expiry marks offline once, then re-announcement brings it back online.
        let events = registry.prune(2000 + 3000);
        assert_eq!(events, vec![DiscoveryEvent::Offline("robot-01".into())]);
        assert_eq!(registry.prune(6000), vec![]);
        let offline = registry.snapshot(6000);
        assert_eq!(offline.len(), 1);
        assert!(!offline[0].online);

        assert_eq!(
            registry.ingest_udp(&packet, "192.168.1.50", 7000).unwrap(),
            Some(DiscoveryEvent::Online("robot-01".into()))
        );
        assert!(registry.snapshot(7000)[0].online);

        // Long-stale entries are forgotten.
        registry.prune(7000 + 20_000);
        assert_eq!(registry.len(), 0);
    }

    #[test]
    fn snapshot_computes_online_without_explicit_prune() {
        let mut registry = DiscoveryRegistry::new();
        registry.ingest_udp(&beacon_json("{}"), "10.0.0.1", 1000).unwrap();
        assert!(registry.snapshot(1500)[0].online);
        assert!(!registry.snapshot(4000)[0].online);
    }

    #[test]
    fn mdns_txt_conversion_supports_capabilities_and_limits() {
        let txt = parse_mdns_txt(&[
            "id=robot-mdns".into(),
            "name=Jetson Rover".into(),
            "ws=true".into(),
            "batch=true".into(),
            "settings=true".into(),
            "declarativeOnly=false".into(),
            "maxConcurrentRequests=4".into(),
            "maxTelemetryHz=30".into(),
            "assetsVersion=abc123".into(),
            "icon=/panels/v1/assets/icon.svg".into(),
        ]);
        let record = MdnsRecord {
            service: "_panels._tcp.local".into(),
            instance: "robot-mdns._panels._tcp.local".into(),
            host: "jetson.local.".into(),
            port: 8080,
            txt,
        };
        let (robot, ttl) = mdns_record_to_robot(&record, 123).unwrap();
        assert_eq!(robot.id, "robot-mdns");
        assert_eq!(robot.name, "Jetson Rover");
        assert_eq!(robot.address, "http://jetson.local:8080");
        assert_eq!(robot.assets_version, "abc123");
        assert_eq!(robot.capabilities.ws, true);
        assert_eq!(robot.limits.max_concurrent_requests, 4);
        assert_eq!(robot.limits.max_telemetry_hz, 30.0);
        assert_eq!(robot.icon.as_deref(), Some("/panels/v1/assets/icon.svg"));
        assert_eq!(ttl, DEFAULT_TTL_MS);
    }

    fn encode_name(name: &str) -> Vec<u8> {
        let mut out = Vec::new();
        for label in name.trim_end_matches('.').split('.') {
            if label.is_empty() {
                continue;
            }
            out.push(label.len() as u8);
            out.extend_from_slice(label.as_bytes());
        }
        out.push(0);
        out
    }

    fn record_raw(owner: &[u8], rtype: u16, rdata: &[u8]) -> Vec<u8> {
        let mut out = owner.to_vec();
        out.extend_from_slice(&rtype.to_be_bytes());
        out.extend_from_slice(&1u16.to_be_bytes()); // IN
        out.extend_from_slice(&120u32.to_be_bytes());
        out.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
        out.extend_from_slice(rdata);
        out
    }

    fn txt_rdata(entries: &[&str]) -> Vec<u8> {
        let mut out = Vec::new();
        for entry in entries {
            out.push(entry.len() as u8);
            out.extend_from_slice(entry.as_bytes());
        }
        out
    }

    fn build_mdns_packet() -> Vec<u8> {
        let mut packet = vec![0u8; 12];
        let records = vec![
            (
                12,
                encode_name("_panels._tcp.local"),
                encode_name("robot-01._panels._tcp.local"),
            ),
            (
                16,
                encode_name("robot-01._panels._tcp.local"),
                txt_rdata(&["id=robot-01", "name=mDNS Rover", "ws=true"]),
            ),
            (
                33,
                encode_name("robot-01._panels._tcp.local"),
                {
                    let mut rdata = vec![0, 0, 0, 0];
                    rdata.extend_from_slice(&8080u16.to_be_bytes());
                    rdata.extend_from_slice(&encode_name("robot-01.local"));
                    rdata
                },
            ),
            (1, encode_name("robot-01.local"), vec![192, 168, 1, 50]),
        ];
        // header: response, 0 questions, 4 answers
        packet[2..4].copy_from_slice(&0x8400u16.to_be_bytes());
        packet[6..8].copy_from_slice(&(records.len() as u16).to_be_bytes());
        for (rtype, owner, rdata) in records {
            packet.extend_from_slice(&record_raw(&owner, rtype, &rdata));
        }
        packet
    }

    #[test]
    fn parses_mdns_response_packet_with_ptr_srv_txt_a() {
        let packet = build_mdns_packet();
        let robots = parse_mdns_packet(&packet, None, 5000).unwrap();
        assert_eq!(robots.len(), 1);
        let robot = &robots[0];
        assert_eq!(robot.id, "robot-01");
        assert_eq!(robot.name, "mDNS Rover");
        assert_eq!(robot.address, "http://192.168.1.50:8080");
        assert_eq!(robot.source, "mdns");
        assert_eq!(robot.last_seen, 5000);
        assert!(robot.capabilities.ws);
        assert_eq!(robot.auth_mode, "none");
    }

    #[test]
    fn mdns_packet_uses_resolved_address_when_no_a_record_and_ignores_queries() {
        let mut packet = build_mdns_packet();
        // Truncate before the A record by rewriting counts: PTR + TXT + SRV only.
        let mut only_three = packet.clone();
        only_three[6..8].copy_from_slice(&3u16.to_be_bytes());
        // Remove the last record using rdlength calculation.
        let mut pos = 12usize;
        for _ in 0..3 {
            let (_, next) = decode_name(&only_three, pos).unwrap();
            let rdlen = read_u16(&only_three, next + 8).unwrap() as usize;
            pos = next + 10 + rdlen;
        }
        only_three.truncate(pos);
        let robots = parse_mdns_packet(&only_three, Some("10.9.8.7"), 10).unwrap();
        assert_eq!(robots[0].address, "http://10.9.8.7:8080");

        // A DNS query (QR=0) yields no robots.
        packet[2] = 0;
        packet[3] = 0;
        assert!(parse_mdns_packet(&packet, None, 10).unwrap().is_empty());
        assert!(parse_mdns_packet(&[0u8; 4], None, 0).is_err());
    }

    #[test]
    fn parses_compressed_dns_names() {
        // PTR introduces the instance, then TXT/SRV owners use a compression
        // pointer back to it and the SRV target is referenced by an A record.
        let mut packet = vec![0u8; 12];
        packet[2..4].copy_from_slice(&0x8400u16.to_be_bytes());
        packet[6..8].copy_from_slice(&4u16.to_be_bytes());
        let owner_service = encode_name("_panels._tcp.local");
        let instance_bytes = encode_name("robot-c._panels._tcp.local");
        let instance_offset = 12 + owner_service.len() + 10;
        assert!(instance_offset < 0x3fff);

        // PTR
        packet.extend_from_slice(&owner_service);
        packet.extend_from_slice(&12u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&(instance_bytes.len() as u16).to_be_bytes());
        packet.extend_from_slice(&instance_bytes);

        let pointer = [0xC0u8 | ((instance_offset >> 8) as u8), (instance_offset & 0xff) as u8];

        // TXT (owner via compression pointer)
        let txt = txt_rdata(&["id=robot-c", "name=Compressed"]);
        packet.extend_from_slice(&pointer);
        packet.extend_from_slice(&16u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&(txt.len() as u16).to_be_bytes());
        packet.extend_from_slice(&txt);

        // SRV (owner via compression pointer, target = robot-c.local)
        let mut srv = vec![0, 0, 0, 0];
        srv.extend_from_slice(&8080u16.to_be_bytes());
        srv.extend_from_slice(&encode_name("robot-c.local"));
        packet.extend_from_slice(&pointer);
        packet.extend_from_slice(&33u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&(srv.len() as u16).to_be_bytes());
        packet.extend_from_slice(&srv);

        // A for robot-c.local
        packet.extend_from_slice(&encode_name("robot-c.local"));
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&4u16.to_be_bytes());
        packet.extend_from_slice(&[1, 2, 3, 4]);

        let robots = parse_mdns_packet(&packet, None, 1).unwrap();
        assert_eq!(robots.len(), 1);
        assert_eq!(robots[0].id, "robot-c");
        assert_eq!(robots[0].name, "Compressed");
        assert_eq!(robots[0].address, "http://1.2.3.4:8080");
    }

    #[test]
    fn unrelated_mdns_services_are_ignored() {
        let mut packet = vec![0u8; 12];
        packet[2..4].copy_from_slice(&0x8400u16.to_be_bytes());
        packet[6..8].copy_from_slice(&4u16.to_be_bytes());
        let instance = encode_name("printer._ipp._tcp.local");
        packet.extend_from_slice(&encode_name("_ipp._tcp.local"));
        packet.extend_from_slice(&12u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&(instance.len() as u16).to_be_bytes());
        packet.extend_from_slice(&instance);
        let txt = txt_rdata(&["id=fake-robot", "name=Not Panels"]);
        packet.extend_from_slice(&instance);
        packet.extend_from_slice(&16u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&(txt.len() as u16).to_be_bytes());
        packet.extend_from_slice(&txt);
        let mut srv = vec![0, 0, 0, 0];
        srv.extend_from_slice(&631u16.to_be_bytes());
        srv.extend_from_slice(&encode_name("printer.local"));
        packet.extend_from_slice(&instance);
        packet.extend_from_slice(&33u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&(srv.len() as u16).to_be_bytes());
        packet.extend_from_slice(&srv);
        packet.extend_from_slice(&encode_name("printer.local"));
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&4u16.to_be_bytes());
        packet.extend_from_slice(&[192, 168, 1, 99]);
        assert!(parse_mdns_packet(&packet, None, 1).unwrap().is_empty());
    }

    #[test]
    fn mdns_packet_without_srv_port_is_ignored() {
        let mut packet = vec![0u8; 12];
        packet[2..4].copy_from_slice(&0x8400u16.to_be_bytes());
        packet[6..8].copy_from_slice(&2u16.to_be_bytes());
        let instance = encode_name("robot-noport._panels._tcp.local");
        packet.extend_from_slice(&encode_name("_panels._tcp.local"));
        packet.extend_from_slice(&12u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&(instance.len() as u16).to_be_bytes());
        packet.extend_from_slice(&instance);
        let txt = txt_rdata(&["id=robot-noport"]);
        packet.extend_from_slice(&instance);
        packet.extend_from_slice(&16u16.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet.extend_from_slice(&120u32.to_be_bytes());
        packet.extend_from_slice(&(txt.len() as u16).to_be_bytes());
        packet.extend_from_slice(&txt);
        assert!(parse_mdns_packet(&packet, Some("1.2.3.4"), 1).unwrap().is_empty());
    }
}
