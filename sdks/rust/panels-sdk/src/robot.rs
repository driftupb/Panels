use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Write as IoWrite;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub type DynInfo = Box<dyn Fn() -> Value + Send + Sync>;
pub type DynManifest = Box<dyn Fn() -> Value + Send + Sync>;
pub type DynAssets = Box<dyn Fn() -> HashMap<String, Asset> + Send + Sync>;
pub type DynSettingsValues = Box<dyn Fn() -> Value + Send + Sync>;
pub type DynSettingsUpdate = Box<dyn Fn(Value, Value) -> Value + Send + Sync>;
pub type DynTopic = Box<dyn Fn() -> Value + Send + Sync>;
pub type WsSender = Arc<dyn Fn(String) + Send + Sync>;
pub type WsCloser = Arc<dyn Fn(u16, String) + Send + Sync>;

#[derive(Clone, Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub query: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn new(method: &str, target: &str) -> Self {
        let (path, query) = split_target(target);
        Self {
            method: method.to_uppercase(),
            path,
            query,
            headers: HashMap::new(),
            body: Vec::new(),
        }
    }

    pub fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.insert(name.to_lowercase(), value.to_string());
        self
    }

    pub fn body(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = body.into();
        self
    }

    pub fn json_body(mut self, value: &Value) -> Self {
        self.body = serde_json::to_vec(value).unwrap_or_default();
        self.headers
            .entry("content-type".into())
            .or_insert_with(|| "application/json".into());
        self
    }
}

fn split_target(target: &str) -> (String, String) {
    match target.split_once('?') {
        Some((path, query)) => (path.to_string(), query.to_string()),
        None => (target.to_string(), String::new()),
    }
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
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        out.insert(percent_decode(key), percent_decode(value));
    }
    out
}

#[derive(Clone, Debug, Default)]
pub struct Response {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn new(status: u16) -> Self {
        Self {
            status,
            headers: HashMap::new(),
            body: Vec::new(),
        }
    }

    pub fn json(status: u16, value: &Value) -> Self {
        let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
        let mut response = Self::new(status);
        response
            .headers
            .insert("content-type".into(), "application/json; charset=utf-8".into());
        response
            .headers
            .insert("content-length".into(), body.len().to_string());
        response.body = body;
        response
    }

    pub fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.insert(name.to_lowercase(), value.to_string());
        self
    }

    pub fn body_text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn body_json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

pub enum RouteResponse {
    Empty(u16),
    Json { status: u16, body: Value },
    Bytes {
        status: u16,
        content_type: String,
        body: Vec<u8>,
        headers: Vec<(String, String)>,
    },
    Raw(Response),
}

impl RouteResponse {
    pub fn ok_json(body: Value) -> Self {
        RouteResponse::Json { status: 200, body }
    }

    pub fn json(status: u16, body: Value) -> Self {
        RouteResponse::Json { status, body }
    }

    pub fn error(status: u16, message: &str) -> Self {
        RouteResponse::Json {
            status,
            body: json!({ "error": message }),
        }
    }
}

pub struct RouteContext<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub query: &'a str,
    pub headers: &'a HashMap<String, String>,
    pub body: &'a Value,
    pub text: &'a str,
    pub robot: &'a PanelsRobot,
}

pub struct Route {
    pub path: String,
    /// Empty means any method.
    pub methods: Vec<String>,
    pub public: bool,
    pub handler: Box<dyn Fn(&RouteContext<'_>) -> RouteResponse + Send + Sync>,
}

impl Route {
    pub fn new<F>(path: &str, methods: &[&str], handler: F) -> Self
    where
        F: Fn(&RouteContext<'_>) -> RouteResponse + Send + Sync + 'static,
    {
        Self {
            path: path.to_string(),
            methods: methods.iter().map(|m| m.to_uppercase()).collect(),
            public: false,
            handler: Box::new(handler),
        }
    }

    pub fn public(mut self) -> Self {
        self.public = true;
        self
    }

    fn matches(&self, method: &str, path: &str) -> bool {
        if !self.methods.is_empty() && !self.methods.iter().any(|m| m == method) {
            return false;
        }
        if let Some(prefix) = self.path.strip_suffix('*') {
            path.starts_with(prefix)
        } else {
            self.path == path
        }
    }
}

pub type StaticRoute = Route;

#[derive(Clone, Debug)]
pub struct Asset {
    pub content: Vec<u8>,
    pub content_type: String,
    pub etag: Option<String>,
    pub sha256: Option<String>,
    pub headers: Vec<(String, String)>,
}

impl Asset {
    pub fn bytes(content: impl Into<Vec<u8>>, content_type: &str) -> Self {
        Self {
            content: content.into(),
            content_type: content_type.to_string(),
            etag: None,
            sha256: None,
            headers: Vec::new(),
        }
    }

    pub fn text(content: &str, content_type: &str) -> Self {
        Self::bytes(content.as_bytes().to_vec(), content_type)
    }

