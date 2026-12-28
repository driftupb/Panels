use panels_embedded::panels_protocol::{
    AssetSpec, BeaconOptions, ComponentSpec, Error as ProtoError, InfoConfig, JsonWriter,
    ManifestSpec, TemplateGroupSpec, TemplateSpec,
};
use panels_embedded::{DeviceConfig, EmbeddedRobot, HttpRequest, StaticFile, TEXT_CONTENT_TYPE};
use serde_json::Value;

fn fixtures() -> Value {
    serde_json::from_str(include_str!("../../../../protocol/fixtures.json")).unwrap()
}

struct State {
    name: [u8; 32],
    name_len: usize,
    last_topic: [u8; 32],
    last_topic_len: usize,
    last_payload: [u8; 64],
    last_payload_len: usize,
    pub_count: u32,
}

impl State {
    fn new() -> Self {
        let mut state = Self {
            name: [0; 32],
            name_len: 0,
            last_topic: [0; 32],
            last_topic_len: 0,
            last_payload: [0; 64],
            last_payload_len: 0,
            pub_count: 0,
        };
        state.set_name("Fixture");
        state
    }

    fn set_name(&mut self, name: &str) {
        let bytes = name.as_bytes();
        let len = bytes.len().min(self.name.len());
        self.name[..len].copy_from_slice(&bytes[..len]);
        self.name_len = len;
    }

    fn name_str(&self) -> &str {
        core::str::from_utf8(&self.name[..self.name_len]).unwrap_or("")
    }

    fn topic_str(&self) -> &str {
        core::str::from_utf8(&self.last_topic[..self.last_topic_len]).unwrap_or("")
    }

    fn payload_str(&self) -> &str {
        core::str::from_utf8(&self.last_payload[..self.last_payload_len]).unwrap_or("")
    }
}

fn write_settings(state: &State, writer: &mut JsonWriter<'_>) -> Result<(), ProtoError> {
    writer.raw("{\"enabled\":true,\"rate\":2,\"mode\":\"low\",\"name\":")?;
    writer.string(state.name_str())?;
    writer.raw("}")
}

fn on_patch(state: &mut State, body: &[u8]) {
    let mut buf = [0u8; 32];
    if let Some(name) = panels_embedded::json_string_field(body, b"name", &mut buf) {
        let mut copy = [0u8; 32];
        let len = name.len().min(copy.len());
        copy[..len].copy_from_slice(&name.as_bytes()[..len]);
        state.name = copy;
        state.name_len = len;
    }
}

fn write_topic(state: &mut State, topic: &str, writer: &mut JsonWriter<'_>) -> bool {
    match topic {
        "telemetry" => writer.raw("{\"battery\":90}").is_ok(),
        "drive" => {
            let ok = writer
                .raw("{\"speed\":0,\"led\":false}")
                .is_ok();
            let _ = state;
            ok
        }
        "panels.logs" => writer.raw("[{\"level\":\"info\",\"message\":\"tick\"}]").is_ok(),
        _ => false,
    }
}

fn on_publish(state: &mut State, topic: &str, payload: &[u8]) {
    state.pub_count += 1;
    let tbytes = topic.as_bytes();
    let tlen = tbytes.len().min(state.last_topic.len());
    state.last_topic[..tlen].copy_from_slice(&tbytes[..tlen]);
    state.last_topic_len = tlen;
    let plen = payload.len().min(state.last_payload.len());
    state.last_payload[..plen].copy_from_slice(&payload[..plen]);
    state.last_payload_len = plen;
}

