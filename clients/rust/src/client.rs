use crate::batcher::{BatchRequestInput, BatchResponse, RequestBatcher, WireBatchRequest};
use crate::limiter::ConcurrencyLimiter;
use crate::protocol::{
    is_compatible_protocol, validate_batch_response, validate_info, validate_ws_frame,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, PartialEq)]
pub enum ClientError {
    Http { status: u16, body: Value },
    Auth { kind: String, message: String, status: u16 },
    Network(String),
    Timeout(u64),
    Batch { status: u16, message: String, body: Option<Value> },
    Invalid(String),
    Protocol(String),
}

impl ClientError {
    pub fn is_auth(&self) -> bool {
        matches!(self, ClientError::Auth { .. })
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            ClientError::Http { status, .. } => Some(*status),
            ClientError::Auth { status, .. } => Some(*status),
            ClientError::Batch { status, .. } => Some(*status),
            _ => None,
        }
    }
}

impl fmt::Display for ClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClientError::Http { status, body } => write!(f, "HTTP {status}: {body}"),
            ClientError::Auth { message, .. } => f.write_str(message),
            ClientError::Network(message) => write!(f, "network error: {message}"),
            ClientError::Timeout(ms) => write!(f, "Request timed out after {ms}ms"),
            ClientError::Batch { status, message, .. } => write!(f, "batch {status}: {message}"),
            ClientError::Invalid(message) => write!(f, "invalid request: {message}"),
            ClientError::Protocol(message) => write!(f, "protocol error: {message}"),
        }
    }
}

impl std::error::Error for ClientError {}

#[derive(Clone, Debug, Default)]
pub struct Credentials {
    pub key: Option<String>,
    pub token: Option<String>,
}

impl Credentials {
    pub fn key(key: &str) -> Self {
        Self {
            key: Some(key.into()),
            token: None,
        }
    }

    pub fn token(token: &str) -> Self {
        Self {
            key: None,
            token: Some(token.into()),
        }
    }
}

#[derive(Clone, Debug)]
pub struct PanelsClientOptions {
    pub probe_timeout_ms: u64,
    pub request_timeout_ms: u64,
    pub batch_window_ms: u64,
    pub batch_max: usize,
    pub websockets: bool,
}