    pub fn with_sha256(mut self, sha256: &str) -> Self {
        self.sha256 = Some(sha256.to_string());
        self
    }

    pub fn with_etag(mut self, etag: &str) -> Self {
        self.etag = Some(etag.to_string());
        self
    }

    pub fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_string(), value.to_string()));
        self
    }
}

#[derive(Clone, Debug)]
pub struct AuthConfig {
    pub mode: String,
    pub key: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub token_ttl_ms: u64,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            mode: "none".into(),
            key: None,
            username: None,
            password: None,
            token_ttl_ms: 60 * 60 * 1000,
        }
    }
}

impl AuthConfig {
    pub fn none() -> Self {
        Self::default()
    }

    pub fn key(key: &str) -> Self {
        Self {
            mode: "key".into(),
            key: Some(key.to_string()),
            ..Self::default()
        }
    }

    pub fn account(username: &str, password: &str) -> Self {
        Self {
            mode: "account".into(),
            username: Some(username.to_string()),
            password: Some(password.to_string()),
            ..Self::default()
        }
    }
}

pub struct PanelsRobotConfig {
    pub info: DynInfo,
    pub manifest: DynManifest,
    pub assets: Option<DynAssets>,
    pub settings_values: Option<DynSettingsValues>,
    pub settings_update: Option<DynSettingsUpdate>,
    pub settings_keys: Option<Vec<String>>,
    pub on_settings_change: Option<Box<dyn Fn(&Value, &Value) + Send + Sync>>,
    pub auth: AuthConfig,
    pub routes: Vec<Route>,
    pub topics: HashMap<String, DynTopic>,
    pub on_publish: Option<Box<dyn Fn(&str, &Value, &str) + Send + Sync>>,
    pub on_context: Option<Box<dyn Fn(&Value, u64) + Send + Sync>>,
    pub ws_interval_base_ms: Option<HashMap<String, u64>>,
}

impl PanelsRobotConfig {
    pub fn new<FI, FM>(info: FI, manifest: FM) -> Self
    where
        FI: Fn() -> Value + Send + Sync + 'static,
        FM: Fn() -> Value + Send + Sync + 'static,
    {
        Self {
            info: Box::new(info),
            manifest: Box::new(manifest),
            assets: None,
            settings_values: None,
            settings_update: None,
            settings_keys: None,
            on_settings_change: None,
            auth: AuthConfig::default(),
            routes: Vec::new(),
            topics: HashMap::new(),
            on_publish: None,
            on_context: None,
            ws_interval_base_ms: None,
        }
    }
}

#[derive(Default)]
struct Stats {
    started_at: u64,
    request_counts: HashMap<String, u64>,
    total_requests: u64,
    asset_downloads: u64,
    asset_not_modified: u64,
    batch_calls: u64,
    batch_subrequest_count: u64,
    batch_attempts: u64,
    batch_paths: Vec<Vec<Option<String>>>,
    auth_failures: u64,
    logins: u64,
    ws_connections: u64,
    context_updates: u64,
    events_sent: u64,
    publishes: u64,
    settings_updates: u64,
    context_history: Vec<Value>,
    last_publish: Option<Value>,
    asset_content_hash: HashMap<String, String>,
}

struct WsSession {
    sender: WsSender,
    closer: WsCloser,
    authenticated: bool,
    topics: HashSet<String>,
    context: Value,
    context_received: bool,
    last_sent: HashMap<String, u64>,
}

pub struct PanelsRobot {
    config: PanelsRobotConfig,
    stats: Mutex<Stats>,
    setting_values: Mutex<Option<Value>>,
    tokens: Mutex<HashMap<String, u64>>,
    sessions: Mutex<HashMap<u64, WsSession>>,
    next_session_id: AtomicU64,
    asset_version_override: Mutex<Option<String>>,
    token_counter: AtomicU64,
}

fn default_context() -> Value {
    json!({
        "latencyMode": "full",
        "visibleWidgets": [],
        "activeTopics": []
    })
}

impl PanelsRobot {
    pub fn new(config: PanelsRobotConfig) -> Self {
        let mut stats = Stats::default();
        stats.started_at = now_ms();
        Self {
            config,
            stats: Mutex::new(stats),
            setting_values: Mutex::new(None),
            tokens: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            next_session_id: AtomicU64::new(1),
            asset_version_override: Mutex::new(None),
            token_counter: AtomicU64::new(1),
        }
    }

    // -- info / manifest / settings ------------------------------------------------

    pub fn get_info(&self) -> Value {
        let mut info = (self.config.info)();
        if let Some(version) = self.asset_version_override.lock().unwrap().clone() {
            if let Some(object) = info.as_object_mut() {
                object.insert("assetsVersion".into(), Value::String(version));
            }
        }
        let mode = self.auth_mode();
        if let Some(object) = info.as_object_mut() {
            if let Some(auth) = object.get_mut("auth").and_then(|v| v.as_object_mut()) {
                if auth.get("mode").and_then(|v| v.as_str()) != Some(mode.as_str()) {
                    auth.insert("mode".into(), Value::String(mode));
                }
            }
        }
        info
    }