fn make_robot(schema: &'static str) -> EmbeddedRobot<'static, State> {
    let mut info = InfoConfig::new("fixture-robot", "Fixture Robot", "Fixture Edition", "fixture-1");
    info.icon = Some("/panels/v1/assets/icon.svg");
    info.description = Some("Shared conformance robot");
    info.declarative_only = true;
    info.max_concurrent_requests = 4;
    info.max_telemetry_hz = 10;

    let telemetry_cfg = r#"{"title":"Telemetry","topic":"telemetry","metrics":[{"key":"battery","label":"Battery","unit":"%"},{"key":"speed","label":"Speed","unit":"m/s"}]}"#;
    let controls_cfg = r#"{"title":"Controls","actions":[{"label":"Beep","topic":"command","payload":{"beep":true}}]}"#;
    let badge_cfg = r#"{"label":"Battery","topic":"telemetry","field":"battery","unit":"%"}"#;
    let assets: &'static [AssetSpec<'static>] = Box::leak(Box::new([AssetSpec {
        path: "/panels/v1/assets/icon.svg",
        kind: "icon",
        etag: Some("\"icon-1\""),
        sha256: None,
        size: None,
    }]));
    let widgets: &'static [ComponentSpec<'static>] = Box::leak(Box::new([
        ComponentSpec::builtin("telemetry", "Telemetry", "telemetry")
            .with_config(telemetry_cfg)
            .with_size(3, 2)
            .with_topics(&["telemetry"]),
        ComponentSpec::builtin("controls", "Controls", "controls")
            .with_config(controls_cfg)
            .with_size(3, 2)
            .with_topics(&["command"]),
    ]));
    let navlets: &'static [ComponentSpec<'static>] = Box::leak(Box::new([
        ComponentSpec::builtin("workspaces", "Workspaces", "workspaces"),
        ComponentSpec::builtin("badge", "Battery Badge", "badge")
            .with_config(badge_cfg)
            .with_topics(&["telemetry"]),
    ]));
    let groups: &'static [TemplateGroupSpec<'static>] = Box::leak(Box::new([
        TemplateGroupSpec {
            x: 0,
            y: 0,
            w: 4,
            h: 3,
            widget_ids: &["telemetry"],
        },
        TemplateGroupSpec {
            x: 4,
            y: 0,
            w: 4,
            h: 3,
            widget_ids: &["controls"],
        },
    ]));
    let templates: &'static [TemplateSpec<'static>] = Box::leak(Box::new([TemplateSpec {
        name: "Fixture Dashboard",
        widgets: groups,
        navlets: &["workspaces", "badge"],
    }]));
    let files: &'static [StaticFile<'static>] = Box::leak(Box::new([
        StaticFile::new("icon.svg", b"<svg/>", "image/svg+xml").with_etag("\"icon-1\""),
    ]));
    let config = DeviceConfig {
        info,
        manifest: ManifestSpec {
            assets_version: "fixture-1",
            assets_base_url: None,
            assets,
            widgets,
            navlets,
            templates,
            settings_schema_json: Some(schema),
        },
        files,
        auth_key: None,
    };
    let mut robot = EmbeddedRobot::new(config, State::new());
    robot.write_settings = Some(write_settings);
    robot.on_settings_patch = Some(on_patch);
    robot.write_topic = Some(write_topic);
    robot.on_publish = Some(on_publish);
    robot
}