impl Default for PanelsClientOptions {
    fn default() -> Self {
        Self {
            probe_timeout_ms: 3000,
            request_timeout_ms: 15000,
            batch_window_ms: 16,
            batch_max: 64,
            websockets: true,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ProbeResult {
    pub transport: String,
    pub base_url: String,
    pub info: Value,
    pub latency_ms: u64,
}

#[derive(Clone, Debug)]
pub struct LoginResult {
    pub token: String,
    pub expires_at: Option<u64>,
}

#[derive(Clone, Debug)]
pub struct FetchResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl FetchResponse {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn json(&self) -> Result<Value, serde_json::Error> {
        serde_json::from_slice(&self.body)
    }
}

pub fn normalize_address(address: &str) -> Result<String, ClientError> {
    let trimmed = address.trim();
    if trimmed.is_empty() {
        return Err(ClientError::Invalid("Address is required".into()));
    }
    let with_scheme = if trimmed.to_ascii_lowercase().starts_with("http://")
        || trimmed.to_ascii_lowercase().starts_with("https://")
    {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let without_fragment = with_scheme.split('#').next().unwrap_or(&with_scheme);
    let without_query = without_fragment.split('?').next().unwrap_or(without_fragment);
    let (scheme, rest) = without_query
        .split_once("://")
        .ok_or_else(|| ClientError::Invalid("Invalid address".into()))?;
    let (authority, path) = match rest.split_once('/') {
        Some((authority, path)) => (authority, format!("/{}", path.trim_end_matches('/'))),
        None => (rest, String::new()),
    };
    if authority.is_empty() {
        return Err(ClientError::Invalid("Invalid address".into()));
    }
    let path = if path == "/" { String::new() } else { path };
    Ok(format!("{}://{}{}", scheme.to_ascii_lowercase(), authority, path))
}

pub fn to_websocket_url(base_url: &str) -> String {
    let (scheme, rest) = base_url.split_once("://").unwrap_or(("http", base_url));
    let ws_scheme = if scheme.eq_ignore_ascii_case("https") { "wss" } else { "ws" };
    let rest = rest.trim_end_matches('/');
    format!("{ws_scheme}://{rest}/panels/v1/ws")
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(value) = u8::from_str_radix(hex, 16) {
                    out.push(value);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn encode_query_value(input: &str) -> String {
    let mut out = String::new();
    for byte in input.bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

type Handler = Arc<dyn Fn(Value) + Send + Sync>;

enum WsCommand {
    Text(String),
    Close,
}

struct Inner {
    http: reqwest::blocking::Client,
    options: PanelsClientOptions,
    base_url: Mutex<String>,
    info: Mutex<Option<Value>>,
    credentials: Mutex<Credentials>,
    limiter: Arc<ConcurrencyLimiter>,
    context: Mutex<Value>,
    auth_paused: AtomicBool,
    listeners: Mutex<HashMap<String, Vec<(u64, Handler)>>>,
    next_listener: AtomicU64,
    event_handlers: Mutex<Vec<(u64, Handler)>>,
    next_event: AtomicU64,
    ws_tx: Mutex<Option<mpsc::Sender<WsCommand>>>,
    ws_open: AtomicBool,
    ws_stop: AtomicBool,
    ws_intentional: AtomicBool,
    ws_thread: Mutex<Option<JoinHandle<()>>>,
    reconnect_attempt: AtomicU64,
    polling: Mutex<Option<(Arc<AtomicBool>, JoinHandle<()>)>>,
    polling_requests: AtomicU64,
    batch_requests: AtomicU64,
}

fn default_context() -> Value {
    json!({
        "latencyMode": "full",
        "visibleWidgets": [],
        "activeTopics": []
    })
}

fn error_message(error: &reqwest::Error) -> ClientError {
    ClientError::Network(error.to_string())
}

impl Inner {
    fn new(options: PanelsClientOptions) -> Self {
        let http = reqwest::blocking::Client::builder()
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new());
        Self {
            http,
            options,
            base_url: Mutex::new(String::new()),
            info: Mutex::new(None),
            credentials: Mutex::new(Credentials::default()),
            limiter: Arc::new(ConcurrencyLimiter::new(6)),
            context: Mutex::new(default_context()),
            auth_paused: AtomicBool::new(false),
            listeners: Mutex::new(HashMap::new()),
            next_listener: AtomicU64::new(1),
            event_handlers: Mutex::new(Vec::new()),
            next_event: AtomicU64::new(1),
            ws_tx: Mutex::new(None),
            ws_open: AtomicBool::new(false),
            ws_stop: AtomicBool::new(false),
            ws_intentional: AtomicBool::new(false),
            ws_thread: Mutex::new(None),
            reconnect_attempt: AtomicU64::new(0),
            polling: Mutex::new(None),
            polling_requests: AtomicU64::new(0),
            batch_requests: AtomicU64::new(0),
        }
    }

    fn base_url(&self) -> String {
        self.base_url.lock().unwrap().clone()
    }

    fn info(&self) -> Option<Value> {
        self.info.lock().unwrap().clone()
    }

    fn auth_mode(&self) -> String {
        self.info()
            .and_then(|info| {
                info.pointer("/auth/mode")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            })
            .unwrap_or_else(|| "none".into())
    }

    fn auth_headers(&self) -> HashMap<String, String> {
        let mut headers = HashMap::new();
        let mode = self.auth_mode();
        let creds = self.credentials.lock().unwrap().clone();
        if mode == "key" {
            if let Some(key) = creds.key {
                headers.insert("authorization".into(), format!("Bearer {key}"));
            }
        } else if mode == "account" {
            if let Some(token) = creds.token {
                headers.insert("authorization".into(), format!("Bearer {token}"));
            }
        }
        headers
    }

    fn resolve_robot_url(&self, path: &str) -> Result<String, ClientError> {
        if path.is_empty() || path.starts_with("//") {
            return Err(ClientError::Invalid(
                "Request path must be a robot-relative path".into(),
            ));
        }
        let base = self.base_url();
        if base.is_empty() {
            return Err(ClientError::Invalid("Not connected".into()));
        }
        if path.to_ascii_lowercase().starts_with("http://")
            || path.to_ascii_lowercase().starts_with("https://")
        {
            let same_origin = path
                .split_once("://")
                .and_then(|(scheme, rest)| {
                    let authority = rest.split('/').next().unwrap_or("");
                    let (base_scheme, base_rest) = base.split_once("://")?;
                    let base_authority = base_rest.split('/').next().unwrap_or("");
                    Some(
                        scheme.eq_ignore_ascii_case(base_scheme) && authority == base_authority,
                    )
                })
                .unwrap_or(false);
            if !same_origin {
                return Err(ClientError::Invalid(
                    "Refusing cross-origin robot request".into(),
                ));
            }
            return Ok(path.to_string());
        }
        if !path.starts_with('/') {
            return Err(ClientError::Invalid(
                "Request path must start with /".into(),
            ));
        }
        Ok(format!("{base}{path}"))
    }

    fn fetch_response(
        &self,
        url: &str,
        method: &str,
        headers: &HashMap<String, String>,
        body: Option<&[u8]>,
        timeout_ms: u64,
    ) -> Result<FetchResponse, ClientError> {
        let method = reqwest::Method::from_bytes(method.to_uppercase().as_bytes())
            .map_err(|_| ClientError::Invalid("invalid HTTP method".into()))?;
        let mut request = self
            .http
            .request(method, url)
            .timeout(Duration::from_millis(timeout_ms));
        for (name, value) in headers {
            request = request.header(name, value);
        }
        if let Some(body) = body {
            request = request.body(body.to_vec());
        }
        let response = request.send().map_err(|error| {
            if error.is_timeout() {
                ClientError::Timeout(timeout_ms)
            } else {
                error_message(&error)
            }
        })?;
        let status = response.status().as_u16();
        let mut response_headers = HashMap::new();
        for (name, value) in response.headers() {
            if let Ok(text) = value.to_str() {
                response_headers.insert(name.as_str().to_lowercase(), text.to_string());
            }
        }
        let bytes = response.bytes().map_err(|error| error_message(&error))?;
        Ok(FetchResponse {
            status,
            headers: response_headers,
            body: bytes.to_vec(),
        })
    }

    fn safe_body(response: &FetchResponse) -> Value {
        let text = response.text();
        if text.is_empty() {
            return Value::Null;
        }
        if response
            .headers
            .get("content-type")
            .map(|value| value.contains("application/json"))
            .unwrap_or(false)
        {
            return serde_json::from_str(&text).unwrap_or(Value::String(text));
        }
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    }

    fn notify_unauthorized(&self, mode: &str) {
        if mode == "none" {
            return;
        }
        self.auth_paused.store(true, Ordering::Relaxed);
        self.ws_stop.store(true, Ordering::Relaxed);
        self.stop_polling();
        if let Some(tx) = self.ws_tx.lock().unwrap().clone() {
            let _ = tx.send(WsCommand::Close);
        }
        self.emit(json!({ "type": "auth.required", "kind": mode }));
    }

    fn unauthorized_error(&self, response: &FetchResponse) -> ClientError {
        let mode = self.auth_mode();
        if mode != "none" {
            self.notify_unauthorized(&mode);
            return ClientError::Auth {
                kind: mode.clone(),
                message: if mode == "account" {
                    "Session expired, log in again".into()
                } else {
                    "API key rejected".into()
                },
                status: 401,
            };
        }
        ClientError::Http {
            status: 401,
            body: Self::safe_body(response),
        }
    }

    fn raw_request(
        &self,
        path: &str,
        method: &str,
        body: Option<Value>,
        use_limiter: bool,
    ) -> Result<Value, ClientError> {
        let url = self.resolve_robot_url(path)?;
        let run = || -> Result<Value, ClientError> {
            let mut headers = self.auth_headers();
            headers
                .entry("accept".into())
                .or_insert_with(|| "application/json".into());
            let payload = match body {
                Some(value) => {
                    headers
                        .entry("content-type".into())
                        .or_insert_with(|| "application/json".into());
                    Some(serde_json::to_vec(&value).map_err(|e| ClientError::Invalid(e.to_string()))?)
                }
                None => None,
            };
            let response = self.fetch_response(
                &url,
                method,
                &headers,
                payload.as_deref(),
                self.options.request_timeout_ms,
            )?;
            if response.status == 401 {
                return Err(self.unauthorized_error(&response));
            }
            if !(200..300).contains(&response.status) {
                return Err(ClientError::Http {
                    status: response.status,
                    body: Self::safe_body(&response),
                });
            }
            if response.status == 204 {
                return Ok(Value::Null);
            }
            Ok(Self::safe_body(&response))
        };
        if use_limiter {
            self.limiter.run(run)
        } else {
            run()
        }
    }

    fn verify_credentials(&self) -> Result<(), ClientError> {
        match self.raw_request("/panels/v1/settings", "GET", None, false) {
            Ok(_) => Ok(()),
            Err(ClientError::Http { status: 401, .. }) => {
                let mode = self.auth_mode();
                Err(ClientError::Auth {
                    kind: if mode == "account" { "account".into() } else { "key".into() },
                    message: "Credentials rejected".into(),
                    status: 401,
                })
            }
            Err(ClientError::Http { status, .. }) if status == 404 || status == 405 => Ok(()),
            Err(error) => Err(error),
        }
    }

    fn dispatch_batch(&self, requests: Vec<WireBatchRequest>) -> Result<Vec<BatchResponse>, ClientError> {
        let batch_enabled = self
            .info()
            .and_then(|info| {
                info.pointer("/capabilities/batch")
                    .and_then(|v| v.as_bool())
            })
            .unwrap_or(false);
        if batch_enabled {
            let payload: Vec<Value> = requests
                .iter()
                .map(|request| {
                    let mut object = serde_json::Map::new();
                    object.insert("id".into(), Value::String(request.id.clone()));
                    object.insert("method".into(), Value::String(request.method.clone()));
                    object.insert("path".into(), Value::String(request.path.clone()));
                    if let Some(body) = &request.body {
                        object.insert("body".into(), body.clone());
                    }
                    Value::Object(object)
                })
                .collect();
            self.batch_requests.fetch_add(1, Ordering::Relaxed);
            let response = self.raw_request(
                "/panels/v1/batch",
                "POST",
                Some(Value::Array(payload)),
                true,
            )?;
            let Some(items) = response.as_array() else {
                return Ok(Vec::new());
            };
            if items
                .iter()
                .any(|item| item.get("status").and_then(|v| v.as_i64()) == Some(401))
            {
                let mode = self.auth_mode();
                if mode != "none" {
                    self.notify_unauthorized(&mode);
                    return Err(ClientError::Auth {
                        kind: mode,
                        message: "Credentials rejected".into(),
                        status: 401,
                    });
                }
            }
            let mut responses = Vec::new();
            for (index, item) in items.iter().enumerate() {
                let parsed = match validate_batch_response(item) {
                    Ok(()) => item,
                    Err(_) => {
                        responses.push(BatchResponse {
                            id: item.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()),
                            status: 502,
                            body: Value::Null,
                            error: Some("Invalid batch response".into()),
                        });
                        continue;
                    }
                };
                let id = parsed
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .or_else(|| requests.get(index).map(|r| r.id.clone()));
                responses.push(BatchResponse {
                    id,
                    status: parsed.get("status").and_then(|v| v.as_i64()).unwrap_or(500),
                    body: parsed.get("body").cloned().unwrap_or(Value::Null),
                    error: parsed
                        .get("error")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                });
            }
            return Ok(responses);
        }

        // Fallback: deduplicated by the batcher, concurrency-limited individual dispatch.
        let mut responses = Vec::new();
        for request in requests {
            let method = request.method.as_str();
            match self.raw_request(&request.path, method, request.body.clone(), true) {
                Ok(body) => responses.push(BatchResponse {
                    id: Some(request.id),
                    status: 200,
                    body,
                    error: None,
                }),
                Err(error @ ClientError::Auth { .. }) => return Err(error),
                Err(ClientError::Http { status, body }) => responses.push(BatchResponse {
                    id: Some(request.id),
                    status: status as i64,
                    body: body.clone(),
                    error: Some(format!("HTTP {status}")),
                }),
                Err(error) => responses.push(BatchResponse {
                    id: Some(request.id),
                    status: 500,
                    body: Value::Null,
                    error: Some(error.to_string()),
                }),
            }
        }
        Ok(responses)
    }

    fn uses_websocket(&self) -> bool {
        self.options.websockets
            && self
                .info()
                .and_then(|info| info.pointer("/capabilities/ws").and_then(|v| v.as_bool()))
                .unwrap_or(false)
    }

    fn topic_list(&self) -> Vec<String> {
        let listeners = self.listeners.lock().unwrap();
        listeners.keys().cloned().collect()
    }

    fn build_context(&self) -> Value {
        let active = self.topic_list();
        let mut context = self.context.lock().unwrap().clone();
        if let Some(object) = context.as_object_mut() {
            object.insert(
                "activeTopics".into(),
                Value::Array(active.into_iter().map(Value::String).collect()),
            );
        }
        *self.context.lock().unwrap() = context.clone();
        context
    }

    fn after_subscriptions_changed(&self) {
        if self.info().is_none() {
            return;
        }
        let context = self.build_context();
        if self.ws_open.load(Ordering::Relaxed) && self.uses_websocket() {
            self.send_ws(json!({ "type": "client.context", "context": context }));
        }
    }

    fn emit(&self, event: Value) {
        let handlers: Vec<Handler> = {
            let guard = self.event_handlers.lock().unwrap();
            guard.iter().map(|(_, handler)| handler.clone()).collect()
        };
        for handler in handlers {
            handler(event.clone());
        }
    }

    fn send_ws(&self, frame: Value) -> bool {
        if !self.ws_open.load(Ordering::Relaxed) {
            return false;
        }
        let tx = self.ws_tx.lock().unwrap().clone();
        if let Some(tx) = tx {
            if let Ok(text) = serde_json::to_string(&frame) {
                return tx.send(WsCommand::Text(text)).is_ok();
            }
        }
        false
    }

    fn handle_ws_text(self: &Arc<Self>, raw: &str) {
        let Ok(frame) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        if validate_ws_frame(&frame).is_err() {
            return;
        }
        match frame.get("type").and_then(|v| v.as_str()).unwrap_or("") {
            "error" => {
                let message = frame.get("message").and_then(|v| v.as_str()).unwrap_or("");
                let mode = self.auth_mode();
                let lower = message.to_lowercase();
                if mode != "none"
                    && ["unauthor", "auth", "token", "key"]
                        .iter()
                        .any(|word| lower.contains(word))
                {
                    self.auth_paused.store(true, Ordering::Relaxed);
                    self.stop_polling();
                    self.emit(json!({ "type": "auth.required", "kind": mode }));
                    if let Some(tx) = self.ws_tx.lock().unwrap().clone() {
                        let _ = tx.send(WsCommand::Close);
                    }
                    return;
                }
                self.emit(json!({
                    "type": "notification",
                    "message": if message.is_empty() { "Robot error" } else { message },
                    "level": "error"
                }));
            }
            "event" => {
                let topic = frame.get("topic").and_then(|v| v.as_str()).unwrap_or("");
                let handlers: Vec<Handler> = {
                    let listeners = self.listeners.lock().unwrap();
                    listeners
                        .get(topic)
                        .map(|entries| entries.iter().map(|(_, h)| h.clone()).collect())
                        .unwrap_or_default()
                };
                let payload = frame.get("payload").cloned().unwrap_or(Value::Null);
                for handler in handlers {
                    handler(payload.clone());
                }
            }
            "assets.changed" => self.emit(json!({
                "type": "assets.changed",
                "assetsVersion": frame.get("assetsVersion").cloned().unwrap_or(Value::Null)
            })),
            "settings.changed" => self.emit(json!({
                "type": "settings.changed",
                "settings": frame.get("settings").cloned().unwrap_or(json!({}))
            })),
            "notification" => self.emit(json!({
                "type": "notification",
                "message": frame.get("message").cloned().unwrap_or(Value::Null),
                "level": frame.get("level").cloned().unwrap_or(json!("info"))
            })),
            _ => {}
        }
    }

    fn poll_interval_ms(&self) -> u64 {
        let context = self.context.lock().unwrap().clone();
        let latency = context
            .get("latencyMode")
            .and_then(|v| v.as_str())
            .unwrap_or("full");
        let base = match latency {
            "balanced" => 500,
            "low-bandwidth" => 1000,
            "minimal" => 2500,
            _ => 200,
        };
        let robot_max = self
            .info()
            .and_then(|info| info.pointer("/limits/maxTelemetryHz").and_then(|v| v.as_f64()))
            .unwrap_or(0.0);
        let override_hz = context
            .pointer("/overrides/maxTelemetryHz")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        let mut effective = f64::INFINITY;
        if robot_max > 0.0 {
            effective = robot_max;
        }
        if override_hz > 0.0 {
            effective = effective.min(override_hz);
        }
        if !effective.is_finite() {
            return base;
        }
        base.max((1000.0 / effective.max(0.001)).ceil() as u64)
    }

    fn poll_once(self: &Arc<Self>) {
        let topics = self.topic_list();
        if topics.is_empty() {
            return;
        }
        self.polling_requests.fetch_add(1, Ordering::Relaxed);
        let query = encode_query_value(&topics.join(","));
        if let Ok(data) = self.raw_request(&format!("/panels/v1/poll?topics={query}"), "GET", None, true)
        {
            if let Some(values) = data.get("values").and_then(|v| v.as_object()) {
                let values = values.clone();
                for (topic, payload) in values {
                    let handlers: Vec<Handler> = {
                        let listeners = self.listeners.lock().unwrap();
                        listeners
                            .get(&topic)
                            .map(|entries| entries.iter().map(|(_, h)| h.clone()).collect())
                            .unwrap_or_default()
                    };
                    for handler in handlers {
                        handler(payload.clone());
                    }
                }
            }
        }
    }

    fn stop_polling(&self) {
        let mut guard = self.polling.lock().unwrap();
        if let Some((stop, handle)) = guard.take() {
            stop.store(true, Ordering::Relaxed);
            drop(guard);
            if handle.thread().id() != thread::current().id() {
                let _ = handle.join();
            }
        }
    }

    fn ensure_polling(self: &Arc<Self>) {
        if self.auth_paused.load(Ordering::Relaxed) || self.info().is_none() || self.uses_websocket() {
            return;
        }
        let mut guard = self.polling.lock().unwrap();
        if guard.is_some() {
            return;
        }
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let weak: Weak<Inner> = Arc::downgrade(self);
        let handle = thread::Builder::new()
            .name("panels-client-poll".into())
            .spawn(move || loop {
                let interval = match weak.upgrade() {
                    Some(inner) => inner.poll_interval_ms(),
                    None => break,
                };
                let mut waited = 0u64;
                while waited < interval {
                    if stop_thread.load(Ordering::Relaxed) {
                        return;
                    }
                    let step = 25u64.min(interval - waited);
                    thread::sleep(Duration::from_millis(step));
                    waited += step;
                }
                if stop_thread.load(Ordering::Relaxed) {
                    return;
                }
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                if inner.uses_websocket() || inner.topic_list().is_empty() {
                    return;
                }
                inner.poll_once();
            })
            .ok();
        if let Some(handle) = handle {
            *guard = Some((stop, handle));
        }
    }

    fn start_ws(self: &Arc<Self>) {
        if !self.options.websockets || self.base_url().is_empty() {
            return;
        }
        let mut thread_guard = self.ws_thread.lock().unwrap();
        if thread_guard.as_ref().map(|handle| !handle.is_finished()).unwrap_or(false) {
            return;
        }
        self.ws_stop.store(false, Ordering::Relaxed);
        self.ws_intentional.store(false, Ordering::Relaxed);
        let inner = self.clone();
        let handle = thread::Builder::new()
            .name("panels-client-ws".into())
            .spawn(move || ws_loop(inner))
            .ok();
        *thread_guard = handle;
    }

    fn reset_polling_context_sync(self: &Arc<Self>) {
        if !self.uses_websocket() && !self.topic_list().is_empty() {
            self.stop_polling();
            if !self.auth_paused.load(Ordering::Relaxed) {
                self.ensure_polling();
            }
        }
    }
}

fn set_socket_timeout(socket: &mut tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>, timeout_ms: u64) {
    if let tungstenite::stream::MaybeTlsStream::Plain(stream) = socket.get_mut() {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms)));
    }
}

fn ws_loop(inner: Arc<Inner>) {
    loop {
        if inner.ws_stop.load(Ordering::Relaxed)
            || inner.ws_intentional.load(Ordering::Relaxed)
            || inner.auth_paused.load(Ordering::Relaxed)
        {
            break;
        }
        let base = inner.base_url();
        if base.is_empty() {
            break;
        }
        let url = to_websocket_url(&base);
        let connected = tungstenite::connect(&url);
        let (mut socket, _) = match connected {
            Ok(pair) => pair,
            Err(_) => {
                if inner.ws_stop.load(Ordering::Relaxed)
                    || inner.ws_intentional.load(Ordering::Relaxed)
                {
                    break;
                }
                inner.emit(json!({ "type": "connection", "state": "reconnecting" }));
                let delay = (250u64 << inner.reconnect_attempt.load(Ordering::Relaxed).min(4)).min(5000);
                inner.reconnect_attempt.fetch_add(1, Ordering::Relaxed);
                let mut waited = 0u64;
                while waited < delay {
                    if inner.ws_stop.load(Ordering::Relaxed) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(25));
                    waited += 25;
                }
                continue;
            }
        };
        set_socket_timeout(&mut socket, 100);
        inner.reconnect_attempt.store(0, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel::<WsCommand>();
        *inner.ws_tx.lock().unwrap() = Some(tx.clone());
        inner.ws_open.store(true, Ordering::Relaxed);

        let mode = inner.auth_mode();
        let creds = inner.credentials.lock().unwrap().clone();
        let mut initial_frames: Vec<Value> = Vec::new();
        if mode == "key" {
            if let Some(key) = creds.key {
                initial_frames.push(json!({ "type": "auth", "key": key }));
            }
        } else if mode == "account" {
            if let Some(token) = creds.token {
                initial_frames.push(json!({ "type": "auth", "token": token }));
            }
        }
        initial_frames.push(json!({ "type": "client.context", "context": inner.build_context() }));
        for topic in inner.topic_list() {
            initial_frames.push(json!({ "type": "subscribe", "topic": topic }));
        }
        for frame in initial_frames {
            if let Ok(text) = serde_json::to_string(&frame) {
                let _ = socket.send(tungstenite::Message::Text(text.into()));
            }
        }
        inner.emit(json!({ "type": "connection", "state": "connected" }));

        let mut should_exit = false;
        loop {
            if inner.ws_stop.load(Ordering::Relaxed)
                || inner.ws_intentional.load(Ordering::Relaxed)
                || inner.auth_paused.load(Ordering::Relaxed)
            {
                break;
            }
            while let Ok(command) = rx.try_recv() {
                match command {
                    WsCommand::Text(text) => {
                        if socket
                            .send(tungstenite::Message::Text(text.into()))
                            .is_err()
                        {
                            should_exit = true;
                            break;
                        }
                    }
                    WsCommand::Close => {
                        let _ = socket.close(None);
                        should_exit = true;
                        break;
                    }
                }
            }
            if should_exit {
                break;
            }
            match socket.read() {
                Ok(tungstenite::Message::Text(text)) => {
                    inner.handle_ws_text(text.as_str());
                }
                Ok(tungstenite::Message::Ping(payload)) => {
                    let _ = socket.send(tungstenite::Message::Pong(payload));
                }
                Ok(tungstenite::Message::Close(frame)) => {
                    if let Some(frame) = frame {
                        let code: u16 = frame.code.into();
                        if code == 4401 || code == 1008 {
                            let mode = inner.auth_mode();
                            if mode != "none" {
                                inner.notify_unauthorized(&mode);
                            }
                        }
                    }
                    break;
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(error))
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    continue;
                }
                Err(_) => break,
            }
        }
        *inner.ws_tx.lock().unwrap() = None;
        inner.ws_open.store(false, Ordering::Relaxed);
        let _ = socket.close(None);
        if inner.ws_intentional.load(Ordering::Relaxed)
            || inner.ws_stop.load(Ordering::Relaxed)
            || inner.auth_paused.load(Ordering::Relaxed)
        {
            break;
        }
        inner.emit(json!({ "type": "connection", "state": "reconnecting" }));
        let delay = (250u64 << inner.reconnect_attempt.load(Ordering::Relaxed).min(4)).min(5000);
        inner.reconnect_attempt.fetch_add(1, Ordering::Relaxed);
        let mut waited = 0u64;
        while waited < delay {
            if inner.ws_stop.load(Ordering::Relaxed) {
                return;
            }
            thread::sleep(Duration::from_millis(25));
            waited += 25;
        }
    }
}

pub struct Subscription {
    inner: Arc<Inner>,
    topic: String,
    id: u64,
}

impl Subscription {
    pub fn unsubscribe(self) {
        drop(self);
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        let mut removed_last = false;
        {
            let mut listeners = self.inner.listeners.lock().unwrap();
            if let Some(entries) = listeners.get_mut(&self.topic) {
                entries.retain(|(id, _)| *id != self.id);
                if entries.is_empty() {
                    listeners.remove(&self.topic);
                    removed_last = true;
                }
            }
        }
        if removed_last {
            if self.inner.ws_open.load(Ordering::Relaxed) {
                self.inner.send_ws(json!({ "type": "unsubscribe", "topic": self.topic }));
            }
            if !self.inner.uses_websocket() {
                if self.inner.topic_list().is_empty() {
                    self.inner.stop_polling();
                } else {
                    self.inner.ensure_polling();
                }
            }
            self.inner.after_subscriptions_changed();
        }
    }
}

pub struct EventHandle {
    inner: Arc<Inner>,
    id: u64,
}

impl Drop for EventHandle {
    fn drop(&mut self) {
        let mut handlers = self.inner.event_handlers.lock().unwrap();
        handlers.retain(|(id, _)| *id != self.id);
    }
}

pub struct PanelsClient {
    inner: Arc<Inner>,
    batcher: RequestBatcher,
}

impl PanelsClient {
    pub fn new() -> Self {
        Self::with_options(PanelsClientOptions::default())
    }

