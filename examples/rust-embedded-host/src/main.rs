//! Host-runnable example for the embedded Rust SDK (`panels-embedded`).
//!
//! Uses the transport-neutral embedded core and bounded HTTP codec over
//! blocking `std::net::TcpListener` sockets (for local demos and the
//! cross-language interop matrix). On real MCUs the same core is driven by
//! `panels_embedded::embassy` over `embassy-net`.
//!
//! Usage:
//!   rust-embedded-host [--host 127.0.0.1] [--port 4105] [--key SECRET]
//!   rust-embedded-host --emit-beacon [--host 127.0.0.1] [--port 4105]

use panels_embedded::http::parse_request;
use panels_embedded::panels_protocol::{
    AssetSpec, BeaconOptions, ComponentSpec, Error as ProtoError, InfoConfig, JsonWriter,
    ManifestSpec, TemplateGroupSpec, TemplateSpec,
};
use panels_embedded::{DeviceConfig, EmbeddedRobot, HttpRequest, StaticFile};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

static TELEMETRY_CFG: &str = "{\"title\":\"Telemetry\",\"topic\":\"telemetry\",\"metrics\":[{\"key\":\"battery\",\"label\":\"Battery\",\"unit\":\"%\"},{\"key\":\"speed\",\"label\":\"Speed\",\"unit\":\"m/s\"}]}";
static CONTROLS_CFG: &str = "{\"title\":\"Controls\",\"actions\":[{\"label\":\"Beep\",\"topic\":\"command\",\"payload\":{\"beep\":true}}]}";
static BADGE_CFG: &str = "{\"label\":\"Battery\",\"topic\":\"telemetry\",\"field\":\"battery\",\"unit\":\"%\"}";
static SETTINGS_SCHEMA: &str = "{\"sections\":[{\"id\":\"node\",\"title\":\"Node\",\"fields\":[{\"key\":\"enabled\",\"label\":\"Enabled\",\"type\":\"boolean\",\"default\":true},{\"key\":\"rate\",\"label\":\"Rate (Hz)\",\"type\":\"range\",\"min\":1,\"max\":10,\"step\":1,\"default\":2},{\"key\":\"mode\",\"label\":\"Mode\",\"type\":\"select\",\"options\":[{\"label\":\"Low\",\"value\":\"low\"},{\"label\":\"High\",\"value\":\"high\"}],\"default\":\"low\"},{\"key\":\"name\",\"label\":\"Name\",\"type\":\"string\",\"default\":\"Fixture\"},{\"key\":\"reboot\",\"label\":\"Reboot\",\"type\":\"action\"}]}]}";

const TELEMETRY_TOPICS: &[&str] = &["telemetry"];
const COMMAND_TOPICS: &[&str] = &["command"];
const WIDGET_IDS_1: &[&str] = &["telemetry"];
const WIDGET_IDS_2: &[&str] = &["controls"];
const NAVLET_IDS: &[&str] = &["workspaces", "badge"];

static ASSETS: &[AssetSpec<'static>] = &[AssetSpec {
    path: "/panels/v1/assets/icon.svg",
    kind: "icon",
    etag: Some("\"icon-1\""),
    sha256: None,
    size: None,
}];
static WIDGETS: &[ComponentSpec<'static>] = &[
    ComponentSpec::builtin("telemetry", "Telemetry", "telemetry")
        .with_config(TELEMETRY_CFG)
        .with_size(3, 2)
        .with_topics(TELEMETRY_TOPICS),
    ComponentSpec::builtin("controls", "Controls", "controls")
        .with_config(CONTROLS_CFG)
        .with_size(3, 2)
        .with_topics(COMMAND_TOPICS),
];
static NAVLETS: &[ComponentSpec<'static>] = &[
    ComponentSpec::builtin("workspaces", "Workspaces", "workspaces"),
    ComponentSpec::builtin("badge", "Battery Badge", "badge")
        .with_config(BADGE_CFG)
        .with_topics(TELEMETRY_TOPICS),
];
static GROUPS: &[TemplateGroupSpec<'static>] = &[
    TemplateGroupSpec { x: 0, y: 0, w: 4, h: 3, widget_ids: WIDGET_IDS_1 },
    TemplateGroupSpec { x: 4, y: 0, w: 4, h: 3, widget_ids: WIDGET_IDS_2 },
];
static TEMPLATES: &[TemplateSpec<'static>] = &[TemplateSpec {
    name: "Fixture Dashboard",
    widgets: GROUPS,
    navlets: NAVLET_IDS,
}];
static MANIFEST: ManifestSpec<'static> = ManifestSpec {
    assets_version: "fixture-1",
    assets_base_url: None,
    assets: ASSETS,
    widgets: WIDGETS,
    navlets: NAVLETS,
    templates: TEMPLATES,
    settings_schema_json: Some(SETTINGS_SCHEMA),
};
const ICON_SVG: &[u8] = b"<svg/>";
static FILES: &[StaticFile<'static>] = &[StaticFile::new("icon.svg", ICON_SVG, "image/svg+xml")
    .with_etag("\"icon-1\"")];

