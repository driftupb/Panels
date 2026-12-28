pub mod cache;
pub mod discovery;
pub mod profiles;

use base64::Engine;
use cache::AssetCacheManager;
use discovery::{build_mdns_query, parse_mdns_packet, DiscoveryRegistry, DiscoveryRobot, DEFAULT_TTL_MS};
use profiles::{ProfileStore, SavedRobotProfile};
use socket2::{Domain, Protocol, Socket, Type};
use std::net::{SocketAddr, UdpSocket};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

pub struct AppState {
    pub cache: AssetCacheManager,
    pub profiles: ProfileStore,
    pub discovery: Arc<Mutex<DiscoveryRegistry>>,
}

fn map_err<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

#[tauri::command]
fn cache_read_index(state: tauri::State<'_, AppState>, robot_id: String) -> Result<Option<String>, String> {
    let index = state.cache.read_index(&robot_id).map_err(map_err)?;
    match index {
        Some(index) => serde_json::to_string(&index).map(Some).map_err(map_err),
        None => Ok(None),
    }
}

#[tauri::command]
fn cache_write_index(state: tauri::State<'_, AppState>, robot_id: String, json: String) -> Result<(), String> {
    let index: cache::CacheIndex = serde_json::from_str(&json).map_err(map_err)?;
    state.cache.write_index(&robot_id, &index).map_err(map_err)
}

#[tauri::command]
fn cache_read_file(state: tauri::State<'_, AppState>, robot_id: String, path: String) -> Result<Option<String>, String> {
    let bytes = state.cache.read_asset(&robot_id, &path).map_err(map_err)?;
    Ok(bytes.map(|b| base64::engine::general_purpose::STANDARD.encode(b)))
}

#[tauri::command]
fn cache_write_file(
    state: tauri::State<'_, AppState>,
    robot_id: String,
    path: String,
    base64: String,
    expected_sha256: Option<String>,
) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64.as_bytes())
        .map_err(map_err)?;
    let content_type = mime_for_path(&path);
    state
        .cache
        .write_asset(
            &robot_id,
            &path,
            &bytes,
            expected_sha256.as_deref(),
            None,
            content_type,
        )
        .map(|_| ())
        .map_err(map_err)
}

fn mime_for_path(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "svg" => "image/svg+xml",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "wasm" => "application/wasm",
        "html" => "text/html",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
fn cache_delete_file(state: tauri::State<'_, AppState>, robot_id: String, path: String) -> Result<(), String> {
    state.cache.delete_asset(&robot_id, &path).map_err(map_err)
}

#[tauri::command]
fn cache_read_meta(state: tauri::State<'_, AppState>, robot_id: String, name: String) -> Result<Option<String>, String> {
    state.cache.read_meta(&robot_id, &name).map_err(map_err)
}

#[tauri::command]
fn cache_write_meta(
    state: tauri::State<'_, AppState>,
    robot_id: String,
    name: String,
    json: String,
) -> Result<(), String> {
    state.cache.write_meta(&robot_id, &name, &json).map_err(map_err)
}

#[tauri::command]
fn profiles_list(state: tauri::State<'_, AppState>) -> Result<Vec<SavedRobotProfile>, String> {
    state.profiles.load().map_err(map_err)
}

#[tauri::command]
fn profiles_save(state: tauri::State<'_, AppState>, profiles: Vec<SavedRobotProfile>) -> Result<(), String> {
    state.profiles.save(&profiles).map_err(map_err)
}

#[tauri::command]
fn discovery_list(state: tauri::State<'_, AppState>) -> Vec<DiscoveryRobot> {
    match state.discovery.lock() {
        Ok(mut registry) => registry.list(cache::now_millis()),
        Err(_) => Vec::new(),
    }
}

fn bind_reusable_udp(port: u16) -> std::io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    #[cfg(all(unix, not(any(target_os = "solaris", target_os = "illumos"))))]
    {
        let _ = socket.set_reuse_port(true);
    }
    let addr: SocketAddr = ([0, 0, 0, 0], port).into();
    socket.bind(&addr.into())?;
    Ok(socket.into())
}