    pub fn get_manifest(&self) -> Value {
        let mut manifest = (self.config.manifest)();
        if let Some(version) = self.asset_version_override.lock().unwrap().clone() {
            if let Some(object) = manifest.as_object_mut() {
                object.insert("assetsVersion".into(), Value::String(version));
            }
        }
        manifest
    }

    pub fn get_settings(&self) -> Value {
        if let Some(override_values) = self.setting_values.lock().unwrap().clone() {
            return override_values;
        }
        match &self.config.settings_values {
            Some(provider) => provider(),
            None => json!({}),
        }
    }

    fn setting_keys(&self) -> HashSet<String> {
        if let Some(keys) = &self.config.settings_keys {
            return keys.iter().cloned().collect();
        }
        let manifest = self.get_manifest();
        let mut keys = HashSet::new();
        if let Some(sections) = manifest
            .pointer("/settingsSchema/sections")
            .and_then(|v| v.as_array())
        {
            for section in sections {
                if let Some(fields) = section.get("fields").and_then(|v| v.as_array()) {
                    for field in fields {
                        if let Some(key) = field.get("key").and_then(|v| v.as_str()) {
                            keys.insert(key.to_string());
                        }
                    }
                }
            }
        }
        if keys.is_empty() {
            if let Some(object) = self.get_settings().as_object() {
                keys.extend(object.keys().cloned());
            }
        }
        keys
    }

    pub fn update_settings(&self, patch: Value, _source: &str) -> Value {
        let current = self.get_settings();
        let next = if let Some(update) = &self.config.settings_update {
            update(patch.clone(), current.clone())
        } else {
            let allowed = self.setting_keys();
            let mut next = current.as_object().cloned().unwrap_or_default();
            if let Some(patch_object) = patch.as_object() {
                for (key, value) in patch_object {
                    if allowed.contains(key) {
                        next.insert(key.clone(), value.clone());
                    }
                }
            }
            Value::Object(next)
        };
        let changed = current != next;
        *self.setting_values.lock().unwrap() = Some(next.clone());
        if changed {
            self.stats.lock().unwrap().settings_updates += 1;
            if let Some(hook) = &self.config.on_settings_change {
                hook(&next, &patch);
            }
            self.broadcast(&json!({ "type": "settings.changed", "settings": next }));
        }
        next
    }

    // -- stats / auth --------------------------------------------------------------

    pub fn reset_stats(&self) {
        let mut stats = self.stats.lock().unwrap();
        let started = stats.started_at;
        *stats = Stats::default();
        stats.started_at = started;
    }

    pub fn stats_snapshot(&self) -> Value {
        let stats_json = {
            let stats = self.stats.lock().unwrap();
            json!({
                "startedAt": stats.started_at,
                "uptimeMs": now_ms().saturating_sub(stats.started_at),
                "requestCounts": stats.request_counts,
                "totalRequests": stats.total_requests,
                "assetDownloads": stats.asset_downloads,
                "assetNotModified": stats.asset_not_modified,
                "batchCalls": stats.batch_calls,
                "batchSubrequestCount": stats.batch_subrequest_count,
                "batchAttempts": stats.batch_attempts,
                "batchPaths": stats.batch_paths,
                "authFailures": stats.auth_failures,
                "logins": stats.logins,
                "wsConnections": stats.ws_connections,
                "contextUpdates": stats.context_updates,
                "contextHistory": stats.context_history,
                "eventsSent": stats.events_sent,
                "publishes": stats.publishes,
                "settingsUpdates": stats.settings_updates,
                "lastPublish": stats.last_publish,
                "assetContentHash": stats.asset_content_hash,
            })
        };
        let (open, subscriptions, active_topics, contexts) = {
            let sessions = self.sessions.lock().unwrap();
            let mut active = HashSet::new();
            let mut contexts = Vec::new();
            let mut subscriptions = 0usize;
            for session in sessions.values() {
                subscriptions += session.topics.len();
                contexts.push(session.context.clone());
                active.extend(session.topics.iter().cloned());
            }
            (
                sessions.len(),
                subscriptions,
                active.into_iter().collect::<Vec<_>>(),
                contexts,
            )
        };
        let mut snapshot = stats_json;
        if let Some(object) = snapshot.as_object_mut() {
            object.insert("wsClientsOpen".into(), json!(open));
            object.insert("subscriptions".into(), json!(subscriptions));
            object.insert("activeTopics".into(), json!(active_topics));
            object.insert("clientContexts".into(), json!(contexts));
            object.insert("settings".into(), self.get_settings());
        }
        snapshot
    }

    pub fn expire_tokens(&self) {
        self.tokens.lock().unwrap().clear();
    }

    pub fn set_assets_version(&self, version: Option<&str>) {
        *self.asset_version_override.lock().unwrap() = version.map(|v| v.to_string());
    }

