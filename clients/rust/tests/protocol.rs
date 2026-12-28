use panels_client::{
    is_compatible_protocol, parse_beacon_payload, validate_batch_request, validate_batch_response,
    validate_info, validate_manifest, validate_ws_frame, PANELS_API_VERSION,
};
use serde_json::{json, Value};

fn fixtures() -> Value {
    serde_json::from_str(include_str!("../../../protocol/fixtures.json")).unwrap()
}

#[test]
fn fixture_info_and_manifest_validation() {
    let fixtures = fixtures();
    assert_eq!(PANELS_API_VERSION, fixtures["info"]["protocolVersion"].as_u64().unwrap() as u32);
    assert!(validate_info(&fixtures["info"]).is_ok());
    assert!(is_compatible_protocol(&fixtures["info"]));
    assert!(validate_manifest(&fixtures["manifest"]).is_ok());

    for invalid in fixtures["invalidInfo"].as_array().unwrap() {
        assert!(
            validate_info(invalid).is_err(),
            "expected invalid info to fail: {invalid}"
        );
    }

    // Protocol version mismatch is not fatal for validation but is incompatible.
    let mut future = fixtures["info"].clone();
    future["protocolVersion"] = json!(2);
    assert!(validate_info(&future).is_ok());
    assert!(!is_compatible_protocol(&future));

    let mut bad_manifest = fixtures["manifest"].clone();
    bad_manifest["widgets"][0]["entry"] = json!("/panels/v1/assets/missing.js");
    assert!(validate_manifest(&bad_manifest).is_err());
}

#[test]
fn fixture_ws_frame_validation() {
    let fixtures = fixtures();
    for frame in fixtures["clientWsFrames"]
        .as_array()
        .unwrap()
        .iter()
        .chain(fixtures["serverWsFrames"].as_array().unwrap())
    {
        assert!(validate_ws_frame(frame).is_ok(), "valid frame rejected: {frame}");
    }
    for frame in fixtures["invalidWsFrames"].as_array().unwrap() {
        assert!(validate_ws_frame(frame).is_err(), "invalid frame accepted: {frame}");
    }
    assert!(validate_ws_frame(&json!({"type": "subscribe", "topic": ""})).is_err());
    assert!(validate_ws_frame(&json!({"type": "client.context", "context": {"latencyMode": "fast"}})).is_err());
    assert!(validate_ws_frame(&json!({"type": "notification", "message": "hi", "level": "warn"})).is_err());
}

#[test]
fn fixture_beacon_parsing() {
    let fixtures = fixtures();
    let parsed = parse_beacon_payload(
        &serde_json::to_vec(&fixtures["beacon"]).unwrap(),
        "127.0.0.1",
        1234,
    )
    .unwrap();
    assert_eq!(parsed.id, "fixture-robot");
    assert_eq!(parsed.name, "Fixture Robot");
    assert_eq!(parsed.address, "http://127.0.0.1:8080");
    assert_eq!(parsed.transport, "http");
    assert_eq!(parsed.assets_version, "fixture-1");
    assert_eq!(parsed.auth_mode, "none");
    assert_eq!(parsed.ttl_ms, 2500);
    assert_eq!(parsed.protocol_version, 1);
    assert!(parsed.capabilities.ws);
    assert!(parsed.capabilities.batch);
    assert_eq!(parsed.limits.max_concurrent_requests, 4);
    assert_eq!(parsed.limits.max_telemetry_hz, 10.0);

    // Embedded beacon differs only in capabilities/limits/icon/description.
    let mut embedded = fixtures["beacon"].clone();
    embedded["capabilities"] = json!({
        "ws": false, "batch": false, "settings": true, "declarativeOnly": true
    });
    embedded["limits"] = json!({"maxConcurrentRequests": 2, "maxTelemetryHz": 5});
    embedded["port"] = json!(4102);
    let parsed_embedded =
        parse_beacon_payload(&serde_json::to_vec(&embedded).unwrap(), "192.168.1.9", 0).unwrap();
    assert_eq!(parsed_embedded.address, "http://192.168.1.9:4102");
    assert!(!parsed_embedded.capabilities.ws);
    assert!(!parsed_embedded.capabilities.batch);
    assert!(parsed_embedded.capabilities.declarative_only);
    assert_eq!(parsed_embedded.limits.max_concurrent_requests, 2);
    assert_eq!(parsed_embedded.limits.max_telemetry_hz, 5.0);
}

