use panels_client::batcher::request_key;
use panels_client::{
    normalize_address, to_websocket_url, BatchRequestInput, ClientError, Credentials, PanelsClient,
    PanelsClientOptions,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tungstenite::Message;

#[derive(Clone)]
struct MockConfig {
    ws: bool,
    batch: bool,
    auth: &'static str,
    max_concurrent: u32,
    max_telemetry_hz: f64,
}

impl MockConfig {
    fn polling() -> Self {
        Self {
            ws: false,
            batch: true,
            auth: "none",
            max_concurrent: 4,
            max_telemetry_hz: 20.0,
        }
    }

    fn embedded() -> Self {
        Self {
            ws: false,
            batch: false,
            auth: "none",
            max_concurrent: 2,
            max_telemetry_hz: 5.0,
        }
    }

    fn websocket() -> Self {
        Self {
            ws: true,
            batch: true,
            auth: "none",
            max_concurrent: 4,
            max_telemetry_hz: 20.0,
        }
    }
}

#[derive(Default)]
struct MockState {
    published: Vec<(String, Value)>,
    batch_requests: Vec<Value>,
    poll_count: usize,
    asset_count: usize,
    slow_active: usize,
    slow_peak: usize,
    ws_received: Vec<Value>,
    ws_connected: usize,
}

struct MockServer {
    base_url: String,
    config: Arc<Mutex<MockConfig>>,
    state: Arc<Mutex<MockState>>,
}

fn header_value(headers: &HashMap<String, String>, name: &str) -> String {
    headers.get(name).cloned().unwrap_or_default()
}

fn authorized(config: &MockConfig, headers: &HashMap<String, String>) -> bool {
    match config.auth {
        "none" => true,
        "key" => header_value(headers, "authorization") == "Bearer secret",
        _ => false,
    }
}

fn respond(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
    extra: &[(&str, &str)],
) {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (name, value) in extra {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn respond_json(stream: &mut TcpStream, status: u16, reason: &str, value: &Value) {
    let body = serde_json::to_vec(value).unwrap();
    respond(stream, status, reason, "application/json", &body, &[]);
}

struct ParsedRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> Option<ParsedRequest> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(n) => {
                buffer.extend_from_slice(&chunk[..n]);
                if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = pos;
                    break;
                }
                if buffer.len() > 64 * 1024 {
                    return None;
                }
            }
            Err(_) => return None,
        }
    }
    let head = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = head.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < content_length {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    body.truncate(content_length);
    Some(ParsedRequest {
        method,
        path,
        headers,
        body,
    })
}

fn info_json(_port: u16, config: &MockConfig) -> Value {
    json!({
        "id": "mock-robot",
        "name": "Mock Robot",
        "edition": "Mock Edition",
        "transport": "http",
        "protocolVersion": 1,
        "assetsVersion": "v1",
        "auth": {"mode": config.auth},
        "capabilities": {
            "ws": config.ws,
            "batch": config.batch,
            "settings": true,
            "declarativeOnly": false
        },
        "limits": {
            "maxConcurrentRequests": config.max_concurrent,
            "maxTelemetryHz": config.max_telemetry_hz
        }
    })
}

fn handle_ws(mut stream: TcpStream, state: Arc<Mutex<MockState>>) {
    let ws = tungstenite::accept_hdr(
        stream.try_clone().unwrap(),
        |_req: &tungstenite::http::Request<()>, response: tungstenite::http::Response<()>| {
            Ok::<_, tungstenite::handshake::server::ErrorResponse>(response)
        },
    );
    let mut ws = match ws {
        Ok(ws) => ws,
        Err(_) => return,
    };
    state.lock().unwrap().ws_connected += 1;
    loop {
        match ws.read() {
            Ok(Message::Text(text)) => {
                let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                state.lock().unwrap().ws_received.push(frame.clone());
                match frame.get("type").and_then(|v| v.as_str()).unwrap_or("") {
                    "subscribe" => {
                        let topic = frame.get("topic").and_then(|v| v.as_str()).unwrap_or("");
                        let frames = vec![
                            json!({"type": "subscribed", "topic": topic}),
                            json!({"type": "event", "topic": topic, "payload": {"battery": 55}, "ts": 1}),
                            json!({"type": "assets.changed", "assetsVersion": "v2"}),
                            json!({"type": "settings.changed", "settings": {"name": "WS"}}),
                            json!({"type": "notification", "message": "hello", "level": "info"}),
                        ];
                        for frame in frames {
                            let text = serde_json::to_string(&frame).unwrap();
                            if ws.send(Message::Text(text.into())).is_err() {
                                return;
                            }
                        }
                    }
                    "auth" => {
                        // Echo the auth frame recognized by the client.
                    }
                    _ => {}
                }
            }
            Ok(Message::Ping(payload)) => {
                let _ = ws.send(Message::Pong(payload));
            }
            Ok(Message::Close(_)) => break,
            Ok(_) => {}
            Err(_) => break,
        }
    }
    let _ = stream.flush();
}

