//! Full-tier Classical Rust example robot using `panels-sdk`.
//!
//! Serves the shared conformance fixture (`protocol/fixtures.json`) with:
//!   - /panels/v1/{info,manifest,settings,poll,publish,batch,assets/*,auth/login,ws}
//!   - fixture manifest/assets/settings and telemetry topics
//!   - optional auth modes, UDP discovery beacon and mDNS announcer
//!
//! Environment:
//!   PANELS_HOST=127.0.0.1 PANELS_PORT=4103
//!   PANELS_AUTH_MODE=none|key|account  PANELS_KEY=secret
//!   PANELS_USERNAME=admin PANELS_PASSWORD=panels
//!   PANELS_BEACON_PORT=<udp port> [PANELS_BEACON_TARGET=127.0.0.1]
//!   PANELS_MDNS=1 [PANELS_MDNS_IP=127.0.0.1]
//!   PANELS_MDNS_TARGET=224.0.0.251:5353

use panels_sdk::beacon::{start_beacon, DiscoveryConfig};
use panels_sdk::mdns::{start_mdns, MdnsConfig};
use panels_sdk::{
    Asset, AuthConfig, PanelsRobot, PanelsRobotConfig, Route, RouteResponse,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.to_string())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let host = env_or("PANELS_HOST", "127.0.0.1");
    let port: u16 = env_or("PANELS_PORT", "4103").parse()?;
    let auth_mode = env_or("PANELS_AUTH_MODE", "none").to_lowercase();
    let fixtures: Value = serde_json::from_str(include_str!("../../../protocol/fixtures.json"))?;

    let mut info = fixtures["info"].clone();
    info["auth"]["mode"] = json!(auth_mode);
    let manifest = fixtures["manifest"].clone();
    let settings_init = fixtures["settings"].clone();
    let info_closure = info.clone();
    let manifest_closure = manifest.clone();
    let mut config = PanelsRobotConfig::new(
        move || info_closure.clone(),
        move || manifest_closure.clone(),
    );
    config.settings_values = Some(Box::new(move || settings_init.clone()));
    config.assets = Some(Box::new(|| {
        let mut assets = HashMap::new();
        assets.insert(
            "icon.svg".into(),
            Asset::text("<svg/>", "image/svg+xml").with_etag("\"icon-1\""),
        );
        assets
    }));

    let last_publish = Arc::new(Mutex::new((String::new(), Value::Null)));
    let last_publish_topic = last_publish.clone();
    config.topics.insert(
        "telemetry".into(),
        Box::new(|| json!({ "battery": 90 })),
    );
    config.topics.insert(
        "drive".into(),
        Box::new(|| json!({ "speed": 0, "led": false })),
    );
    config.topics.insert(
        "panels.logs".into(),
        Box::new(|| json!([{ "level": "info", "message": "tick" }])),
    );
    config.topics.insert(
        "panels.echo".into(),
        Box::new(move || {
            let guard = last_publish_topic.lock().unwrap();
            json!({ "topic": guard.0, "payload": guard.1 })
        }),
    );

    let publish_hook = last_publish.clone();
    config.on_publish = Some(Box::new(move |topic, payload, _source| {
        let mut guard = publish_hook.lock().unwrap();
        guard.0 = topic.to_string();
        guard.1 = payload.clone();
        println!("PUBLISH {topic} {payload}");
    }));

    config.auth = match auth_mode.as_str() {
        "key" => AuthConfig::key(&env_or("PANELS_KEY", "secret")),
        "account" => AuthConfig::account(
            &env_or("PANELS_USERNAME", "admin"),
            &env_or("PANELS_PASSWORD", "panels"),
        ),
        _ => AuthConfig::none(),
    };

    config.routes.push(
        Route::new("/panels/v1/_test/stats", &["GET"], |ctx| {
            RouteResponse::ok_json(ctx.robot.stats_snapshot())
        })
        .public(),
    );
    config.routes.push(
        Route::new("/panels/v1/_test/reset-stats", &["POST"], |ctx| {
            ctx.robot.reset_stats();
            RouteResponse::ok_json(json!({ "ok": true }))
        })
        .public(),
    );
    config.routes.push(
        Route::new("/panels/v1/_test/expire-tokens", &["POST"], |ctx| {
            ctx.robot.expire_tokens();
            RouteResponse::ok_json(json!({ "ok": true }))
        })
        .public(),
    );
    config.routes.push(Route::new("/panels/v1/status", &["GET"], |_| {
        RouteResponse::ok_json(json!({ "ok": true }))
    }));
    config.routes.push(Route::new("/panels/v1/actions/*", &["POST"], |ctx| {
        let name = ctx.path.split('/').last().unwrap_or("");
        if name == "fail" {
            return RouteResponse::error(422, "nope");
        }
        RouteResponse::ok_json(json!({ "action": name }))
    }));

    let robot = Arc::new(PanelsRobot::new(config));

    // Simulate live telemetry for WebSocket subscribers (the SDK emits frames
    // only when the robot application calls emit_event/publish).
    let telemetry_robot = robot.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(200));
        let mut tick: u64 = 0;
        loop {
            interval.tick().await;
            tick += 1;
            telemetry_robot.emit_event(
                "telemetry",
                &json!({ "battery": 90, "speed": 0, "tick": tick }),
                false,
            );
            telemetry_robot.emit_event("drive", &json!({ "speed": 0, "led": false }), false);
            telemetry_robot.emit_event(
                "panels.logs",
                &json!([{ "level": "info", "message": "tick" }]),
                false,
            );
        }
    });

    let addr: SocketAddr = format!("{host}:{port}").parse()?;
    let handle = panels_sdk::bind(robot.clone(), addr).await?;
    let actual_port = handle.local_addr().port();
    println!("READY http://{host}:{actual_port}");

    let _beacon = match std::env::var("PANELS_BEACON_PORT") {
        Ok(target_port) => {
            let discovery_port: u16 = target_port.parse()?;
            let config = DiscoveryConfig {
                discovery_port,
                target: env_or("PANELS_BEACON_TARGET", "127.0.0.1"),
                host: Some(host.clone()),
                path: None,
                interval_ms: 400,
                ttl_ms: 2500,
                enabled: true,
            };
            start_beacon(robot.clone(), actual_port, config)?
        }
        Err(_) => None,
    };

    let _mdns = if std::env::var("PANELS_MDNS").map(|v| v == "1").unwrap_or(false) {
        let config = MdnsConfig {
            enabled: true,
            multicast_target: env_or("PANELS_MDNS_TARGET", "224.0.0.251:5353"),
            hostname: Some(format!("{}.local", info["id"].as_str().unwrap_or("fixture-robot"))),
            ip: Some(env_or("PANELS_MDNS_IP", "127.0.0.1").parse::<Ipv4Addr>()?),
            interval_ms: 1000,
            ttl_secs: 120,
        };
        start_mdns(robot.clone(), actual_port, config)?
    } else {
        None
    };

    tokio::signal::ctrl_c().await?;
    handle.shutdown().await;
    Ok(())
}
