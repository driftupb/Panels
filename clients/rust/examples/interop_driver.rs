//! Rust interop driver using `panels-client` against a running example robot.
//!
//! Usage:
//!   cargo run --example interop_driver -- --url http://127.0.0.1:PORT [--key K] [--username U --password P]

use panels_client::{
    BatchRequestInput, ClientError, Credentials, FetchResponse, PanelsClient,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::mpsc;
use std::time::Duration;

fn canonical(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_default(),
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            format!(
                "{{{}}}",
                keys.iter()
                    .map(|key| format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap_or_default(),
                        canonical(&map[*key])
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
    }
}

fn header(response: &FetchResponse, name: &str) -> Option<String> {
    response.headers.get(name).cloned()
}

fn run() -> Result<Value, String> {
    let args: Vec<String> = std::env::args().collect();
    let mut url = String::new();
    let mut key: Option<String> = None;
    let mut username: Option<String> = None;
    let mut password: Option<String> = None;
    let mut index = 1usize;
    while index < args.len() {
        match args[index].as_str() {
            "--url" => {
                index += 1;
                url = args.get(index).cloned().unwrap_or_default();
            }
            "--key" => {
                index += 1;
                key = args.get(index).cloned();
            }
            "--username" => {
                index += 1;
                username = args.get(index).cloned();
            }
            "--password" => {
                index += 1;
                password = args.get(index).cloned();
            }
            other => return Err(format!("unknown argument: {other}")),
        }
        index += 1;
    }
    if url.is_empty() {
        return Err("--url is required".into());
    }

    let client = PanelsClient::new();
    let probe = client
        .probe(&url)
        .ok_or_else(|| format!("probe failed for {url}"))?;
    let mut credentials = match key {
        Some(key) => Credentials::key(&key),
        None => Credentials::default(),
    };
    let info = match client.connect(&url, credentials.clone()) {
        Ok(info) => info,
        Err(ClientError::Auth { kind, .. })
            if kind == "account" && username.is_some() && password.is_some() =>
        {
            let login = client
                .login(username.as_deref().unwrap(), password.as_deref().unwrap())
                .map_err(|e| e.to_string())?;
            credentials.token = Some(login.token);
            client.connect(&url, credentials.clone()).map_err(|e| e.to_string())?
        }
        Err(error) => return Err(error.to_string()),
    };
    let id = info
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if id.is_empty() {
        return Err("missing robot id".into());
    }

    let manifest = client
        .request("/panels/v1/manifest", "GET", None)
        .map_err(|e| e.to_string())?;
    if manifest.get("assetsVersion") != info.get("assetsVersion") {
        return Err("manifest assetsVersion mismatch".into());
    }
    let settings = client
        .request("/panels/v1/settings", "GET", None)
        .map_err(|e| e.to_string())?;
    if !settings.is_object() {
        return Err("settings response is not an object".into());
    }
    let fields: Vec<Value> = manifest
        .pointer("/settingsSchema/sections")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .flat_map(|section| {
            section
                .get("fields")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
        })
        .collect();
    let string_field = fields
        .iter()
        .find(|f| f.get("type").and_then(|v| v.as_str()) == Some("string"));
    let mut patched_key: Option<String> = None;
    if let Some(field) = string_field {
        let key = field.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !key.is_empty() {
            patched_key = Some(key.clone());
            let original = settings.get(&key).cloned();
            let updated = client
                .request(
                    "/panels/v1/settings",
                    "PATCH",
                    Some(json!({ key.clone(): "interop-check" })),
                )
                .map_err(|e| e.to_string())?;
            if updated.get(&key).and_then(|v| v.as_str()) != Some("interop-check") {
                return Err(format!("settings patch did not apply {key}"));
            }
            if let Some(original) = original {
                let mut patch = serde_json::Map::new();
                patch.insert(key, original);
                client
                    .request("/panels/v1/settings", "PATCH", Some(Value::Object(patch)))
                    .map_err(|e| e.to_string())?;
            }
        }
    }

    let assets = manifest
        .get("assets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let icon = assets
        .iter()
        .find(|a| a.get("kind").and_then(|v| v.as_str()) == Some("icon"))
        .or_else(|| assets.first())
        .ok_or_else(|| "manifest has no assets to fetch".to_string())?;
    let icon_path = icon.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let asset = client
        .fetch_asset(icon_path, None)
        .map_err(|e| e.to_string())?;
    if asset.status != 200 || asset.body.is_empty() {
        return Err(format!("asset fetch failed with status {}", asset.status));
    }
    let mut not_modified = false;
    if let Some(etag) = header(&asset, "etag") {
        let mut headers = HashMap::new();
        headers.insert("if-none-match".into(), etag);
        let cached = client
            .fetch_asset(icon_path, Some(headers))
            .map_err(|e| e.to_string())?;
        if cached.status != 304 {
            return Err(format!("expected 304 for matching ETag, got {}", cached.status));
        }
        not_modified = true;
    }

    let batched = client
        .fetch_batched(BatchRequestInput {
            path: "/panels/v1/settings".into(),
            method: Some("GET".into()),
            body: None,
        })
        .map_err(|e| e.to_string())?;
    if canonical(&batched) != canonical(&settings) {
        return Err("batched settings mismatch".into());
    }

    let widgets = manifest
        .get("widgets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut topic = String::from("telemetry");
    if let Some(config_topic) = widgets.iter().find_map(|w| {
        w.pointer("/config/topic").and_then(|v| v.as_str()).map(str::to_string)
    }) {
        topic = config_topic;
    } else if let Some(first_topic) = widgets.iter().find_map(|w| {
        w.get("topics")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
            .map(str::to_string)
    }) {
        topic = first_topic;
    }

    let (tx, rx) = mpsc::channel();
    let topic_for_sub = topic.clone();
    let subscription = client.subscribe(&topic_for_sub, move |payload| {
        let _ = tx.send(payload);
    });
    client.sync_client_context(json!({
        "latencyMode": "full",
        "visibleWidgets": [],
        "activeTopics": [topic_for_sub]
    }));
    let _payload = rx
        .recv_timeout(Duration::from_secs(6))
        .map_err(|_| format!("no polled/WebSocket payload received for topic {topic}"))?;
    if !client.diagnostics()["activeTopics"]
        .as_array()
        .map(|a| a.iter().any(|v| v.as_str() == Some(topic.as_str())))
        .unwrap_or(false)
    {
        return Err("activeTopics not updated".into());
    }

    client
        .publish("command", Some(json!({"beep": true})))
        .map_err(|e| e.to_string())?;
    std::thread::sleep(Duration::from_millis(150));
    drop(subscription);
    client.disconnect();

    Ok(json!({
        "client": "rust",
        "url": url,
        "id": id,
        "ws": info.pointer("/capabilities/ws").and_then(|v| v.as_bool()).unwrap_or(false),
        "batch": info.pointer("/capabilities/batch").and_then(|v| v.as_bool()).unwrap_or(false),
        "topic": topic,
        "patchedKey": patched_key,
        "etag": not_modified,
        "probeTransport": probe.transport,
    }))
}

fn main() {
    match run() {
        Ok(value) => println!("{value}"),
        Err(error) => {
            eprintln!("Rust interop driver failed: {error}");
            std::process::exit(1);
        }
    }
}