    fn auth_mode(&self) -> String {
        if !self.config.auth.mode.is_empty() && self.config.auth.mode != "none" {
            return self.config.auth.mode.clone();
        }
        let info = (self.config.info)();
        if self.config.auth.mode == "none" {
            // If the info says key/account but AuthConfig was left at default,
            // prefer the advertised mode unless credentials were configured.
            let advertised = info
                .pointer("/auth/mode")
                .and_then(|v| v.as_str())
                .unwrap_or("none");
            if self.config.auth.key.is_none()
                && self.config.auth.username.is_none()
                && self.config.auth.mode == "none"
            {
                return advertised.to_string();
            }
        }
        self.config.auth.mode.clone()
    }

    fn bearer(headers: &HashMap<String, String>) -> String {
        let header = headers
            .get("authorization")
            .map(|s| s.as_str())
            .unwrap_or("");
        let mut parts = header.splitn(2, char::is_whitespace);
        let scheme = parts.next().unwrap_or("");
        let token = parts.next().unwrap_or("").trim();
        if scheme.eq_ignore_ascii_case("bearer") {
            token.to_string()
        } else {
            String::new()
        }
    }

    fn is_valid_key(&self, key: &str) -> bool {
        self.config
            .auth
            .key
            .as_deref()
            .map(|expected| !expected.is_empty() && expected == key)
            .unwrap_or(false)
    }

    fn is_valid_token(&self, token: &str) -> bool {
        if token.is_empty() {
            return false;
        }
        self.tokens
            .lock()
            .unwrap()
            .get(token)
            .map(|expires| *expires > now_ms())
            .unwrap_or(false)
    }

    fn is_authorized(&self, headers: &HashMap<String, String>) -> bool {
        let mode = self.auth_mode();
        if mode == "none" {
            return true;
        }
        let bearer = Self::bearer(headers);
        if bearer.is_empty() {
            return false;
        }
        match mode.as_str() {
            "key" => self.is_valid_key(&bearer),
            "account" => self.is_valid_token(&bearer),
            _ => false,
        }
    }

    fn handle_login(&self, body: &Value) -> (u16, Value) {
        if self.auth_mode() != "account" {
            return (404, json!({ "error": "account auth is disabled" }));
        }
        let username = body.get("username").and_then(|v| v.as_str()).unwrap_or("");
        let password = body.get("password").and_then(|v| v.as_str()).unwrap_or("");
        let ok = self
            .config
            .auth
            .username
            .as_deref()
            .map(|u| u == username)
            .unwrap_or(false)
            && self
                .config
                .auth
                .password
                .as_deref()
                .map(|p| p == password)
                .unwrap_or(false);
        if !ok {
            self.stats.lock().unwrap().auth_failures += 1;
            return (401, json!({ "error": "invalid credentials" }));
        }
        let counter = self.token_counter.fetch_add(1, Ordering::Relaxed);
        let seed = format!("{}-{}-{}", now_ms(), counter, self.tokens.lock().unwrap().len());
        let digest = Sha256::digest(seed.as_bytes());
        let token = hex::encode(&digest[..18]);
        let expires = now_ms() + self.config.auth.token_ttl_ms;
        self.tokens.lock().unwrap().insert(token.clone(), expires);
        self.stats.lock().unwrap().logins += 1;
        (200, json!({ "token": token, "expiresAt": expires }))
    }

    // -- assets --------------------------------------------------------------------

    fn current_assets(&self) -> HashMap<String, Asset> {
        let mut out = HashMap::new();
        if let Some(provider) = &self.config.assets {
            let mut hashes = HashMap::new();
            for (name, mut asset) in provider() {
                let hash = asset
                    .sha256
                    .clone()
                    .unwrap_or_else(|| hex::encode(Sha256::digest(&asset.content)));
                hashes.insert(name.clone(), hash.clone());
                asset.sha256 = Some(hash);
                out.insert(name, asset);
            }
            let mut stats = self.stats.lock().unwrap();
            stats.asset_content_hash.extend(hashes);
        }
        out
    }