    pub fn with_options(options: PanelsClientOptions) -> Self {
        let inner = Arc::new(Inner::new(options.clone()));
        let inner_for_batch = inner.clone();
        let batcher = RequestBatcher::new(
            move |requests| inner_for_batch.dispatch_batch(requests),
            options.batch_window_ms,
            options.batch_max,
        );
        Self { inner, batcher }
    }

    pub fn id(&self) -> &'static str {
        "http"
    }

    pub fn probe(&self, address: &str) -> Option<ProbeResult> {
        let base_url = normalize_address(address).ok()?;
        let started = Instant::now();
        let response = self
            .inner
            .fetch_response(
                &format!("{base_url}/panels/v1/info"),
                "GET",
                &HashMap::from([("accept".into(), "application/json".into())]),
                None,
                self.inner.options.probe_timeout_ms,
            )
            .ok()?;
        if !(200..300).contains(&response.status) {
            return None;
        }
        let info: Value = response.json().ok()?;
        if validate_info(&info).is_err() {
            return None;
        }
        if info.get("transport").and_then(|v| v.as_str()) != Some("http") {
            return None;
        }
        Some(ProbeResult {
            transport: "http".into(),
            base_url,
            info,
            latency_ms: started.elapsed().as_millis() as u64,
        })
    }