#[test]
fn beacon_validation_errors_and_edge_cases() {
    let base = json!({"id": "x", "port": 80});
    for patch in [
        json!({"id": ""}),
        json!({"port": 0}),
        json!({"t": "other"}),
        json!({"protocolVersion": 2}),
    ] {
        let mut invalid = base.clone();
        for (key, value) in patch.as_object().unwrap() {
            invalid[key] = value.clone();
        }
        assert!(
            parse_beacon_payload(&serde_json::to_vec(&invalid).unwrap(), "10.0.0.1", 0).is_err(),
            "expected invalid beacon to fail: {invalid}"
        );
    }
    assert!(parse_beacon_payload(b"not json", "10.0.0.1", 0).is_err());
    let packet = json!({
        "id": "robot-1",
        "port": 4100,
        "authMode": "key",
        "capabilities": {"ws": false, "batch": false, "settings": true, "declarativeOnly": true},
        "limits": {"maxConcurrentRequests": 2, "maxTelemetryHz": 5},
        "ttlMs": 99999999,
        "path": "base"
    });
    let parsed = parse_beacon_payload(
        &serde_json::to_vec(&packet).unwrap(),
        "192.168.1.50",
        1,
    )
    .unwrap();
    assert_eq!(parsed.name, "robot-1");
    assert_eq!(parsed.auth_mode, "key");
    assert_eq!(parsed.address, "http://192.168.1.50:4100/base");
    assert_eq!(parsed.ttl_ms, 60_000);
    assert!(!parsed.capabilities.ws);

    let minimal = json!({"id": "min", "port": 1, "ttlMs": 1});
    let parsed = parse_beacon_payload(
        &serde_json::to_vec(&minimal).unwrap(),
        "10.0.0.3",
        0,
    )
    .unwrap();
    assert_eq!(parsed.ttl_ms, 100);
    assert_eq!(parsed.auth_mode, "none");
    assert!(parsed.capabilities.ws);
    assert!(parsed.capabilities.batch);
    assert_eq!(parsed.limits.max_concurrent_requests, 6);

    // Empty source IP falls back to the payload host (rejecting wildcard hosts).
    let explicit = json!({"id": "x", "port": 80, "host": "rover.local", "transport": "https"});
    let parsed = parse_beacon_payload(&serde_json::to_vec(&explicit).unwrap(), "", 0).unwrap();
    assert_eq!(parsed.address, "https://rover.local:80");
    let wildcard = json!({"id": "x", "port": 80, "host": "0.0.0.0"});
    let parsed = parse_beacon_payload(&serde_json::to_vec(&wildcard).unwrap(), "", 0).unwrap();
    assert_eq!(parsed.address, "http://127.0.0.1:80");
    let ipv6 = json!({"id": "x", "port": 80});
    let parsed = parse_beacon_payload(&serde_json::to_vec(&ipv6).unwrap(), "fe80::1", 0).unwrap();
    assert_eq!(parsed.address, "http://[fe80::1]:80");
}

#[test]
fn batch_validators() {
    assert!(validate_batch_request(&json!({"path": "/panels/v1/info"})).is_ok());
    assert!(validate_batch_request(&json!({"path": "/x", "method": "POST"})).is_ok());
    assert!(validate_batch_request(&json!({"path": "x"})).is_err());
    assert!(validate_batch_request(&json!({"path": "/x", "method": "TRACE"})).is_err());
    assert!(validate_batch_response(&json!({"status": 200})).is_ok());
    assert!(validate_batch_response(&json!({"status": 200, "error": "bad"})).is_ok());
    assert!(validate_batch_response(&json!({"status": 99})).is_err());
    assert!(validate_batch_response(&json!({"status": "200"})).is_err());
    assert!(validate_batch_response(&json!({"status": 200, "error": 5})).is_err());
}