    fn serve_asset(&self, name: &str, headers: &HashMap<String, String>) -> Response {
        if name.is_empty() || name.contains("..") || name.contains('/') || name.contains('\\') {
            return Response::json(400, &json!({ "error": "bad asset path" }));
        }
        let assets = self.current_assets();
        let asset = match assets.get(name) {
            Some(asset) => asset,
            None => return Response::json(404, &json!({ "error": "asset not found" })),
        };
        let etag = asset
            .etag
            .clone()
            .unwrap_or_else(|| format!("\"{}\"", asset.sha256.clone().unwrap_or_default()));
        let mut response_headers = HashMap::new();
        response_headers.insert("content-type".into(), asset.content_type.clone());
        response_headers.insert("etag".into(), etag.clone());
        response_headers.insert("cache-control".into(), "no-cache".into());
        response_headers.insert("vary".into(), "Accept-Encoding".into());
        for (key, value) in &asset.headers {
            response_headers.insert(key.to_lowercase(), value.clone());
        }
        if headers.get("if-none-match").map(|v| v.as_str()) == Some(etag.as_str()) {
            self.stats.lock().unwrap().asset_not_modified += 1;
            return Response {
                status: 304,
                headers: response_headers,
                body: Vec::new(),
            };
        }
        let accept = headers
            .get("accept-encoding")
            .map(|s| s.as_str())
            .unwrap_or("");
        let mut body = asset.content.clone();
        if accept.contains("gzip") {
            let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            if encoder.write_all(&asset.content).is_ok() {
                if let Ok(compressed) = encoder.finish() {
                    body = compressed;
                    response_headers.insert("content-encoding".into(), "gzip".into());
                }
            }
        }
        response_headers.insert("content-length".into(), body.len().to_string());
        self.stats.lock().unwrap().asset_downloads += 1;
        Response {
            status: 200,
            headers: response_headers,
            body,
        }
    }

    // -- routing -------------------------------------------------------------------

    fn find_route(&self, method: &str, path: &str, public_only: Option<bool>) -> Option<&Route> {
        let candidates = || {
            self.config.routes.iter().filter(move |route| {
                public_only
                    .map(|wanted| route.public == wanted)
                    .unwrap_or(true)
            })
        };
        for route in candidates() {
            if !route.path.ends_with('*') && route.matches(method, path) {
                return Some(route);
            }
        }
        for route in candidates() {
            if route.path.ends_with('*') && route.matches(method, path) {
                return Some(route);
            }
        }
        None
    }

    fn invoke_route(&self, route: &Route, ctx: &RouteContext<'_>) -> Response {
        match (route.handler)(ctx) {
            RouteResponse::Empty(status) => Response::new(status),
            RouteResponse::Json { status, body } => Response::json(status, &body),
            RouteResponse::Bytes {
                status,
                content_type,
                body,
                headers,
            } => {
                let mut response = Response::new(status);
                response
                    .headers
                    .insert("content-type".into(), content_type);
                response
                    .headers
                    .insert("content-length".into(), body.len().to_string());
                for (key, value) in headers {
                    response.headers.insert(key.to_lowercase(), value);
                }
                response.body = body;
                response
            }
            RouteResponse::Raw(response) => response,
        }
    }

    fn poll(&self, query: &str) -> Value {
        let params = parse_query(query);
        let topics = params
            .get("topics")
            .map(|s| s.as_str())
            .unwrap_or("")
            .split(',')
            .map(|t| t.trim())
            .filter(|t| !t.is_empty());
        let mut values = Map::new();
        for topic in topics {
            if let Some(provider) = self.config.topics.get(topic) {
                values.insert(topic.to_string(), provider());
            }
        }
        json!({ "values": values })
    }

    fn dispatch_subrequest(&self, sub: &Value) -> Value {
        let Some(object) = sub.as_object() else {
            return json!({ "status": 400, "error": "invalid batch request" });
        };
        let Some(path_full) = object.get("path").and_then(|v| v.as_str()) else {
            return json!({ "status": 400, "error": "invalid batch request" });
        };
        if !path_full.starts_with('/') || path_full.starts_with("//") {
            return json!({ "status": 400, "error": "invalid batch path" });
        }
        let method = object
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("GET")
            .to_uppercase();
        let (path, query) = split_target(path_full);
        let body = object.get("body").cloned().unwrap_or(Value::Null);
        let text = body.to_string();
        match path.as_str() {
            "/panels/v1/settings" => match method.as_str() {
                "PATCH" => {
                    if !body.is_object() {
                        return json!({ "status": 400, "error": "invalid body" });
                    }
                    json!({ "status": 200, "body": self.update_settings(body, "batch") })
                }
                "GET" => json!({ "status": 200, "body": self.get_settings() }),
                _ => json!({ "status": 405, "error": "method not allowed" }),
            },
            "/panels/v1/manifest" if method == "GET" => {
                json!({ "status": 200, "body": self.get_manifest() })
            }
            "/panels/v1/poll" if method == "GET" => {
                json!({ "status": 200, "body": self.poll(&query) })
            }
            _ => {
                if let Some(route) = self.find_route(&method, &path, None) {
                    let headers = HashMap::new();
                    let ctx = RouteContext {
                        method: &method,
                        path: &path,
                        query: &query,
                        headers: &headers,
                        body: &body,
                        text: &text,
                        robot: self,
                    };
                    let response = self.invoke_route(route, &ctx);
                    if (200..400).contains(&response.status) {
                        let mut out = Map::new();
                        out.insert("status".into(), json!(response.status));
                        if !response.body.is_empty() {
                            out.insert("body".into(), response.body_json());
                        }
                        return Value::Object(out);
                    }
                    let payload = response.body_json();
                    let error = payload
                        .get("error")
                        .and_then(|v| v.as_str())
                        .unwrap_or("request failed");
                    let mut out = Map::new();
                    out.insert("status".into(), json!(response.status));
                    out.insert("error".into(), Value::String(error.to_string()));
                    if !response.body.is_empty() {
                        out.insert("body".into(), payload);
                    }
                    return Value::Object(out);
                }
                json!({ "status": 404, "error": format!("batch target not found: {path}") })
            }
        }
    }