fn handle_http(mut stream: TcpStream, config: Arc<Mutex<MockConfig>>, state: Arc<Mutex<MockState>>, port: u16) {
    let Some(request) = read_request(&mut stream) else {
        return;
    };
    let config_snapshot = config.lock().unwrap().clone();
    let (path, query) = match request.path.split_once('?') {
        Some((path, query)) => (path, query.to_string()),
        None => (request.path.as_str(), String::new()),
    };
    if path == "/panels/v1/info" {
        respond_json(&mut stream, 200, "OK", &info_json(port, &config_snapshot));
        return;
    }
    if !authorized(&config_snapshot, &request.headers) {
        respond_json(&mut stream, 401, "Unauthorized", &json!({"error": "unauthorized"}));
        return;
    }
    match (request.method.as_str(), path) {
        ("GET", "/panels/v1/settings") => {
            respond_json(&mut stream, 200, "OK", &json!({"name": "Mock", "enabled": true}));
        }
        ("PATCH", "/panels/v1/settings") => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(json!({}));
            respond_json(&mut stream, 200, "OK", &body);
        }
        ("POST", "/panels/v1/echo") => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            respond_json(&mut stream, 200, "OK", &json!({"echo": body}));
        }
        ("GET", "/panels/v1/batch") => {
            respond_json(&mut stream, 405, "Method Not Allowed", &json!({"error": "GET not allowed"}));
        }
        ("POST", "/panels/v1/batch") => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            let items = body.as_array().cloned().unwrap_or_default();
            state.lock().unwrap().batch_requests.push(body);
            let mut responses = Vec::new();
            for item in items {
                let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let method = item.get("method").and_then(|v| v.as_str()).unwrap_or("GET");
                let req_path = item.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let req_body = item.get("body").cloned().unwrap_or(Value::Null);
                let response_body = match req_path {
                    "/panels/v1/settings" => json!({"name": "Mock", "enabled": true}),
                    "/panels/v1/echo" => json!({"echo": req_body}),
                    "/panels/v1/missing" => {
                        responses.push(json!({"id": id, "status": 404, "body": {"error": "not found"}}));
                        continue;
                    }
                    _ => json!({"path": req_path, "method": method}),
                };
                responses.push(json!({"id": id, "status": 200, "body": response_body}));
            }
            respond_json(&mut stream, 200, "OK", &Value::Array(responses));
        }
        ("GET", "/panels/v1/poll") => {
            state.lock().unwrap().poll_count += 1;
            let mut values = serde_json::Map::new();
            for pair in query.split('&') {
                if let Some((key, value)) = pair.split_once('=') {
                    if key == "topics" {
                        for topic in value.split(',').map(str::trim).filter(|t| !t.is_empty()) {
                            let payload = match topic {
                                "telemetry" => json!({"battery": 77}),
                                "drive" => json!({"speed": 3}),
                                "panels.logs" => json!([{"level": "info", "message": "tick"}]),
                                _ => continue,
                            };
                            values.insert(topic.to_string(), payload);
                        }
                    }
                }
            }
            respond_json(&mut stream, 200, "OK", &json!({"values": values}));
        }
        ("POST", "/panels/v1/publish") => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            let topic = body.get("topic").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let payload = body.get("payload").cloned().unwrap_or(Value::Null);
            state.lock().unwrap().published.push((topic, payload));
            respond_json(&mut stream, 200, "OK", &json!({"ok": true}));
        }
        ("GET", "/panels/v1/assets/icon.svg") => {
            state.lock().unwrap().asset_count += 1;
            if header_value(&request.headers, "if-none-match") == "\"v1\"" {
                respond(&mut stream, 304, "Not Modified", "image/svg+xml", &[], &[("ETag", "\"v1\"")]);
            } else {
                respond(
                    &mut stream,
                    200,
                    "OK",
                    "image/svg+xml",
                    b"<svg/>",
                    &[("ETag", "\"v1\"")],
                );
            }
        }
        ("GET", "/slow") => {
            {
                let mut guard = state.lock().unwrap();
                guard.slow_active += 1;
                guard.slow_peak = guard.slow_peak.max(guard.slow_active);
            }
            thread::sleep(Duration::from_millis(60));
            {
                let mut guard = state.lock().unwrap();
                guard.slow_active -= 1;
            }
            respond_json(&mut stream, 200, "OK", &json!({"ok": true}));
        }
        _ => respond_json(&mut stream, 404, "Not Found", &json!({"error": "not found"})),
    }
}

