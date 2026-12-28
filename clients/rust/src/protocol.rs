//! Shared protocol validation and UDP beacon parsing (no network dependencies).

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PANELS_API_VERSION: u32 = 1;
pub const DEFAULT_TTL_MS: u64 = 2500;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct BeaconCapabilities {
    #[serde(default = "default_true")]
    pub ws: bool,
    #[serde(default = "default_true")]
    pub batch: bool,
    #[serde(default = "default_true")]
    pub settings: bool,
    #[serde(default, rename = "declarativeOnly")]
    pub declarative_only: bool,
}

impl Default for BeaconCapabilities {
    fn default() -> Self {
        Self {
            ws: true,
            batch: true,
            settings: true,
            declarative_only: false,
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct BeaconLimits {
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

impl Default for BeaconLimits {
    fn default() -> Self {
        Self {
            max_concurrent_requests: default_max_concurrent(),
            max_telemetry_hz: default_max_telemetry_hz(),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ParsedBeacon {
    pub id: String,
    pub name: String,
    pub address: String,
    pub transport: String,
    pub assets_version: String,
    pub auth_mode: String,
    pub icon: Option<String>,
    pub description: Option<String>,
    pub capabilities: BeaconCapabilities,
    pub limits: BeaconLimits,
    pub ttl_ms: u64,
    pub protocol_version: u32,
}

#[derive(Debug, Deserialize)]
struct BeaconAuth {
    #[serde(default)]
    mode: Option<String>,
}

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
    capabilities: Option<BeaconCapabilities>,
    #[serde(default)]
    limits: Option<BeaconLimits>,
    #[serde(default, rename = "ttlMs")]
    ttl_ms: Option<u64>,
}

/// Parse a compact Panels UDP discovery beacon. Prefers the actual UDP source
/// address over the payload host to prevent address hijacking by id collision.
pub fn parse_beacon_payload(payload: &[u8], source_ip: &str, now_ms: u64) -> Result<ParsedBeacon, String> {
    let _ = now_ms;
    let beacon: UdpBeacon =
        serde_json::from_slice(payload).map_err(|e| format!("invalid beacon JSON: {e}"))?;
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
        if version != PANELS_API_VERSION {
            return Err(format!("unsupported panels protocolVersion: {version}"));
        }
    }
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
    let host_formatted = if is_ipv6 {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let path = beacon.path.unwrap_or_default();
    let path = if path.is_empty() || path.starts_with('/') {
        path
    } else {
        format!("/{path}")
    };
    let transport = beacon.transport.unwrap_or_else(|| "http".to_string());
    let scheme = if transport == "https" { "https" } else { "http" };
    let address = format!("{scheme}://{host_formatted}:{}{}", beacon.port, path);
    let id = beacon.id.trim().to_string();
    let name = if beacon.name.trim().is_empty() {
        id.clone()
    } else {
        beacon.name
    };
    let auth_mode = beacon
        .auth
        .and_then(|auth| auth.mode)
        .or(beacon.auth_mode)
        .filter(|mode| ["none", "key", "account"].contains(&mode.as_str()))
        .unwrap_or_else(|| "none".to_string());
    Ok(ParsedBeacon {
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
        ttl_ms: beacon.ttl_ms.unwrap_or(DEFAULT_TTL_MS).clamp(100, 60_000),
        protocol_version: beacon.protocol_version.unwrap_or(1),
    })
}

fn is_obj(value: &Value) -> bool {
    value.is_object()
}

fn non_empty_str(value: Option<&Value>) -> bool {
    value.and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
}

fn robot_id_valid(value: Option<&Value>) -> bool {
    let Some(id) = value.and_then(|v| v.as_str()) else {
        return false;
    };
    !id.is_empty()
        && id.len() <= 128
        && id != "."
        && id != ".."
        && !id.contains("..")
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn asset_path_valid(value: Option<&Value>) -> bool {
    let Some(path) = value.and_then(|v| v.as_str()) else {
        return false;
    };
    path.starts_with("/panels/v1/assets/")
        && path.len() > "/panels/v1/assets/".len()
        && !path.contains("..")
        && !path.contains("//")
        && !path.contains('\\')
}

fn is_int(value: Option<&Value>) -> bool {
    value
        .map(|v| v.is_i64() || v.is_u64())
        .unwrap_or(false)
}

fn is_number(value: Option<&Value>) -> bool {
    value.map(|v| v.is_number()).unwrap_or(false)
}

pub fn validate_info(input: &Value) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    if !is_obj(input) {
        return Err(vec!["info must be an object".into()]);
    }
    if !robot_id_valid(input.get("id")) {
        errors.push("id must be a non-empty robot id using letters, digits, '.', '_' or '-'".into());
    }
    if !non_empty_str(input.get("name")) {
        errors.push("name must be a non-empty string".into());
    }
    if input
        .get("edition")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().is_empty())
        .unwrap_or(true)
    {
        errors.push("edition must be a non-empty string".into());
    }
    if let Some(icon) = input.get("icon") {
        if !icon.is_string() {
            errors.push("icon must be a string".into());
        }
    }
    if let Some(description) = input.get("description") {
        if !description.is_string() {
            errors.push("description must be a string".into());
        }
    }
    if !non_empty_str(input.get("transport")) {
        errors.push("transport must be a non-empty string".into());
    }
    if !is_int(input.get("protocolVersion"))
        || input
            .get("protocolVersion")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            < 1
    {
        errors.push("protocolVersion must be a positive integer".into());
    }
    if !non_empty_str(input.get("assetsVersion")) {
        errors.push("assetsVersion must be a non-empty string".into());
    }
    match input.get("auth") {
        Some(auth) if is_obj(auth) => {
            let mode = auth.get("mode").and_then(|v| v.as_str()).unwrap_or("");
            if !["none", "key", "account"].contains(&mode) {
                errors.push("auth.mode must be none, key or account".into());
            }
        }
        _ => errors.push("auth must be an object".into()),
    }
    match input.get("capabilities") {
        Some(caps) if is_obj(caps) => {
            for key in ["ws", "batch", "settings", "declarativeOnly"] {
                if !caps.get(key).map(|v| v.is_boolean()).unwrap_or(false) {
                    errors.push(format!("capabilities.{key} must be a boolean"));
                }
            }
        }
        _ => errors.push("capabilities must be an object".into()),
    }
    match input.get("limits") {
        Some(limits) if is_obj(limits) => {
            if !is_number(limits.get("maxConcurrentRequests"))
                || limits
                    .get("maxConcurrentRequests")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0)
                    <= 0.0
            {
                errors.push("limits.maxConcurrentRequests must be > 0".into());
            }
            if !is_number(limits.get("maxTelemetryHz"))
                || limits
                    .get("maxTelemetryHz")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0)
                    <= 0.0
            {
                errors.push("limits.maxTelemetryHz must be > 0".into());
            }
        }
        _ => errors.push("limits must be an object".into()),
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

pub fn validate_declarative_config(input: &Value) -> Result<(), Vec<String>> {
    fn json_value(value: &Value, depth: usize) -> bool {
        if depth >= 6 {
            return !value.is_array() && !value.is_object();
        }
        match value {
            Value::Null | Value::Bool(_) | Value::String(_) | Value::Number(_) => true,
            Value::Array(items) => items.iter().all(|item| json_value(item, depth + 1)),
            Value::Object(map) => map.values().all(|item| json_value(item, depth + 1)),
        }
    }
    if !input.is_object() {
        return Err(vec!["declarative config must be an object".into()]);
    }
    let mut errors = Vec::new();
    if let Some(map) = input.as_object() {
        for (key, value) in map {
            if !json_value(value, 0) {
                errors.push(format!("config.{key} has an unsupported value type"));
            }
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

fn validate_component(input: &Value, path: &str, is_widget: bool) -> Vec<String> {
    let mut errors = Vec::new();
    if !is_obj(input) {
        return vec![format!("{path} must be an object")];
    }
    if !non_empty_str(input.get("id")) {
        errors.push(format!("{path}.id must be a non-empty string"));
    }
    if !non_empty_str(input.get("name")) {
        errors.push(format!("{path}.name must be a non-empty string"));
    }
    let has_custom = non_empty_str(input.get("entry")) || non_empty_str(input.get("mountName"));
    let has_builtin = non_empty_str(input.get("builtin"));
    if !has_custom && !has_builtin {
        errors.push(format!(
            "{path} must declare either entry/mountName or builtin"
        ));
    }
    if input.get("entry").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
        && !asset_path_valid(input.get("entry"))
    {
        errors.push(format!(
            "{path}.entry must point under /panels/v1/assets/ without traversal"
        ));
    }
    if input.get("mountName").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
        && !non_empty_str(input.get("entry"))
    {
        errors.push(format!("{path}.mountName requires entry"));
    }
    if let Some(config) = input.get("config") {
        if let Err(config_errors) = validate_declarative_config(config) {
            errors.extend(config_errors.into_iter().map(|e| format!("{path}.{e}")));
        }
    }
    if is_widget {
        for dim in ["minW", "minH", "maxW", "maxH"] {
            if let Some(value) = input.get(dim) {
                if !is_int(Some(value)) || value.as_u64().unwrap_or(0) < 1 {
                    errors.push(format!("{path}.{dim} must be a positive integer"));
                }
            }
        }
    }
    if let Some(topics) = input.get("topics") {
        let ok = topics
            .as_array()
            .map(|items| items.iter().all(|item| item.is_string()))
            .unwrap_or(false);
        if !ok {
            errors.push(format!("{path}.topics must be an array of strings"));
        }
    }
    errors
}

pub fn validate_settings_schema(input: &Value) -> Result<(), Vec<String>> {
    if !input.is_object() {
        return Err(vec!["settingsSchema must be an object".into()]);
    }
    let Some(sections) = input.get("sections").and_then(|v| v.as_array()) else {
        return Err(vec!["settingsSchema.sections must be an array".into()]);
    };
    let mut errors = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (si, section) in sections.iter().enumerate() {
        if !section.is_object() {
            errors.push(format!("sections[{si}] must be an object"));
            continue;
        }
        if !non_empty_str(section.get("id")) {
            errors.push(format!("sections[{si}].id must be a non-empty string"));
        }
        if !non_empty_str(section.get("title")) {
            errors.push(format!("sections[{si}].title must be a non-empty string"));
        }
        let Some(fields) = section.get("fields").and_then(|v| v.as_array()) else {
            errors.push(format!("sections[{si}].fields must be an array"));
            continue;
        };
        for (fi, field) in fields.iter().enumerate() {
            let path = format!("sections[{si}].fields[{fi}]");
            if !field.is_object() {
                errors.push(format!("{path} must be an object"));
                continue;
            }
            if !non_empty_str(field.get("key")) {
                errors.push(format!("{path}.key must be a non-empty string"));
            }
            if !non_empty_str(field.get("label")) {
                errors.push(format!("{path}.label must be a non-empty string"));
            }
            let field_type = field.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if !["boolean", "number", "range", "string", "select", "action"]
                .contains(&field_type)
            {
                errors.push(format!(
                    "{path}.type must be one of boolean, number, range, string, select, action"
                ));
            }
            if field_type == "range" {
                let min = field.get("min").and_then(|v| v.as_f64());
                let max = field.get("max").and_then(|v| v.as_f64());
                if min.is_none() || max.is_none() || min >= max {
                    errors.push(format!("{path} range requires min < max"));
                }
            }
            if field_type == "select" {
                let options = field.get("options").and_then(|v| v.as_array());
                let valid = options
                    .map(|items| {
                        !items.is_empty()
                            && items.iter().all(|option| {
                                option.is_object()
                                    && option.get("label").map(|v| v.is_string()).unwrap_or(false)
                                    && option.get("value").is_some()
                            })
                    })
                    .unwrap_or(false);
                if !valid {
                    errors.push(format!("{path} select requires non-empty options"));
                }
            }
            if field_type == "action" && field.get("default").is_some() {
                errors.push(format!("{path} action fields cannot have a default"));
            }
            if let Some(key) = field.get("key").and_then(|v| v.as_str()) {
                if !key.is_empty() && !seen.insert(key.to_string()) {
                    errors.push(format!("duplicate settings key: {key}"));
                }
            }
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

pub fn validate_manifest(input: &Value) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    if !is_obj(input) {
        return Err(vec!["manifest must be an object".into()]);
    }
    if !non_empty_str(input.get("assetsVersion")) {
        errors.push("assetsVersion must be a non-empty string".into());
    }
    if let Some(base) = input.get("assetsBaseUrl") {
        let ok = base
            .as_str()
            .map(|s| s.starts_with("http://") || s.starts_with("https://"))
            .unwrap_or(false);
        if !ok {
            errors.push("assetsBaseUrl must be a valid http(s) URL".into());
        }
    }
    let mut asset_paths = std::collections::HashSet::new();
    if let Some(assets) = input.get("assets").and_then(|v| v.as_array()) {
        for (i, asset) in assets.iter().enumerate() {
            let path = format!("assets[{i}]");
            if !asset.is_object() {
                errors.push(format!("{path} must be an object"));
                continue;
            }
            if !asset_path_valid(asset.get("path")) {
                errors.push(format!(
                    "{path}.path must be a /panels/v1/assets/... path without traversal"
                ));
            }
            if let Some(sha) = asset.get("sha256") {
                let ok = sha
                    .as_str()
                    .map(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()))
                    .unwrap_or(false);
                if !ok {
                    errors.push(format!("{path}.sha256 must be a 64-character hex digest"));
                }
            }
            if let Some(etag) = asset.get("etag") {
                if !etag.is_string() {
                    errors.push(format!("{path}.etag must be a string"));
                }
            }
            let kind = asset.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            if !["bundle", "style", "icon", "static"].contains(&kind) {
                errors.push(format!("{path}.kind must be bundle, style, icon or static"));
            }
            if let Some(size) = asset.get("size") {
                if !size.is_number() {
                    errors.push(format!("{path}.size must be a number"));
                }
            }
            if let Some(asset_path) = asset.get("path").and_then(|v| v.as_str()) {
                if !asset_paths.insert(asset_path.to_string()) {
                    errors.push(format!("duplicate asset path: {asset_path}"));
                }
            }
        }
    } else {
        errors.push("assets must be an array".into());
    }

    for (field, is_widget) in [("widgets", true), ("navlets", false)] {
        let Some(items) = input.get(field).and_then(|v| v.as_array()) else {
            errors.push(format!("{field} must be an array"));
            continue;
        };
        let mut ids = std::collections::HashSet::new();
        for (i, item) in items.iter().enumerate() {
            let path = format!("{field}[{i}]");
            errors.extend(validate_component(item, &path, is_widget));
            if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                if !id.is_empty() && !ids.insert(id.to_string()) {
                    errors.push(format!("duplicate {field} id: {id}"));
                }
                if let Some(entry) = item.get("entry").and_then(|v| v.as_str()) {
                    if !entry.is_empty() && !asset_paths.contains(entry) {
                        errors.push(format!("{path}.entry is not listed in assets[]: {entry}"));
                    }
                }
            }
        }
    }

    if let Some(templates) = input.get("templates").and_then(|v| v.as_array()) {
        for (i, template) in templates.iter().enumerate() {
            let path = format!("templates[{i}]");
            if !template.is_object() {
                errors.push(format!("{path} must be an object"));
                continue;
            }
            if !non_empty_str(template.get("name")) {
                errors.push(format!("{path}.name must be a non-empty string"));
            }
            if let Some(groups) = template.get("widgets").and_then(|v| v.as_array()) {
                for (gi, group) in groups.iter().enumerate() {
                    let gpath = format!("{path}.widgets[{gi}]");
                    if !group.is_object() {
                        errors.push(format!("{gpath} must be an object"));
                        continue;
                    }
                    for key in ["x", "y", "w", "h"] {
                        let value = group.get(key);
                        if !is_int(value) || value.and_then(|v| v.as_u64()).unwrap_or(1) == 0 && key.starts_with('w') {
                            // handled below for exact 0 rules
                        }
                        if !is_int(value) {
                            errors.push(format!("{gpath}.{key} must be a non-negative integer"));
                        }
                    }
                    for key in ["w", "h"] {
                        if group
                            .get(key)
                            .and_then(|v| v.as_u64())
                            .map(|v| v < 1)
                            .unwrap_or(false)
                        {
                            errors.push(format!("{gpath} size must be >= 1"));
                        }
                    }
                    match group.get("widgets").and_then(|v| v.as_array()) {
                        Some(entries) => {
                            if entries.iter().any(|entry| {
                                !entry.is_object()
                                    || !entry.get("widgetID").map(|v| v.is_string()).unwrap_or(false)
                            }) {
                                errors.push(format!("{gpath}.widgets entries need widgetID"));
                            }
                        }
                        None => errors.push(format!("{gpath}.widgets must be an array")),
                    }
                }
            } else {
                errors.push(format!("{path}.widgets must be an array"));
            }
            match template.get("navlets").and_then(|v| v.as_array()) {
                Some(navlets) => {
                    if navlets.iter().any(|entry| {
                        !entry.is_object()
                            || !entry.get("navletID").map(|v| v.is_string()).unwrap_or(false)
                    }) {
                        errors.push(format!("{path}.navlets entries need navletID"));
                    }
                }
                None => errors.push(format!("{path}.navlets must be an array")),
            }
        }
    } else {
        errors.push("templates must be an array".into());
    }

    if let Some(schema) = input.get("settingsSchema") {
        if let Err(schema_errors) = validate_settings_schema(schema) {
            errors.extend(schema_errors);
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

pub fn validate_batch_request(input: &Value) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    if !input.is_object() {
        return Err(vec!["batch request must be an object".into()]);
    }
    let path = input.get("path").and_then(|v| v.as_str()).unwrap_or("");
    if !path.starts_with('/') {
        errors.push("batch request path must start with /".into());
    }
    if let Some(method) = input.get("method") {
        let method = method.as_str().unwrap_or("");
        if !["GET", "POST", "PATCH", "PUT", "DELETE"].contains(&method) {
            errors.push("batch request method is not supported".into());
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors) }
}

pub fn validate_batch_response(input: &Value) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    if !input.is_object() {
        return Err(vec!["batch response must be an object".into()]);
    }
    let status = input.get("status");
    let valid_status = status
        .and_then(|v| v.as_i64())
        .map(|s| (100..=599).contains(&s))
        .unwrap_or(false);
    if !valid_status {
        errors.push("batch response status must be a valid HTTP status".into());
    }
    if let Some(error) = input.get("error") {
        if !error.is_string() {
            errors.push("batch response error must be a string".into());
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors) }
}

pub fn validate_ws_frame(input: &Value) -> Result<(), Vec<String>> {
    let mut errors = Vec::new();
    if !input.is_object() {
        return Err(vec!["frame must be an object".into()]);
    }
    let Some(ftype) = input.get("type").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
        return Err(vec!["frame.type must be a non-empty string".into()]);
    };
    match ftype {
        "subscribe" | "unsubscribe" => {
            if !non_empty_str(input.get("topic")) {
                errors.push(format!("{ftype} requires topic"));
            }
        }
        "publish" => {
            if !non_empty_str(input.get("topic")) {
                errors.push("publish requires topic".into());
            }
        }
        "client.context" => match input.get("context") {
            None => errors.push("client.context requires context".into()),
            Some(context) if !context.is_object() => {
                errors.push("client.context.context must be an object".into())
            }
            Some(context) => {
                let latency = context.get("latencyMode").and_then(|v| v.as_str()).unwrap_or("");
                if !["full", "balanced", "low-bandwidth", "minimal"].contains(&latency) {
                    errors.push("client.context.latencyMode is invalid".into());
                }
                for key in ["visibleWidgets", "activeTopics"] {
                    let ok = context
                        .get(key)
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().all(|item| item.is_string()))
                        .unwrap_or(false);
                    if !ok {
                        errors.push(format!("client.context.{key} must be an array of strings"));
                    }
                }
            }
        },
        "event" => {
            if !non_empty_str(input.get("topic")) {
                errors.push("event requires topic".into());
            }
        }
        "subscribed" | "unsubscribed" => {
            if !non_empty_str(input.get("topic")) {
                errors.push(format!("{ftype} requires topic"));
            }
        }
        "assets.changed" => {
            if !non_empty_str(input.get("assetsVersion")) {
                errors.push("assets.changed requires assetsVersion".into());
            }
        }
        "settings.changed" => {
            if !input.get("settings").map(|v| v.is_object()).unwrap_or(false) {
                errors.push("settings.changed requires settings object".into());
            }
        }
        "notification" => {
            if !non_empty_str(input.get("message")) {
                errors.push("notification requires message".into());
            }
            if let Some(level) = input.get("level") {
                if !["info", "warning", "error"]
                    .contains(&level.as_str().unwrap_or(""))
                {
                    errors.push("notification level is invalid".into());
                }
            }
        }
        "error" => {
            if !non_empty_str(input.get("message")) {
                errors.push("error requires message".into());
            }
        }
        "auth" => {}
        other => errors.push(format!("unknown frame type: {other}")),
    }
    if errors.is_empty() { Ok(()) } else { Err(errors) }
}

pub fn is_compatible_protocol(info: &Value) -> bool {
    info.get("protocolVersion").and_then(|v| v.as_u64()) == Some(PANELS_API_VERSION as u64)
}