    pub fn connect(&self, address: &str, credentials: Credentials) -> Result<Value, ClientError> {
        let base_url = normalize_address(address)?;
        *self.inner.base_url.lock().unwrap() = base_url.clone();
        *self.inner.credentials.lock().unwrap() = credentials.clone();
        self.inner.ws_intentional.store(false, Ordering::Relaxed);
        self.inner.ws_stop.store(false, Ordering::Relaxed);
        self.inner.auth_paused.store(false, Ordering::Relaxed);

        let probe = self
            .probe(&base_url)
            .ok_or_else(|| ClientError::Network(format!("No Panels robot answered at {base_url}")))?;
        let info = probe.info;
        if !is_compatible_protocol(&info) {
            return Err(ClientError::Protocol(format!(
                "Robot speaks Panels protocol v{}; this client supports v{}",
                info.get("protocolVersion").and_then(|v| v.as_u64()).unwrap_or(0),
                crate::protocol::PANELS_API_VERSION
            )));
        }
        *self.inner.info.lock().unwrap() = Some(info.clone());
        let limit = info
            .pointer("/limits/maxConcurrentRequests")
            .and_then(|v| v.as_u64())
            .unwrap_or(6) as usize;
        self.inner.limiter.set_limit(limit);

        let mode = info
            .pointer("/auth/mode")
            .and_then(|v| v.as_str())
            .unwrap_or("none");
        if mode == "key" && credentials.key.as_deref().map(|k| k.is_empty()).unwrap_or(true) {
            return Err(ClientError::Auth {
                kind: "key".into(),
                message: "This robot requires an API key".into(),
                status: 401,
            });
        }
        if mode == "account" && credentials.token.as_deref().map(|t| t.is_empty()).unwrap_or(true) {
            return Err(ClientError::Auth {
                kind: "account".into(),
                message: "This robot requires an account login".into(),
                status: 401,
            });
        }
        if mode != "none" {
            self.inner.verify_credentials()?;
        }
        *self.inner.context.lock().unwrap() = json!({
            "latencyMode": "full",
            "visibleWidgets": [],
            "activeTopics": []
        });
        if info
            .pointer("/capabilities/ws")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            && self.inner.options.websockets
        {
            self.inner.start_ws();
        }
        Ok(info)
    }