fn start_server(config: MockConfig) -> MockServer {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let config = Arc::new(Mutex::new(config));
    let state = Arc::new(Mutex::new(MockState::default()));
    let config_thread = config.clone();
    let state_thread = state.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            let config = config_thread.clone();
            let state = state_thread.clone();
            thread::spawn(move || {
                let mut peek = [0u8; 64];
                let n = stream.peek(&mut peek).unwrap_or(0);
                let head = &peek[..n];
                if head.starts_with(b"GET /panels/v1/ws") {
                    handle_ws(stream, state);
                } else {
                    handle_http(stream, config, state, port);
                }
            });
        }
    });
    MockServer {
        base_url: format!("http://127.0.0.1:{port}"),
        config,
        state,
    }
}

fn wait_until(timeout_ms: u64, mut check: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    while Instant::now() < deadline {
        if check() {
            return true;
        }
        thread::sleep(Duration::from_millis(10));
    }
    check()
}

#[test]
fn address_normalization_and_error_helpers() {
    assert_eq!(normalize_address(" 127.0.0.1:8080 ").unwrap(), "http://127.0.0.1:8080");
    assert_eq!(
        normalize_address("https://Robot.local:8443/base/?x=1#frag").unwrap(),
        "https://Robot.local:8443/base"
    );
    assert_eq!(normalize_address("http://host/").unwrap(), "http://host");
    assert!(normalize_address("   ").is_err());
    assert_eq!(
        to_websocket_url("https://host:8443/base"),
        "wss://host:8443/base/panels/v1/ws"
    );
    assert_eq!(request_key("get", "/a", Some(&json!({"b": 1, "a": 2}))), request_key("GET", "/a", Some(&json!({"a": 2, "b": 1}))));
    assert_ne!(request_key("GET", "/a", None), request_key("POST", "/a", None));

    let client = PanelsClient::with_options(PanelsClientOptions {
        probe_timeout_ms: 200,
        request_timeout_ms: 200,
        ..PanelsClientOptions::default()
    });
    assert!(client.probe("127.0.0.1:1").is_none());
    let error = client.connect("127.0.0.1:1", Credentials::default()).unwrap_err();
    assert!(matches!(error, ClientError::Network(_)));
    let disconnected = PanelsClient::new();
    let error = disconnected.request("/panels/v1/info", "GET", None).unwrap_err();
    assert!(matches!(error, ClientError::Invalid(_)));
    let error = client
        .fetch_batched(BatchRequestInput {
            path: "panels/v1/info".into(),
            method: None,
            body: None,
        })
        .unwrap_err();
    assert!(matches!(error, ClientError::Invalid(_)));
}