fn spawn_udp_listener(discovery: Arc<Mutex<DiscoveryRegistry>>, app: tauri::AppHandle) {
    thread::spawn(move || {
        let port = std::env::var("PANELS_DISCOVERY_PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(47777);
        let socket = match bind_reusable_udp(port) {
            Ok(socket) => socket,
            Err(err) => {
                log::warn!("UDP discovery listener unavailable on port {port}: {err}");
                return;
            }
        };
        let mut buf = [0u8; 2048];
        loop {
            match socket.recv_from(&mut buf) {
                Ok((len, source)) => {
                    let now = cache::now_millis();
                    let event = discovery
                        .lock()
                        .ok()
                        .and_then(|mut registry| {
                            registry
                                .ingest_udp(&buf[..len], &source.ip().to_string(), now)
                                .ok()
                                .flatten()
                        });
                    if let Some(event) = event {
                        let _ = app.emit("discovery-updated", event.to_string());
                    }
                }
                Err(err) => {
                    log::debug!("UDP discovery recv error: {err}");
                    thread::sleep(Duration::from_millis(50));
                }
            }
        }
    });
}

fn spawn_mdns_listener(discovery: Arc<Mutex<DiscoveryRegistry>>, app: tauri::AppHandle) {
    thread::spawn(move || {
        let socket = match bind_reusable_udp(5353) {
            Ok(socket) => socket,
            Err(err) => {
                log::debug!("mDNS listener unavailable: {err}");
                return;
            }
        };
        if let Err(err) = socket.join_multicast_v4(
            &std::net::Ipv4Addr::new(224, 0, 0, 251),
            &std::net::Ipv4Addr::UNSPECIFIED,
        ) {
            log::debug!("mDNS multicast join failed: {err}");
            return;
        }
        let _ = socket.set_read_timeout(Some(Duration::from_millis(500)));
        let query = build_mdns_query();
        let mut last_query = Instant::now() - Duration::from_secs(10);
        let mut buf = [0u8; 9000];
        loop {
            if last_query.elapsed() >= Duration::from_secs(2) {
                let _ = socket.send_to(&query, ("224.0.0.251", 5353));
                last_query = Instant::now();
            }
            match socket.recv_from(&mut buf) {
                Ok((len, source)) => {
                    let now = cache::now_millis();
                    let Ok(robots) = parse_mdns_packet(&buf[..len], Some(&source.ip().to_string()), now) else {
                        continue;
                    };
                    let mut changed = false;
                    if let Ok(mut registry) = discovery.lock() {
                        for robot in robots {
                            if registry.ingest_robot(robot, DEFAULT_TTL_MS, now).is_some() {
                                changed = true;
                            }
                        }
                    }
                    if changed {
                        let _ = app.emit("discovery-updated", "mdns");
                    }
                }
                Err(_) => continue,
            }
        }
    });
}

fn spawn_expiry_ticker(discovery: Arc<Mutex<DiscoveryRegistry>>, app: tauri::AppHandle) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(500));
        let now = cache::now_millis();
        let events = match discovery.lock() {
            Ok(mut registry) => registry.prune(now),
            Err(_) => continue,
        };
        for event in events {
            let _ = app.emit("discovery-updated", event.to_string());
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut updater = tauri_plugin_remora_updater::Builder::new();
    if let Some(url) = option_env!("REMORA_URL") {
        if !url.trim().is_empty() {
            updater = updater.base_url(url);
        }
    }
    if let Some(key) = option_env!("REMORA_UPDATE_KEY") {
        if !key.trim().is_empty() {
            updater = updater.update_key(key);
        }
    }
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(updater.build())
        .plugin(tauri_plugin_native::init());

    #[cfg(feature = "switch-input")]
    let builder = builder.plugin(tauri_plugin_switch_input::init());

    builder
        .invoke_handler(tauri::generate_handler![
            cache_read_index,
            cache_write_index,
            cache_read_file,
            cache_write_file,
            cache_delete_file,
            cache_read_meta,
            cache_write_meta,
            profiles_list,
            profiles_save,
            discovery_list
        ])
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            let cache_dir = app.path().app_cache_dir()?;
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&cache_dir)?;
            std::fs::create_dir_all(&data_dir)?;
            let discovery = Arc::new(Mutex::new(DiscoveryRegistry::new()));
            app.manage(AppState {
                cache: AssetCacheManager::new(cache_dir),
                profiles: ProfileStore::new(data_dir.join("profiles.json")),
                discovery: discovery.clone(),
            });
            spawn_udp_listener(discovery.clone(), app.handle().clone());
            spawn_mdns_listener(discovery.clone(), app.handle().clone());
            spawn_expiry_ticker(discovery, app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Panels");
}
