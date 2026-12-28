use futures_util::{SinkExt, StreamExt};
use panels_sdk::{
    AuthConfig, PanelsRobot, PanelsRobotConfig, Request, Route, RouteResponse,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio_tungstenite::tungstenite::Message;

fn fixtures() -> Value {
    serde_json::from_str(include_str!("../../../../protocol/fixtures.json")).unwrap()
}

fn make_robot(options: RobotOptions) -> (Arc<PanelsRobot>, Arc<Mutex<Vec<Value>>>) {
    let fixtures = fixtures();
    let info = fixtures["info"].clone();
    let manifest = fixtures["manifest"].clone();
    let published = Arc::new(Mutex::new(Vec::new()));
    let published_hook = published.clone();
    let actions = Arc::new(AtomicUsize::new(0));
    let actions_hook = actions.clone();
    let mut config = PanelsRobotConfig::new(
        move || info.clone(),
        move || manifest.clone(),
    );
    let settings_init = fixtures["settings"].clone();
    config.settings_values = Some(Box::new(move || settings_init.clone()));
    config.assets = Some(Box::new(|| {
        let mut assets = HashMap::new();
        assets.insert(
            "icon.svg".into(),
            panels_sdk::Asset::text("<svg/>", "image/svg+xml").with_etag(&format!("\"{}\"", "a".repeat(64))),
        );
        assets
    }));
    config.topics.insert(
        "telemetry".into(),
        Box::new(|| json!({ "battery": 90 })),
    );
    config.on_publish = Some(Box::new(move |topic, payload, _source| {
        published_hook
            .lock()
            .unwrap()
            .push(json!({ "topic": topic, "payload": payload }));
    }));
    config.auth = options.auth;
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
    config.routes.push(Route::new("/panels/v1/actions/*", &["POST"], move |ctx| {
        let name = ctx.path.split('/').last().unwrap_or("");
        if name == "fail" {
            return RouteResponse::error(422, "nope");
        }
        actions_hook.fetch_add(1, Ordering::Relaxed);
        RouteResponse::ok_json(json!({ "action": name }))
    }));
    (Arc::new(PanelsRobot::new(config)), published)
}

struct RobotOptions {
    auth: AuthConfig,
}

impl Default for RobotOptions {
    fn default() -> Self {
        Self {
            auth: AuthConfig::none(),
        }
    }
}

#[test]
fn core_handles_info_manifest_settings_batch_poll_publish_offline() {
    let (robot, published) = make_robot(RobotOptions::default());
    let fixtures = fixtures();
    let info = robot.handle(Request::new("GET", "/panels/v1/info"));
    assert_eq!(info.status, 200);
    assert_eq!(info.body_json(), fixtures["info"]);
    let manifest = robot.handle(Request::new("GET", "/panels/v1/manifest"));
    assert_eq!(manifest.body_json(), fixtures["manifest"]);

    let asset = robot.handle(Request::new("GET", "/panels/v1/assets/icon.svg"));
    assert_eq!(asset.status, 200);
    assert_eq!(asset.headers.get("etag").unwrap(), &format!("\"{}\"", "a".repeat(64)));
    let not_modified = robot.handle(
        Request::new("GET", "/panels/v1/assets/icon.svg")
            .header("If-None-Match", &format!("\"{}\"", "a".repeat(64))),
    );
    assert_eq!(not_modified.status, 304);
    let gzip = robot.handle(
        Request::new("GET", "/panels/v1/assets/icon.svg").header("Accept-Encoding", "gzip"),
    );
    assert_eq!(gzip.headers.get("content-encoding").map(|s| s.as_str()), Some("gzip"));
    assert_eq!(robot.handle(Request::new("GET", "/panels/v1/assets/..%2Fx")).status, 400);
    assert_eq!(robot.handle(Request::new("GET", "/panels/v1/assets/missing")).status, 404);

    let patched = robot.handle(
        Request::new("PATCH", "/panels/v1/settings").json_body(&json!({"name": "Changed", "unknown": 1})),
    );
    assert_eq!(patched.status, 200);
    let mut expected = fixtures["settings"].clone();
    expected["name"] = json!("Changed");
    assert_eq!(patched.body_json(), expected);
    assert_eq!(robot.stats_snapshot()["settingsUpdates"], 1);

    let batch = robot.handle(
        Request::new("POST", "/panels/v1/batch").json_body(&json!([
            { "id": "a", "path": "/panels/v1/status" },
            { "id": "b", "path": "/panels/v1/settings", "method": "PATCH", "body": { "name": "Batch" } },
            { "id": "c", "path": "/panels/v1/actions/fail", "method": "POST" },
            { "id": "d", "path": "/panels/v1/missing" }
        ])),
    );
    let responses = batch.body_json();
    assert_eq!(responses[0], json!({"id":"a","status":200,"body":{"ok":true}}));
    assert_eq!(responses[1]["body"]["name"], "Batch");
    assert_eq!(responses[2]["status"], 422);
    assert_eq!(responses[2]["error"], "nope");
    assert_eq!(responses[3], json!({"id":"d","status":404,"error":"batch target not found: /panels/v1/missing"}));
    let stats = robot.stats_snapshot();
    assert_eq!(stats["batchCalls"], 1);
    assert_eq!(stats["batchSubrequestCount"], 4);
    assert_eq!(stats["batchPaths"][0][0], "/panels/v1/status");

    let poll = robot.handle(Request::new("GET", "/panels/v1/poll?topics=telemetry,unknown"));
    assert_eq!(poll.body_json(), json!({"values":{"telemetry":{"battery":90}}}));
    let publish = robot.handle(
        Request::new("POST", "/panels/v1/publish")
            .json_body(&json!({"topic": "command", "payload": {"x": 1}})),
    );
    assert_eq!(publish.status, 200);
    assert_eq!(
        *published.lock().unwrap(),
        vec![json!({"topic":"command","payload":{"x":1}})]
    );
    assert_eq!(robot.stats_snapshot()["publishes"], 1);
    assert_eq!(
        robot.handle(Request::new("POST", "/panels/v1/publish").json_body(&json!({}))).status,
        400
    );

    let options = robot.handle(Request::new("OPTIONS", "/panels/v1/info").header("Origin", "http://app"));
    assert_eq!(options.status, 204);
    assert_eq!(options.headers.get("access-control-allow-origin").unwrap(), "http://app");
}

#[test]
fn batch_disabled_returns_405() {
    let fixtures = fixtures();
    let mut info = fixtures["info"].clone();
    info["capabilities"]["batch"] = json!(false);
    let manifest = fixtures["manifest"].clone();
    let mut config = PanelsRobotConfig::new(move || info.clone(), move || manifest.clone());
    config.topics.insert("telemetry".into(), Box::new(|| json!({"battery": 1})));
    let robot = PanelsRobot::new(config);
    let res = robot.handle(Request::new("POST", "/panels/v1/batch").json_body(&json!([])));
    assert_eq!(res.status, 405);
    assert_eq!(robot.stats_snapshot()["batchAttempts"], 1);
}

#[test]
fn key_and_account_auth() {
    let (key_robot, _) = make_robot(RobotOptions {
        auth: AuthConfig::key("secret"),
    });
    assert_eq!(key_robot.handle(Request::new("GET", "/panels/v1/manifest")).status, 401);
    assert_eq!(
        key_robot
            .handle(Request::new("GET", "/panels/v1/manifest").header("Authorization", "Bearer secret"))
            .status,
        200
    );
    assert_eq!(key_robot.stats_snapshot()["authFailures"], 1);

    let (account_robot, _) = make_robot(RobotOptions {
        auth: AuthConfig::account("admin", "pw"),
    });
    assert_eq!(
        account_robot
            .handle(
                Request::new("POST", "/panels/v1/auth/login")
                    .json_body(&json!({"username":"admin","password":"bad"}))
            )
            .status,
        401
    );
    let login = account_robot.handle(
        Request::new("POST", "/panels/v1/auth/login")
            .json_body(&json!({"username":"admin","password":"pw"})),
    );
    let token = login.body_json()["token"].as_str().unwrap().to_string();
    assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
    let auth = format!("Bearer {token}");
    assert_eq!(
        account_robot
            .handle(Request::new("GET", "/panels/v1/settings").header("Authorization", &auth))
            .status,
        200
    );
    account_robot.expire_tokens();
    assert_eq!(
        account_robot
            .handle(Request::new("GET", "/panels/v1/settings").header("Authorization", &auth))
            .status,
        401
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn axum_http_and_websocket_roundtrip() {
    let (robot, published) = make_robot(RobotOptions {
        auth: AuthConfig::key("ws-key"),
    });
    let handle = panels_sdk::bind(robot.clone(), "127.0.0.1:0".parse::<SocketAddr>().unwrap())
        .await
        .expect("bind");
    let base = format!("http://{}", handle.local_addr());
    let client = reqwest::Client::new();

    let info: Value = client
        .get(format!("{base}/panels/v1/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["id"], "fixture-robot");
    assert_eq!(
        client.get(format!("{base}/panels/v1/manifest")).send().await.unwrap().status(),
        401
    );
    let authed = client
        .get(format!("{base}/panels/v1/settings"))
        .header("Authorization", "Bearer ws-key")
        .send()
        .await
        .unwrap();
    assert_eq!(authed.status(), 200);
    let patched: Value = client
        .patch(format!("{base}/panels/v1/settings"))
        .header("Authorization", "Bearer ws-key")
        .json(&json!({"name": "Rust"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patched["name"], "Rust");

    // Unauthenticated websocket frame before auth -> error + close 4401.
    let ws_url = format!("ws://{}/panels/v1/ws", handle.local_addr());
    let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
    ws.send(Message::Text(json!({"type":"subscribe","topic":"telemetry"}).to_string().into()))
        .await
        .unwrap();
    let first = ws.next().await.unwrap().unwrap();
    if let Message::Text(text) = first {
        let frame: Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(frame, json!({"type":"error","message":"unauthorized"}));
    } else {
        panic!("expected text frame, got {first:?}");
    }
    let closed = ws.next().await;
    match closed {
        Some(Err(tokio_tungstenite::tungstenite::Error::Protocol(_))) | None => {}
        other => {
            // Some tungstenite versions surface the close frame as Ok(Message::Close).
            if let Some(Ok(Message::Close(frame))) = other {
                let code: u16 = frame.map(|f| f.code).map(u16::from).unwrap_or(0);
                assert_eq!(code, 4401);
            }
        }
    }

    let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
    ws.send(Message::Text(json!({"type":"auth","key":"ws-key"}).to_string().into()))
        .await
        .unwrap();
    ws.send(Message::Text(json!({"type":"subscribe","topic":"telemetry"}).to_string().into()))
        .await
        .unwrap();
    // subscribed reply
    let mut subscribed = false;
    for _ in 0..4 {
        if let Some(Ok(Message::Text(text))) = ws.next().await {
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            if frame["type"] == "subscribed" {
                subscribed = true;
                break;
            }
        }
    }
    assert!(subscribed);
    ws.send(Message::Text(
        json!({"type":"client.context","context":{"latencyMode":"full","visibleWidgets":[],"activeTopics":["telemetry"]}})
            .to_string().into(),
    ))
    .await
    .unwrap();
    for _ in 0..100 {
        if robot.stats_snapshot()["contextUpdates"] == 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(robot.stats_snapshot()["contextUpdates"], 1);
    robot.emit_event("telemetry", &json!({"battery": 77}), false);
    let mut got_event = false;
    for _ in 0..4 {
        if let Some(Ok(Message::Text(text))) = ws.next().await {
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            if frame["type"] == "event" {
                assert_eq!(frame["payload"], json!({"battery": 77}));
                got_event = true;
                break;
            }
        }
    }
    assert!(got_event);

    // Context no longer active -> filtered.
    ws.send(Message::Text(
        json!({"type":"client.context","context":{"latencyMode":"full","visibleWidgets":[],"activeTopics":[]}})
            .to_string().into(),
    ))
    .await
    .unwrap();
    for _ in 0..100 {
        if robot.stats_snapshot()["contextUpdates"] == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    robot.emit_event("telemetry", &json!({"battery": 60}), false);
    let maybe = tokio::time::timeout(std::time::Duration::from_millis(100), ws.next()).await;
    assert!(maybe.is_err(), "filtered event must not be delivered");

    // Publish from WS fans out and triggers hook.
    ws.send(Message::Text(
        json!({"type":"publish","topic":"control","payload":{"speed":1}}).to_string().into(),
    ))
    .await
    .unwrap();
    for _ in 0..100 {
        if !published.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(
        published.lock().unwrap().last().unwrap(),
        &json!({"topic":"control","payload":{"speed":1}})
    );

    // Settings PATCH broadcasts settings.changed.
    let _ = client
        .patch(format!("{base}/panels/v1/settings"))
        .header("Authorization", "Bearer ws-key")
        .json(&json!({"name": "Pushed"}))
        .send()
        .await
        .unwrap();
    let mut got_settings = false;
    for _ in 0..6 {
        if let Ok(Some(Ok(Message::Text(text)))) =
            tokio::time::timeout(std::time::Duration::from_millis(500), ws.next()).await
        {
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            if frame["type"] == "settings.changed" {
                assert_eq!(frame["settings"]["name"], "Pushed");
                got_settings = true;
                break;
            }
        }
    }
    assert!(got_settings);
    let stats = robot.stats_snapshot();
    assert_eq!(stats["logins"], 0);
    assert_eq!(stats["wsClientsOpen"], 1);
    ws.close(None).await.ok();
    handle.shutdown().await;
}