#[test]
fn probe_connect_request_and_assets() {
    let server = start_server(MockConfig::polling());
    let client = PanelsClient::new();
    let probe = client.probe(&server.base_url).expect("probe should succeed");
    assert_eq!(probe.transport, "http");
    assert_eq!(probe.base_url, server.base_url);
    assert_eq!(probe.info["id"], "mock-robot");

    let info = client.connect(&server.base_url, Credentials::default()).unwrap();
    assert_eq!(info["capabilities"]["batch"], true);
    assert_eq!(client.id(), "http");

    let settings = client.request("/panels/v1/settings", "GET", None).unwrap();
    assert_eq!(settings["name"], "Mock");
    let echo = client
        .request("/panels/v1/echo", "POST", Some(json!({"x": 1})))
        .unwrap();
    assert_eq!(echo["echo"]["x"], 1);

    // Cross-origin absolute URLs and non-relative paths are rejected.
    assert!(matches!(
        client.request("http://evil.example/panels/v1/info", "GET", None),
        Err(ClientError::Invalid(_))
    ));
    assert!(matches!(
        client.request("//evil.example/panels/v1/info", "GET", None),
        Err(ClientError::Invalid(_))
    ));
    assert!(matches!(
        client.request("/panels/v1/missing", "GET", None),
        Err(ClientError::Http { status: 404, .. })
    ));

    // Assets include auth headers for same-origin URLs and return raw bytes/etag.
    let asset = client.fetch_asset("/panels/v1/assets/icon.svg", None).unwrap();
    assert_eq!(asset.status, 200);
    assert_eq!(asset.body, b"<svg/>");
    assert_eq!(asset.headers.get("etag").map(String::as_str), Some("\"v1\""));
    let mut headers = HashMap::new();
    headers.insert("if-none-match".into(), "\"v1\"".into());
    let cached = client.fetch_asset("/panels/v1/assets/icon.svg", Some(headers)).unwrap();
    assert_eq!(cached.status, 304);
    assert_eq!(server.state.lock().unwrap().asset_count, 2);
}

#[test]
fn key_auth_flows_and_unauthorized_event() {
    let mut config = MockConfig::polling();
    config.auth = "key";
    let server = start_server(config);
    let client = PanelsClient::new();

    let error = client.connect(&server.base_url, Credentials::default()).unwrap_err();
    assert!(matches!(error, ClientError::Auth { ref kind, status: 401, .. } if kind == "key"));
    let error = client
        .connect(&server.base_url, Credentials::key("wrong"))
        .unwrap_err();
    assert!(matches!(error, ClientError::Auth { ref kind, status: 401, .. } if kind == "key"));
    assert!(error.is_auth());

    let events = Arc::new(Mutex::new(Vec::new()));
    let events_thread = events.clone();
    let _handle = client.on_event(move |event| events_thread.lock().unwrap().push(event));
    client.connect(&server.base_url, Credentials::key("secret")).unwrap();
    // Authorized key works against protected endpoints.
    let settings = client.request("/panels/v1/settings", "GET", None).unwrap();
    assert_eq!(settings["enabled"], true);

    // Rotating the server key causes an auth.required event and pauses polling.
    server.config.lock().unwrap().auth = "account";
    let error = client.request("/panels/v1/settings", "GET", None).unwrap_err();
    assert!(matches!(error, ClientError::Auth { status: 401, .. }));
    let captured = events.lock().unwrap().clone();
    assert!(
        captured
            .iter()
            .any(|event| event["type"] == "auth.required" && event["kind"] == "key"),
        "events: {captured:?}"
    );
}