struct HostState {
    name: [u8; 32],
    name_len: usize,
    last_topic: [u8; 64],
    last_topic_len: usize,
    last_payload: [u8; 128],
    last_payload_len: usize,
}

impl HostState {
    fn new() -> Self {
        let mut state = Self {
            name: [0; 32],
            name_len: 0,
            last_topic: [0; 64],
            last_topic_len: 0,
            last_payload: [0; 128],
            last_payload_len: 0,
        };
        let initial = b"Fixture";
        state.name[..initial.len()].copy_from_slice(initial);
        state.name_len = initial.len();
        state
    }

    fn name_str(&self) -> &str {
        core::str::from_utf8(&self.name[..self.name_len]).unwrap_or("")
    }

    fn topic_str(&self) -> &str {
        core::str::from_utf8(&self.last_topic[..self.last_topic_len]).unwrap_or("")
    }

    fn payload_bytes(&self) -> &[u8] {
        &self.last_payload[..self.last_payload_len]
    }

    fn payload_str(&self) -> &str {
        core::str::from_utf8(self.payload_bytes()).unwrap_or("null")
    }
}

fn write_settings(state: &HostState, writer: &mut JsonWriter<'_>) -> Result<(), ProtoError> {
    writer.raw("{\"enabled\":true,\"rate\":2,\"mode\":\"low\",\"name\":")?;
    writer.string(state.name_str())?;
    writer.raw("}")
}

fn on_settings_patch(state: &mut HostState, body: &[u8]) {
    let mut buffer = [0u8; 32];
    if let Some(name) = panels_embedded::json_string_field(body, b"name", &mut buffer) {
        let bytes = name.as_bytes();
        let len = bytes.len().min(state.name.len());
        state.name[..len].copy_from_slice(&bytes[..len]);
        state.name_len = len;
    }
}

fn write_topic(state: &mut HostState, topic: &str, writer: &mut JsonWriter<'_>) -> bool {
    match topic {
        "telemetry" => writer.raw("{\"battery\":90}").is_ok(),
        "drive" => writer.raw("{\"speed\":0,\"led\":false}").is_ok(),
        "panels.logs" => writer.raw("[{\"level\":\"info\",\"message\":\"tick\"}]").is_ok(),
        "panels.echo" => {
            let ok = writer.raw("{\"topic\":").is_ok()
                && writer.string(state.topic_str()).is_ok()
                && writer.raw(",\"payload\":").is_ok()
                && writer
                    .raw(if state.last_payload_len > 0 {
                        state.payload_str()
                    } else {
                        "null"
                    })
                    .is_ok()
                && writer.byte(b'}').is_ok();
            ok
        }
        _ => false,
    }
}

fn on_publish(state: &mut HostState, topic: &str, payload: &[u8]) {
    let topic_bytes = topic.as_bytes();
    let topic_len = topic_bytes.len().min(state.last_topic.len());
    state.last_topic[..topic_len].copy_from_slice(&topic_bytes[..topic_len]);
    state.last_topic_len = topic_len;
    let payload_len = payload.len().min(state.last_payload.len());
    state.last_payload[..payload_len].copy_from_slice(&payload[..payload_len]);
    state.last_payload_len = payload_len;
    println!("PUBLISH {topic} {}", state.payload_str());
    use std::io::Write as _;
    let _ = std::io::stdout().flush();
}