#[test]
fn embedded_core_matches_manifest_fixture_and_handles_protocol() {
    let fixtures = fixtures();
    let schema: &'static str = Box::leak(
        serde_json::to_string(&fixtures["manifest"]["settingsSchema"])
            .unwrap()
            .into_boxed_str(),
    );
    let mut robot = make_robot(schema);
    let mut out = [0u8; 4096];

    // Effective info is MCU-tier: ws=false, batch=false even if configured otherwise.
    let meta = robot.handle(&HttpRequest::new("GET", "/panels/v1/info"), &mut out);
    assert_eq!(meta.status, 200);
    let info: Value = serde_json::from_slice(&out[..meta.length]).unwrap();
    assert_eq!(info["id"], "fixture-robot");
    assert_eq!(info["capabilities"]["ws"], false);
    assert_eq!(info["capabilities"]["batch"], false);
    assert_eq!(info["capabilities"]["declarativeOnly"], true);
    assert_eq!(info["auth"]["mode"], "none");

    let meta = robot.handle(&HttpRequest::new("GET", "/panels/v1/manifest"), &mut out);
    assert_eq!(meta.status, 200);
    let manifest: Value = serde_json::from_slice(&out[..meta.length]).unwrap();
    assert_eq!(manifest, fixtures["manifest"]);

    let meta = robot.handle(&HttpRequest::new("OPTIONS", "/panels/v1/info"), &mut out);
    assert_eq!(meta.status, 204);
    assert_eq!(meta.content_type, TEXT_CONTENT_TYPE);

    // Assets with ETag/304.
    let meta = robot.handle(&HttpRequest::new("GET", "/panels/v1/assets/icon.svg"), &mut out);
    assert_eq!(meta.status, 200);
    assert_eq!(meta.content_type, "image/svg+xml");
    assert_eq!(meta.etag, Some("\"icon-1\""));
    assert_eq!(&out[..meta.length], b"<svg/>");
    let headers = [("If-None-Match", "\"icon-1\"")];
    let meta = robot.handle(
        &HttpRequest::new("GET", "/panels/v1/assets/icon.svg").with_headers(&headers),
        &mut out,
    );
    assert_eq!(meta.status, 304);
    assert_eq!(meta.length, 0);
    assert_eq!(
        robot
            .handle(&HttpRequest::new("GET", "/panels/v1/assets/..%2Fx"), &mut out)
            .status,
        400
    );
    assert_eq!(
        robot
            .handle(&HttpRequest::new("GET", "/panels/v1/assets/missing"), &mut out)
            .status,
        404
    );

    // Settings GET/PATCH with callback state.
    let meta = robot.handle(&HttpRequest::new("GET", "/panels/v1/settings"), &mut out);
    let settings: Value = serde_json::from_slice(&out[..meta.length]).unwrap();
    assert_eq!(settings["name"], "Fixture");
    let body = br#"{"name":"Changed"}"#;
    let meta = robot.handle(
        &HttpRequest::new("PATCH", "/panels/v1/settings").with_body(body),
        &mut out,
    );
    assert_eq!(meta.status, 200);
    let settings: Value = serde_json::from_slice(&out[..meta.length]).unwrap();
    assert_eq!(settings["name"], "Changed");
    let meta = robot.handle(
        &HttpRequest::new("PATCH", "/panels/v1/settings").with_body(b"not-json"),
        &mut out,
    );
    assert_eq!(meta.status, 400);

    // Encoded comma in poll query, unknown topic omitted.
    let meta = robot.handle(
        &HttpRequest::new("GET", "/panels/v1/poll?topics=telemetry%2Cdrive%2Cunknown"),
        &mut out,
    );
    assert_eq!(meta.status, 200);
    let poll: Value = serde_json::from_slice(&out[..meta.length]).unwrap();
    assert_eq!(
        poll,
        serde_json::json!({"values":{"telemetry":{"battery":90},"drive":{"speed":0,"led":false}}})
    );

    // Publish extracts topic string and raw payload object.
    let body = br#"{"topic":"command","payload":{"beep":true}}"#;
    let meta = robot.handle(
        &HttpRequest::new("POST", "/panels/v1/publish").with_body(body),
        &mut out,
    );
    assert_eq!(meta.status, 200);
    assert_eq!(robot.state.pub_count, 1);
    assert_eq!(robot.state.topic_str(), "command");
    assert_eq!(robot.state.payload_str(), r#"{"beep":true}"#);
    let meta = robot.handle(
        &HttpRequest::new("POST", "/panels/v1/publish").with_body(b"{}"),
        &mut out,
    );
    assert_eq!(meta.status, 400);

    // Batch disabled -> 405; unknown -> 404; small output buffer -> 500.
    assert_eq!(
        robot
            .handle(&HttpRequest::new("POST", "/panels/v1/batch").with_body(b"[]"), &mut out)
            .status,
        405
    );
    assert_eq!(
        robot
            .handle(&HttpRequest::new("GET", "/panels/v1/nope"), &mut out)
            .status,
        404
    );
    let mut tiny = [0u8; 8];
    let meta = robot.handle(&HttpRequest::new("GET", "/panels/v1/manifest"), &mut tiny);
    assert_eq!(meta.status, 500);

    // Beacon reflects effective capabilities.
    let mut beacon_buf = [0u8; 512];
    let len = robot
        .beacon(BeaconOptions { port: 8080, host: Some("127.0.0.1"), path: None, ttl_ms: 2500 }, &mut beacon_buf)
        .unwrap();
    let beacon: Value = serde_json::from_slice(&beacon_buf[..len]).unwrap();
    assert_eq!(beacon["t"], "panels.beacon");
    assert_eq!(beacon["port"], 8080);
    assert_eq!(beacon["capabilities"]["ws"], false);
    assert_eq!(beacon["capabilities"]["batch"], false);
}

#[test]
fn embedded_key_auth_protects_endpoints_except_info() {
    let fixtures = fixtures();
    let schema: &'static str = Box::leak(
        serde_json::to_string(&fixtures["manifest"]["settingsSchema"])
            .unwrap()
            .into_boxed_str(),
    );
    let mut robot = make_robot(schema);
    robot.config.auth_key = Some("secret");
    let mut out = [0u8; 4096];
    let meta = robot.handle(&HttpRequest::new("GET", "/panels/v1/info"), &mut out);
    assert_eq!(meta.status, 200);
    let info: Value = serde_json::from_slice(&out[..meta.length]).unwrap();
    assert_eq!(info["auth"]["mode"], "key");
    assert_eq!(
        robot
            .handle(&HttpRequest::new("GET", "/panels/v1/manifest"), &mut out)
            .status,
        401
    );
    let headers = [("Authorization", "Bearer wrong")];
    assert_eq!(
        robot
            .handle(
                &HttpRequest::new("GET", "/panels/v1/manifest").with_headers(&headers),
                &mut out
            )
            .status,
        401
    );
    let headers = [("authorization", "Bearer secret")];
    assert_eq!(
        robot
            .handle(
                &HttpRequest::new("GET", "/panels/v1/manifest").with_headers(&headers),
                &mut out
            )
            .status,
        200
    );
    assert_eq!(
        robot
            .handle(
                &HttpRequest::new("GET", "/panels/v1/assets/icon.svg").with_headers(&headers),
                &mut out
            )
            .status,
        200
    );
    let beacon = robot.beacon(BeaconOptions::new(4100), &mut out).unwrap();
    let packet: Value = serde_json::from_slice(&out[..beacon]).unwrap();
    assert_eq!(packet["auth"]["mode"], "key");
}