#[test]
fn batching_coalesces_dedupes_and_falls_back() {
    let server = start_server(MockConfig::polling());
    let client = PanelsClient::new();
    client.connect(&server.base_url, Credentials::default()).unwrap();

    // Two concurrent identical calls coalesce into one batch subrequest.
    let (tx, rx) = mpsc::channel();
    thread::scope(|scope| {
        for _ in 0..2 {
            let client = &client;
            let tx = tx.clone();
            scope.spawn(move || {
                let result = client.fetch_batched(BatchRequestInput {
                    path: "/panels/v1/settings".into(),
                    method: Some("GET".into()),
                    body: None,
                });
                tx.send(result.unwrap()).unwrap();
            });
        }
    });
    drop(tx);
    let results: Vec<Value> = rx.iter().collect();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0], results[1]);
    assert_eq!(results[0]["name"], "Mock");
    let diagnostics = client.diagnostics();
    assert_eq!(diagnostics["batchCalls"], 1);
    assert_eq!(diagnostics["batchSubrequestCount"], 1);
    assert_eq!(diagnostics["batchRequests"], 1);
    let batch_requests = server.state.lock().unwrap().batch_requests.clone();
    assert_eq!(batch_requests.len(), 1);
    assert_eq!(batch_requests[0].as_array().unwrap().len(), 1);

    // Distinct paths within the window share one batch request.
    let (tx, rx) = mpsc::channel();
    thread::scope(|scope| {
        for (path, method) in [("/panels/v1/echo", "POST"), ("/panels/v1/settings", "GET")] {
            let client = &client;
            let tx = tx.clone();
            scope.spawn(move || {
                let body = (method == "POST").then(|| json!({"hello": "batch"}));
                let result = client.fetch_batched(BatchRequestInput {
                    path: path.into(),
                    method: Some(method.into()),
                    body,
                });
                tx.send(result).unwrap();
            });
        }
    });
    drop(tx);
    let results: Vec<Value> = rx.iter().map(|r| r.unwrap()).collect();
    assert_eq!(results.len(), 2);
    assert!(results.iter().any(|v| v["echo"]["hello"] == "batch"));
    assert!(results.iter().any(|v| v["name"] == "Mock"));
    let diagnostics = client.diagnostics();
    assert_eq!(diagnostics["batchCalls"], 2);
    assert_eq!(diagnostics["batchSubrequestCount"], 3);
    assert_eq!(server.state.lock().unwrap().batch_requests.len(), 2);
    assert_eq!(server.state.lock().unwrap().batch_requests[1].as_array().unwrap().len(), 2);

    // Per-subrequest errors reject only that waiter with a Batch error.
    let error = client
        .fetch_batched(BatchRequestInput {
            path: "/panels/v1/missing".into(),
            method: Some("GET".into()),
            body: None,
        })
        .unwrap_err();
    assert!(matches!(error, ClientError::Batch { status: 404, .. }));

    // Embedded robots advertise batch=false -> transparent fallback with dedupe.
    let embedded = start_server(MockConfig::embedded());
    let client = PanelsClient::new();
    client.connect(&embedded.base_url, Credentials::default()).unwrap();
    let (tx, rx) = mpsc::channel();
    thread::scope(|scope| {
        for _ in 0..2 {
            let client = &client;
            let tx = tx.clone();
            scope.spawn(move || {
                let result = client.fetch_batched(BatchRequestInput {
                    path: "/panels/v1/settings".into(),
                    method: Some("GET".into()),
                    body: None,
                });
                tx.send(result.unwrap()).unwrap();
            });
        }
    });
    drop(tx);
    let results: Vec<Value> = rx.iter().collect();
    assert_eq!(results.len(), 2);
    assert_eq!(results[0]["name"], "Mock");
    let diagnostics = client.diagnostics();
    assert_eq!(diagnostics["batchCalls"], 1);
    assert_eq!(diagnostics["batchRequests"], 0);
    assert_eq!(diagnostics["batchSubrequestCount"], 1);
    assert!(embedded.state.lock().unwrap().batch_requests.is_empty());
}

#[test]
fn limiter_respects_max_concurrent_requests() {
    let mut config = MockConfig::polling();
    config.max_concurrent = 1;
    let server = start_server(config);
    let client = PanelsClient::new();
    client.connect(&server.base_url, Credentials::default()).unwrap();
    let (tx, rx) = mpsc::channel();
    thread::scope(|scope| {
        for _ in 0..2 {
            let client = &client;
            let tx = tx.clone();
            scope.spawn(move || {
                tx.send(client.request("/slow", "GET", None).unwrap()).unwrap();
            });
        }
    });
    drop(tx);
    let results: Vec<Value> = rx.iter().collect();
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|v| v["ok"] == true));
    assert_eq!(client.limiter().max(), 1);
    assert_eq!(client.limiter().peak_count(), 1);
    assert_eq!(server.state.lock().unwrap().slow_peak, 1);
    assert_eq!(client.diagnostics()["limiterPeak"], 1);
}