    fn dispatch(&self, request: &Request, body: &Value, text: &str) -> Response {
        let method = request.method.as_str();
        let path = request.path.as_str();
        let headers = &request.headers;

        if path == "/panels/v1/info" && method == "GET" {
            return Response::json(200, &self.get_info());
        }

        let route_ctx = RouteContext {
            method,
            path,
            query: &request.query,
            headers,
            body,
            text,
            robot: self,
        };
        if let Some(route) = self.find_route(method, path, Some(true)) {
            return self.invoke_route(route, &route_ctx);
        }

        if path == "/panels/v1/auth/login" && method == "POST" {
            let (status, payload) = self.handle_login(body);
            return Response::json(status, &payload);
        }

        if let Some(name) = path.strip_prefix("/panels/v1/assets/") {
            if method == "GET" {
                if !self.is_authorized(headers) {
                    self.stats.lock().unwrap().auth_failures += 1;
                    return Response::json(401, &json!({ "error": "unauthorized" }));
                }
                return self.serve_asset(&percent_decode(name), headers);
            }
        }

        if !self.is_authorized(headers) {
            self.stats.lock().unwrap().auth_failures += 1;
            return Response::json(401, &json!({ "error": "unauthorized" }));
        }

        if path == "/panels/v1/manifest" && method == "GET" {
            return Response::json(200, &self.get_manifest());
        }

        if path == "/panels/v1/settings" {
            match method {
                "GET" => return Response::json(200, &self.get_settings()),
                "PATCH" => {
                    if !body.is_object() {
                        return Response::json(400, &json!({ "error": "invalid body" }));
                    }
                    return Response::json(200, &self.update_settings(body.clone(), "http"));
                }
                _ => return Response::json(405, &json!({ "error": "method not allowed" })),
            }
        }

        if path == "/panels/v1/batch" {
            self.stats.lock().unwrap().batch_attempts += 1;
            let batch_enabled = self
                .get_info()
                .pointer("/capabilities/batch")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if !batch_enabled {
                return Response::json(
                    405,
                    &json!({ "error": "batching disabled on this robot" }),
                );
            }
            if method != "POST" {
                return Response::json(405, &json!({ "error": "method not allowed" }));
            }
            let Some(items) = body.as_array() else {
                return Response::json(400, &json!({ "error": "batch body must be an array" }));
            };
            {
                let mut stats = self.stats.lock().unwrap();
                stats.batch_calls += 1;
                stats.batch_subrequest_count += items.len() as u64;
                stats.batch_paths.push(
                    items
                        .iter()
                        .map(|item| {
                            item.get("path")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string())
                        })
                        .collect(),
                );
                if stats.batch_paths.len() > 100 {
                    stats.batch_paths.remove(0);
                }
            }
            let mut responses = Vec::new();
            for (index, sub) in items.iter().enumerate() {
                let mut result = self.dispatch_subrequest(sub);
                let fallback_id = format!("s{index}");
                let id = sub
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or(fallback_id);
                if let Some(object) = result.take().as_object_mut() {
                    let mut with_id = Map::new();
                    with_id.insert("id".into(), Value::String(id));
                    for (key, value) in object.clone() {
                        with_id.insert(key, value);
                    }
                    result = Value::Object(with_id);
                }
                responses.push(result);
            }
            return Response::json(200, &Value::Array(responses));
        }

        if path == "/panels/v1/publish" && method == "POST" {
            let topic = body.get("topic").and_then(|v| v.as_str());
            let Some(topic) = topic else {
                return Response::json(400, &json!({ "error": "topic required" }));
            };
            let payload = body.get("payload").cloned().unwrap_or(Value::Null);
            self.publish(topic, &payload, "http");
            return Response::json(200, &json!({ "ok": true }));
        }

        if path == "/panels/v1/poll" && method == "GET" {
            return Response::json(200, &self.poll(&request.query));
        }

        if let Some(route) = self.find_route(method, path, Some(false)) {
            return self.invoke_route(route, &route_ctx);
        }

