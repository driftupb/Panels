use panels_protocol::*;
use serde_json::{json, Value};

fn fixtures() -> Value {
    let raw = include_str!("../../../../protocol/fixtures.json");
    serde_json::from_str(raw).expect("fixtures.json")
}

#[test]
fn info_builder_matches_shared_fixture() {
    let fixtures = fixtures();
    let mut info = InfoConfig::new("fixture-robot", "Fixture Robot", "Fixture Edition", "fixture-1");
    info.icon = Some("/panels/v1/assets/icon.svg");
    info.description = Some("Shared conformance robot");
    info.declarative_only = true;
    info.max_concurrent_requests = 4;
    info.max_telemetry_hz = 10;

    let mut buf = [0u8; 1024];
    let text = write_into(&mut buf, |w| info.write_to(w)).expect("write info");
    let parsed: Value = serde_json::from_str(text).unwrap();
    assert_eq!(parsed, fixtures["info"]);
}

#[test]
fn beacon_builder_matches_shared_fixture() {
    let fixtures = fixtures();
    let mut info = InfoConfig::new("fixture-robot", "Fixture Robot", "Fixture Edition", "fixture-1");
    info.icon = Some("/panels/v1/assets/icon.svg");
    info.description = Some("Shared conformance robot");
    info.declarative_only = true;
    info.max_concurrent_requests = 4;
    info.max_telemetry_hz = 10;

    let mut buf = [0u8; 1024];
    let text = write_into(&mut buf, |w| {
        write_beacon(
            &info,
            BeaconOptions {
                port: 8080,
                host: Some("127.0.0.1"),
                path: None,
                ttl_ms: 2500,
            },
            w,
        )
    })
    .expect("write beacon");
    let parsed: Value = serde_json::from_str(text).unwrap();
    assert_eq!(parsed, fixtures["beacon"]);
}

#[test]
fn declarative_manifest_builder_matches_shared_fixture() {
    let fixtures = fixtures();
    let manifest = &fixtures["manifest"];
    let schema = serde_json::to_string(&manifest["settingsSchema"]).unwrap();
    let telemetry_cfg = r#"{"title":"Telemetry","topic":"telemetry","metrics":[{"key":"battery","label":"Battery","unit":"%"},{"key":"speed","label":"Speed","unit":"m/s"}]}"#;
    let controls_cfg = r#"{"title":"Controls","actions":[{"label":"Beep","topic":"command","payload":{"beep":true}}]}"#;
    let badge_cfg = r#"{"label":"Battery","topic":"telemetry","field":"battery","unit":"%"}"#;

    let assets = [AssetSpec {
        path: "/panels/v1/assets/icon.svg",
        kind: "icon",
        etag: Some("\"icon-1\""),
        sha256: None,
        size: None,
    }];
    let widgets = [
        ComponentSpec::builtin("telemetry", "Telemetry", "telemetry")
            .with_config(telemetry_cfg)
            .with_size(3, 2)
            .with_topics(&["telemetry"]),
        ComponentSpec::builtin("controls", "Controls", "controls")
            .with_config(controls_cfg)
            .with_size(3, 2)
            .with_topics(&["command"]),
    ];
    let navlets = [
        ComponentSpec::builtin("workspaces", "Workspaces", "workspaces"),
        ComponentSpec::builtin("badge", "Battery Badge", "badge")
            .with_config(badge_cfg)
            .with_topics(&["telemetry"]),
    ];
    let groups = [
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
    ];
    let templates = [TemplateSpec {
        name: "Fixture Dashboard",
        widgets: &groups,
        navlets: &["workspaces", "badge"],
    }];
    let spec = ManifestSpec {
        assets_version: "fixture-1",
        assets_base_url: None,
        assets: &assets,
        widgets: &widgets,
        navlets: &navlets,
        templates: &templates,
        settings_schema_json: Some(&schema),
    };

    let out = std::string::String::new();
    drop(out);
    let mut big = vec![0u8; 8192];
    let text = write_into(&mut big, |w| spec.write_to(w)).expect("write manifest");
    let parsed: Value = serde_json::from_str(text).unwrap();
    assert_eq!(parsed, *manifest);
}

#[test]
fn writer_reports_buffer_exhaustion_and_escapes_strings() {
    let mut small = [0u8; 4];
    let mut writer = JsonWriter::new(&mut small);
    assert_eq!(writer.raw("hello"), Err(Error::BufferTooSmall));
    let mut buf = [0u8; 64];
    let text = write_into(&mut buf, |w| w.string("a\"b\n")).unwrap();
    assert_eq!(text, "\"a\\\"b\\n\"");
    let mut buf = [0u8; 64];
    let text = write_into(&mut buf, |w| {
        w.byte(b'{')?;
        w.raw_field("n", "{\"x\":1}")?;
        w.byte(b'}')
    })
    .unwrap();
    assert_eq!(text, "{\"n\":{\"x\":1}}");
    let _ = json!(null);
}