#[test]
fn polling_subscriptions_context_and_publish() {
    let server = start_server(MockConfig::polling());
    let client = PanelsClient::new();
    client.connect(&server.base_url, Credentials::default()).unwrap();
    assert_eq!(client.diagnostics()["wsOpen"], false);

    let (tx, rx) = mpsc::channel();
    let subscription = client.subscribe("telemetry", move |payload| {
        let _ = tx.send(payload);
    });
    let payload = rx.recv_timeout(Duration::from_secs(3)).expect("polled telemetry");
    assert_eq!(payload["battery"], 77);
    let diagnostics = client.diagnostics();
    assert_eq!(diagnostics["activeTopics"], json!(["telemetry"]));
    assert_eq!(diagnostics["context"]["activeTopics"], json!(["telemetry"]));
    assert!(diagnostics["pollingRequests"].as_u64().unwrap() >= 1);
    let first_interval_polls = diagnostics["pollingRequests"].as_u64().unwrap();

    // Context changes persist and keep polling; no WS frames are sent.
    client.sync_client_context(json!({
        "latencyMode": "minimal",
        "visibleWidgets": ["telemetry"],
        "overrides": {"maxTelemetryHz": 5}
    }));
    let diagnostics = client.diagnostics();
    assert_eq!(diagnostics["context"]["latencyMode"], "minimal");
    assert_eq!(diagnostics["context"]["overrides"]["maxTelemetryHz"], 5);
    assert!(diagnostics["pollingRequests"].as_u64().unwrap() >= first_interval_polls);

    client.publish("command", Some(json!({"beep": true}))).unwrap();
    assert_eq!(
        server.state.lock().unwrap().published,
        vec![("command".to_string(), json!({"beep": true}))]
    );

    // A second subscriber on the same topic shares polling; dropping all stops polling.
    let received = Arc::new(Mutex::new(Vec::new()));
    let received_thread = received.clone();
    let second = client.subscribe("telemetry", move |payload| {
        received_thread.lock().unwrap().push(payload);
    });
    assert!(wait_until(3000, || !received.lock().unwrap().is_empty()));
    drop(subscription);
    assert_eq!(client.diagnostics()["activeTopics"], json!(["telemetry"]));
    drop(second);
    assert_eq!(client.diagnostics()["activeTopics"], json!([]));
    let polls_after_unsubscribe = server.state.lock().unwrap().poll_count;
    thread::sleep(Duration::from_millis(350));
    assert_eq!(server.state.lock().unwrap().poll_count, polls_after_unsubscribe);

    client.disconnect();
    assert_eq!(client.diagnostics()["activeTopics"], json!([]));
}

#[test]
fn websocket_events_publish_and_disconnect() {
    let server = start_server(MockConfig::websocket());
    let client = PanelsClient::new();
    let events = Arc::new(Mutex::new(Vec::new()));
    let events_thread = events.clone();
    let _handle = client.on_event(move |event| events_thread.lock().unwrap().push(event));
    client.connect(&server.base_url, Credentials::default()).unwrap();
    assert!(
        wait_until(3000, || client.diagnostics()["wsOpen"] == true),
        "websocket did not open"
    );

    let (tx, rx) = mpsc::channel();
    let _subscription = client.subscribe("telemetry", move |payload| {
        let _ = tx.send(payload);
    });
    let payload = rx.recv_timeout(Duration::from_secs(3)).expect("ws event");
    assert_eq!(payload["battery"], 55);

    assert!(wait_until(3000, || {
        let captured = events.lock().unwrap();
        captured.iter().any(|event| event["type"] == "assets.changed" && event["assetsVersion"] == "v2")
            && captured.iter().any(|event| event["type"] == "settings.changed" && event["settings"]["name"] == "WS")
            && captured.iter().any(|event| event["type"] == "notification" && event["message"] == "hello")
            && captured.iter().any(|event| event["type"] == "connection" && event["state"] == "connected")
    }));
    assert!(wait_until(3000, || {
        let frames = server.state.lock().unwrap().ws_received.clone();
        frames
            .iter()
            .any(|frame| frame["type"] == "client.context" && frame["context"]["activeTopics"] == json!(["telemetry"]))
            && frames.iter().any(|frame| frame["type"] == "subscribe" && frame["topic"] == "telemetry")
    }));

    client.publish("command", Some(json!({"beep": true}))).unwrap();
    assert!(wait_until(3000, || {
        let frames = server.state.lock().unwrap().ws_received.clone();
        frames.iter().any(|frame| {
            frame["type"] == "publish" && frame["topic"] == "command" && frame["payload"]["beep"] == true
        })
    }));
    assert!(server.state.lock().unwrap().published.is_empty(), "publish should use WS when open");

    client.sync_client_context(json!({
        "latencyMode": "low-bandwidth",
        "visibleWidgets": ["telemetry"],
        "activeTopics": ["telemetry"]
    }));
    assert!(wait_until(3000, || {
        let frames = server.state.lock().unwrap().ws_received.clone();
        frames
            .iter()
            .any(|frame| frame["type"] == "client.context" && frame["context"]["latencyMode"] == "low-bandwidth")
    }));

    client.disconnect();
    assert_eq!(client.diagnostics()["wsOpen"], false);
    assert!(events.lock().unwrap().iter().any(|event| {
        event["type"] == "connection" && event["state"] == "disconnected"
    }));
}