        Response::json(404, &json!({ "error": "not found" }))
    }

    fn with_cors(&self, mut response: Response, headers: &HashMap<String, String>) -> Response {
        let origin = headers
            .get("origin")
            .cloned()
            .unwrap_or_else(|| "*".to_string());
        response
            .headers
            .insert("access-control-allow-origin".into(), origin);
        response.headers.insert(
            "access-control-allow-headers".into(),
            "authorization, content-type, accept, if-none-match".into(),
        );
        response.headers.insert(
            "access-control-allow-methods".into(),
            "GET,POST,PATCH,PUT,DELETE,OPTIONS".into(),
        );
        response.headers.insert(
            "access-control-expose-headers".into(),
            "etag,content-encoding,content-type".into(),
        );
        response
    }

    pub fn handle(&self, mut request: Request) -> Response {
        request.method = request.method.to_uppercase();
        request
            .headers
            .iter_mut()
            .for_each(|(_, value)| *value = value.trim().to_string());
        let mut normalized_headers = HashMap::new();
        for (key, value) in &request.headers {
            normalized_headers.insert(key.to_lowercase(), value.clone());
        }
        request.headers = normalized_headers;

        if request.method == "OPTIONS" {
            return self.with_cors(Response::new(204), &request.headers);
        }
        {
            let mut stats = self.stats.lock().unwrap();
            stats.total_requests += 1;
            *stats.request_counts.entry(request.path.clone()).or_insert(0) += 1;
        }
        let text = String::from_utf8_lossy(&request.body).into_owned();
        let body: Value = if text.is_empty() {
            json!({})
        } else {
            serde_json::from_str(&text).unwrap_or(Value::Null)
        };
        let response = self.dispatch(&request, &body, &text);
        self.with_cors(response, &request.headers)
    }

    // -- publish / websocket -------------------------------------------------------

    pub fn publish(&self, topic: &str, payload: &Value, source: &str) {
        {
            let mut stats = self.stats.lock().unwrap();
            stats.publishes += 1;
            stats.last_publish = Some(json!({
                "topic": topic,
                "payload": payload,
                "ts": now_ms(),
            }));
        }
        if let Some(hook) = &self.config.on_publish {
            hook(topic, payload, source);
        }
        self.emit_event(topic, payload, false);
    }

    pub fn ws_enabled(&self) -> bool {
        self.get_info()
            .pointer("/capabilities/ws")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    }

    pub fn attach_ws(&self, sender: WsSender, closer: WsCloser) -> u64 {
        let id = self.next_session_id.fetch_add(1, Ordering::Relaxed);
        let authenticated = self.auth_mode() == "none";
        let session = WsSession {
            sender,
            closer,
            authenticated,
            topics: HashSet::new(),
            context: default_context(),
            context_received: false,
            last_sent: HashMap::new(),
        };
        self.sessions.lock().unwrap().insert(id, session);
        self.stats.lock().unwrap().ws_connections += 1;
        id
    }

    pub fn detach_ws(&self, id: u64) {
        self.sessions.lock().unwrap().remove(&id);
    }

    fn send_frame_to(&self, id: u64, frame: &Value) {
        let sender = self
            .sessions
            .lock()
            .unwrap()
            .get(&id)
            .map(|session| session.sender.clone());
        if let Some(sender) = sender {
            if let Ok(text) = serde_json::to_string(frame) {
                sender(text);
                self.stats.lock().unwrap().events_sent += 1;
            }
        }
    }

    fn close_unauthorized(&self, id: u64) {
        self.stats.lock().unwrap().auth_failures += 1;
        self.send_frame_to(id, &json!({ "type": "error", "message": "unauthorized" }));
        let closer = self
            .sessions
            .lock()
            .unwrap()
            .get(&id)
            .map(|session| session.closer.clone());
        if let Some(closer) = closer {
            closer(4401, "unauthorized".into());
        }
        self.detach_ws(id);
    }

    fn ws_credential_valid(&self, frame: &Value) -> bool {
        match self.auth_mode().as_str() {
            "none" => true,
            "key" => frame
                .get("key")
                .and_then(|v| v.as_str())
                .map(|key| self.is_valid_key(key))
                .unwrap_or(false),
            "account" => frame
                .get("token")
                .and_then(|v| v.as_str())
                .map(|token| self.is_valid_token(token))
                .unwrap_or(false),
            _ => false,
        }
    }

    pub fn process_ws_text(&self, id: u64, text: &str) {
        let frame: Value = match serde_json::from_str(text) {
            Ok(frame) => frame,
            Err(_) => {
                self.send_frame_to(id, &json!({ "type": "error", "message": "invalid JSON frame" }));
                return;
            }
        };
        let Some(ftype) = frame.get("type").and_then(|v| v.as_str()) else {
            return;
        };
        if ftype == "auth" {
            if !self.ws_credential_valid(&frame) {
                self.close_unauthorized(id);
                return;
            }
            if let Some(session) = self.sessions.lock().unwrap().get_mut(&id) {
                session.authenticated = true;
            }
            return;
        }
        let authenticated = self
            .sessions
            .lock()
            .unwrap()
            .get(&id)
            .map(|s| s.authenticated)
            .unwrap_or(false);
        if !authenticated {
            self.close_unauthorized(id);
            return;
        }
        match ftype {
            "subscribe" | "unsubscribe" => {
                let Some(topic) = frame.get("topic").and_then(|v| v.as_str()) else {
                    return;
                };
                if let Some(session) = self.sessions.lock().unwrap().get_mut(&id) {
                    if ftype == "subscribe" {
                        session.topics.insert(topic.to_string());
                    } else {
                        session.topics.remove(topic);
                    }
                }
                let reply_type = if ftype == "subscribe" { "subscribed" } else { "unsubscribed" };
                self.send_frame_to(id, &json!({ "type": reply_type, "topic": topic }));
            }
            "publish" => {
                let Some(topic) = frame.get("topic").and_then(|v| v.as_str()) else {
                    return;
                };
                let payload = frame.get("payload").cloned().unwrap_or(Value::Null);
                self.publish(topic, &payload, "ws");
            }
            "client.context" => {
                let Some(context_in) = frame.get("context").and_then(|v| v.as_object()) else {
                    return;
                };
                let latency = context_in
                    .get("latencyMode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("full");
                if !["full", "balanced", "low-bandwidth", "minimal"].contains(&latency) {
                    return;
                }
                let visible: Vec<Value> = context_in
                    .get("visibleWidgets")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if visible.iter().any(|v| !v.is_string()) {
                    return;
                }
                let active: Vec<Value> = context_in
                    .get("activeTopics")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                if active.iter().any(|v| !v.is_string()) {
                    return;
                }
                let mut context = Map::new();
                context.insert("latencyMode".into(), Value::String(latency.to_string()));
                if let Some(overrides) = context_in.get("overrides") {
                    context.insert("overrides".into(), overrides.clone());
                }
                context.insert("visibleWidgets".into(), Value::Array(visible));
                context.insert("activeTopics".into(), Value::Array(active));
                let context = Value::Object(context);
                if let Some(session) = self.sessions.lock().unwrap().get_mut(&id) {
                    session.context = context.clone();
                    session.context_received = true;
                }
                {
                    let mut stats = self.stats.lock().unwrap();
                    stats.context_updates += 1;
                    stats.context_history.push(context.clone());
                    if stats.context_history.len() > 100 {
                        stats.context_history.remove(0);
                    }
                }
                if let Some(hook) = &self.config.on_context {
                    hook(&context, id);
                }
            }
            "auth" => {}
            _ => {}
        }
    }

    fn client_interval_ms(&self, session: &WsSession, info: &Value) -> u64 {
        let latency = session
            .context
            .get("latencyMode")
            .and_then(|v| v.as_str())
            .unwrap_or("full");
        let base = match &self.config.ws_interval_base_ms {
            Some(map) => map.get(latency).copied().unwrap_or(100),
            None => match latency {
                "balanced" => 250,
                "low-bandwidth" => 1000,
                "minimal" => 2500,
                _ => 100,
            },
        };
        let robot_max = info
            .pointer("/limits/maxTelemetryHz")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        let override_hz = session
            .context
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

    pub fn emit_event(&self, topic: &str, payload: &Value, throttle: bool) {
        let info = self.get_info();
        let now = now_ms();
        let mut outgoing: Vec<(WsSender, Value)> = Vec::new();
        {
            let mut sessions = self.sessions.lock().unwrap();
            for session in sessions.values_mut() {
                if !session.authenticated || !session.topics.contains(topic) {
                    continue;
                }
                if session.context_received {
                    let active = session
                        .context
                        .get("activeTopics")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().any(|v| v.as_str() == Some(topic)))
                        .unwrap_or(false);
                    if !active {
                        continue;
                    }
                }
                if throttle {
                    let interval = self.client_interval_ms(session, &info);
                    let last = session.last_sent.get(topic).copied().unwrap_or(0);
                    if now.saturating_sub(last) < interval {
                        continue;
                    }
                    session.last_sent.insert(topic.to_string(), now);
                }
                outgoing.push((
                    session.sender.clone(),
                    json!({ "type": "event", "topic": topic, "payload": payload, "ts": now }),
                ));
            }
        }
        for (sender, frame) in outgoing {
            if let Ok(text) = serde_json::to_string(&frame) {
                sender(text);
                self.stats.lock().unwrap().events_sent += 1;
            }
        }
    }

    pub fn broadcast(&self, frame: &Value) {
        let senders: Vec<WsSender> = {
            let sessions = self.sessions.lock().unwrap();
            sessions
                .values()
                .filter(|session| session.authenticated)
                .map(|session| session.sender.clone())
                .collect()
        };
        if let Ok(text) = serde_json::to_string(frame) {
            for sender in senders {
                sender(text.clone());
                self.stats.lock().unwrap().events_sent += 1;
            }
        }
    }

    pub fn notify(&self, message: &str, level: &str) {
        self.broadcast(&json!({ "type": "notification", "message": message, "level": level }));
    }

    pub fn broadcast_assets_changed(&self, assets_version: &str, override_version: bool) {
        if override_version {
            self.set_assets_version(Some(assets_version));
        }
        self.broadcast(&json!({ "type": "assets.changed", "assetsVersion": assets_version }));
    }
}