fn build_robot(key: Option<&'static str>) -> EmbeddedRobot<'static, HostState> {
    let mut info = InfoConfig::new("fixture-robot", "Fixture Robot", "Fixture Edition", "fixture-1");
    info.icon = Some("/panels/v1/assets/icon.svg");
    info.description = Some("Shared conformance robot");
    info.declarative_only = true;
    info.max_concurrent_requests = 4;
    info.max_telemetry_hz = 10;
    let mut robot = EmbeddedRobot::new(
        DeviceConfig {
            info,
            manifest: MANIFEST,
            files: FILES,
            auth_key: key,
        },
        HostState::new(),
    );
    robot.write_settings = Some(write_settings);
    robot.on_settings_patch = Some(on_settings_patch);
    robot.write_topic = Some(write_topic);
    robot.on_publish = Some(on_publish);
    robot
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        500 => "Internal Server Error",
        _ => "Response",
    }
}

fn write_response(stream: &mut TcpStream, meta: &panels_embedded::ResponseMeta<'_>, body: &[u8]) {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: authorization, content-type, accept, if-none-match\r\nAccess-Control-Allow-Methods: GET,POST,PATCH,PUT,DELETE,OPTIONS\r\n",
        meta.status,
        reason(meta.status),
        meta.content_type,
        meta.length
    );
    if let Some(etag) = meta.etag {
        head.push_str(&format!("ETag: {etag}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&body[..meta.length.min(body.len())]);
    let _ = stream.flush();
}

fn header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|w| w == b"\r\n\r\n")
}

fn content_length(head: &[u8]) -> Option<usize> {
    let text = core::str::from_utf8(head).ok()?;
    for line in text.split("\r\n").skip(1) {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                return value.trim().parse().ok();
            }
        }
    }
    Some(0)
}

fn handle_client(robot: &mut EmbeddedRobot<'static, HostState>, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let mut buffer = [0u8; 4096];
    let mut length = 0usize;
    let total = loop {
        match stream.read(&mut buffer[length..]) {
            Ok(0) => return,
            Ok(count) => length += count,
            Err(_) => return,
        }
        if let Some(end) = header_end(&buffer[..length]) {
            let Some(body_len) = content_length(&buffer[..end]) else {
                return;
            };
            let total = end + 4 + body_len;
            if total > buffer.len() {
                return;
            }
            if length >= total {
                break total;
            }
        } else if length >= buffer.len() {
            return;
        }
    };
    let parsed = match parse_request(&buffer[..total]) {
        Ok(parsed) => parsed,
        Err(_) => {
            let meta = panels_embedded::ResponseMeta {
                status: 400,
                content_type: panels_embedded::TEXT_CONTENT_TYPE,
                length: 0,
                etag: None,
            };
            write_response(&mut stream, &meta, &[]);
            return;
        }
    };
    let request = HttpRequest {
        method: parsed.method,
        target: parsed.target,
        headers: parsed.headers_slice(),
        body: parsed.body,
    };
    let mut response = [0u8; 4096];
    let meta = robot.handle(&request, &mut response);
    write_response(&mut stream, &meta, &response);
}

fn main() -> std::io::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let mut host = String::from("127.0.0.1");
    let mut port: u16 = 4105;
    let mut key: Option<&'static str> = None;
    let mut emit_beacon = false;
    let mut index = 1usize;
    while index < args.len() {
        match args[index].as_str() {
            "--host" => {
                index += 1;
                host = args.get(index).cloned().unwrap_or(host);
            }
            "--port" => {
                index += 1;
                port = args
                    .get(index)
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(port);
            }
            "--key" => {
                index += 1;
                if let Some(value) = args.get(index) {
                    key = Some(Box::leak(value.clone().into_boxed_str()));
                }
            }
            "--emit-beacon" => emit_beacon = true,
            other => {
                eprintln!("unknown argument: {other}");
                std::process::exit(2);
            }
        }
        index += 1;
    }
    let mut robot = build_robot(key);
    if emit_beacon {
        let options = BeaconOptions {
            port,
            host: Some(host.as_str()),
            path: None,
            ttl_ms: 2500,
        };
        let mut buffer = [0u8; 512];
        match robot.beacon(options, &mut buffer) {
            Ok(length) => {
                println!("{}", core::str::from_utf8(&buffer[..length]).unwrap_or(""));
                return Ok(());
            }
            Err(_) => std::process::exit(1),
        }
    }
    let listener = TcpListener::bind(format!("{host}:{port}"))?;
    let address = listener.local_addr()?;
    println!("READY http://{host}:{}", address.port());
    let _ = std::io::stdout().flush();
    for stream in listener.incoming() {
        if let Ok(stream) = stream {
            handle_client(&mut robot, stream);
        }
    }
    Ok(())
}