    pub fn login(&self, username: &str, password: &str) -> Result<LoginResult, ClientError> {
        let base = self.inner.base_url();
        if base.is_empty() {
            return Err(ClientError::Invalid("Not connected".into()));
        }
        let response = self.inner.fetch_response(
            &format!("{base}/panels/v1/auth/login"),
            "POST",
            &HashMap::from([
                ("content-type".into(), "application/json".into()),
                ("accept".into(), "application/json".into()),
            ]),
            Some(
                serde_json::to_string(&json!({ "username": username, "password": password }))
                    .unwrap()
                    .as_bytes(),
            ),
            5000,
        )?;
        if response.status == 401 || response.status == 403 {
            return Err(ClientError::Auth {
                kind: "account".into(),
                message: "Invalid username or password".into(),
                status: response.status,
            });
        }
        if !(200..300).contains(&response.status) {
            return Err(ClientError::Http {
                status: response.status,
                body: Inner::safe_body(&response),
            });
        }
        let data = response.json().map_err(|e| ClientError::Protocol(e.to_string()))?;
        let token = data
            .get("token")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ClientError::Protocol("Login response did not include a token".into()))?
            .to_string();
        self.inner.credentials.lock().unwrap().token = Some(token.clone());
        self.inner.auth_paused.store(false, Ordering::Relaxed);
        Ok(LoginResult {
            token,
            expires_at: data.get("expiresAt").and_then(|v| v.as_u64()),
        })
    }

    pub fn disconnect(&self) {
        let was_open = self.inner.ws_open.swap(false, Ordering::Relaxed);
        self.inner.ws_intentional.store(true, Ordering::Relaxed);
        self.inner.ws_stop.store(true, Ordering::Relaxed);
        if let Some(tx) = self.inner.ws_tx.lock().unwrap().clone() {
            let _ = tx.send(WsCommand::Close);
        }
        let handle = self.inner.ws_thread.lock().unwrap().take();
        if let Some(handle) = handle {
            if handle.thread().id() != thread::current().id() {
                let _ = handle.join();
            }
        }
        self.inner.stop_polling();
        self.inner.listeners.lock().unwrap().clear();
        *self.inner.context.lock().unwrap() = default_context();
        *self.inner.info.lock().unwrap() = None;
        *self.inner.credentials.lock().unwrap() = Credentials::default();
        *self.inner.base_url.lock().unwrap() = String::new();
        if was_open {
            self.inner.emit(json!({ "type": "connection", "state": "disconnected" }));
        }
    }

    pub fn request(&self, path: &str, method: &str, body: Option<Value>) -> Result<Value, ClientError> {
        self.inner.raw_request(path, method, body, true)
    }

    pub fn fetch_batched(&self, input: BatchRequestInput) -> Result<Value, ClientError> {
        if !input.path.starts_with('/') || input.path.starts_with("//") {
            return Err(ClientError::Invalid(
                "Batch request path must be robot-relative".into(),
            ));
        }
        self.batcher.enqueue(input)
    }

    pub fn fetch_asset(
        &self,
        path: &str,
        headers: Option<HashMap<String, String>>,
    ) -> Result<FetchResponse, ClientError> {
        let base = self.inner.base_url();
        let url = if path.starts_with("http://") || path.starts_with("https://") {
            path.to_string()
        } else {
            format!("{base}{path}")
        };
        let same_origin = url
            .split_once("://")
            .and_then(|(scheme, rest)| {
                let authority = rest.split('/').next().unwrap_or("");
                let (base_scheme, base_rest) = base.split_once("://")?;
                Some(scheme.eq_ignore_ascii_case(base_scheme) && authority == base_rest.split('/').next().unwrap_or(""))
            })
            .unwrap_or(false);
        let mut request_headers = headers.unwrap_or_default();
        if same_origin {
            request_headers.extend(self.inner.auth_headers());
        }
        let response = self.inner.limiter.run(|| {
            let response = self.inner.fetch_response(
                &url,
                "GET",
                &request_headers,
                None,
                self.inner.options.request_timeout_ms,
            )?;
            if response.status == 401 {
                return Err(self.inner.unauthorized_error(&response));
            }
            Ok(response)
        })?;
        Ok(response)
    }

    pub fn subscribe(&self, topic: &str, handler: impl Fn(Value) + Send + Sync + 'static) -> Subscription {
        let id = self.inner.next_listener.fetch_add(1, Ordering::Relaxed);
        let handler: Handler = Arc::new(handler);
        let is_new = {
            let mut listeners = self.inner.listeners.lock().unwrap();
            let entries = listeners.entry(topic.to_string()).or_default();
            let is_new = entries.is_empty();
            entries.push((id, handler));
            is_new
        };
        if is_new {
            if self.inner.ws_open.load(Ordering::Relaxed) {
                self.inner.send_ws(json!({ "type": "subscribe", "topic": topic }));
            }
            if !self.inner.uses_websocket() && !self.inner.auth_paused.load(Ordering::Relaxed) {
                self.inner.ensure_polling();
                let inner = self.inner.clone();
                thread::spawn(move || inner.poll_once());
            }
            self.inner.after_subscriptions_changed();
        }
        Subscription {
            inner: self.inner.clone(),
            topic: topic.to_string(),
            id,
        }
    }

    pub fn publish(&self, topic: &str, payload: Option<Value>) -> Result<(), ClientError> {
        if self.inner.ws_open.load(Ordering::Relaxed) && self.inner.uses_websocket() {
            self.inner.send_ws(json!({
                "type": "publish",
                "topic": topic,
                "payload": payload.unwrap_or(Value::Null)
            }));
            return Ok(());
        }
        self.inner.raw_request(
            "/panels/v1/publish",
            "POST",
            Some(json!({ "topic": topic, "payload": payload.unwrap_or(Value::Null) })),
            true,
        )?;
        Ok(())
    }

    pub fn sync_client_context(&self, context: Value) {
        let mut next = json!({
            "latencyMode": context.get("latencyMode").and_then(|v| v.as_str()).unwrap_or("full"),
            "visibleWidgets": context.get("visibleWidgets").cloned().unwrap_or(json!([])),
            "activeTopics": context.get("activeTopics").cloned().unwrap_or(json!([])),
        });
        if let Some(overrides) = context.get("overrides") {
            if !overrides.is_null() {
                if let Some(object) = next.as_object_mut() {
                    object.insert("overrides".into(), overrides.clone());
                }
            }
        }
        *self.inner.context.lock().unwrap() = next.clone();
        if self.inner.ws_open.load(Ordering::Relaxed) && self.inner.uses_websocket() {
            self.inner.send_ws(json!({ "type": "client.context", "context": next }));
        }
        self.inner.reset_polling_context_sync();
    }

    pub fn on_event(&self, handler: impl Fn(Value) + Send + Sync + 'static) -> EventHandle {
        let id = self.inner.next_event.fetch_add(1, Ordering::Relaxed);
        self.inner
            .event_handlers
            .lock()
            .unwrap()
            .push((id, Arc::new(handler)));
        EventHandle {
            inner: self.inner.clone(),
            id,
        }
    }

    pub fn diagnostics(&self) -> Value {
        let active: Vec<String> = {
            let listeners = self.inner.listeners.lock().unwrap();
            listeners.keys().cloned().collect()
        };
        json!({
            "wsOpen": self.inner.ws_open.load(Ordering::Relaxed),
            "activeTopics": active,
            "context": self.inner.context.lock().unwrap().clone(),
            "limiterPeak": self.inner.limiter.peak_count(),
            "limiterMax": self.inner.limiter.max(),
            "pollingRequests": self.inner.polling_requests.load(Ordering::Relaxed),
            "batchRequests": self.inner.batch_requests.load(Ordering::Relaxed),
            "batchCalls": self.batcher.batch_calls(),
            "batchSubrequestCount": self.batcher.subrequest_count(),
        })
    }

    pub fn limiter(&self) -> Arc<ConcurrencyLimiter> {
        self.inner.limiter.clone()
    }
}

impl Default for PanelsClient {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for PanelsClient {
    fn drop(&mut self) {
        self.disconnect();
    }
}

pub use crate::batcher::request_key;

#[allow(dead_code)]
fn _use_percent_decode(input: &str) -> String {
    percent_decode(input)
}
