//! Shared `no_std`, zero-allocation Generic Panels protocol primitives.
//!
//! This crate is compiled for embedded targets (Cortex-M / RISC-V) as well as
//! desktop servers. It intentionally has no dependencies and no global allocator:
//! every payload is serialized into a caller-provided byte buffer.

#![no_std]
#![forbid(unsafe_code)]

use core::fmt::{self, Write};

pub const PANELS_API_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    BufferTooSmall,
    InvalidInput,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::BufferTooSmall => f.write_str("buffer too small"),
            Error::InvalidInput => f.write_str("invalid input"),
        }
    }
}

impl core::error::Error for Error {}

/// Bounded JSON writer that never allocates and fails cleanly when the output
/// buffer is exhausted.
pub struct JsonWriter<'a> {
    buf: &'a mut [u8],
    len: usize,
}

impl<'a> JsonWriter<'a> {
    pub fn new(buf: &'a mut [u8]) -> Self {
        Self { buf, len: 0 }
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.buf[..self.len]
    }

    pub fn as_str(&self) -> Result<&str, Error> {
        core::str::from_utf8(self.as_bytes()).map_err(|_| Error::InvalidInput)
    }

    pub fn into_str(self) -> Result<&'a str, Error> {
        core::str::from_utf8(&self.buf[..self.len]).map_err(|_| Error::InvalidInput)
    }

    pub fn clear(&mut self) {
        self.len = 0;
    }

    /// Roll back to a previously recorded length (useful when probing optional values).
    pub fn truncate(&mut self, len: usize) {
        if len <= self.len {
            self.len = len;
        }
    }

    pub fn raw(&mut self, text: &str) -> Result<(), Error> {
        let bytes = text.as_bytes();
        if self.len + bytes.len() > self.buf.len() {
            return Err(Error::BufferTooSmall);
        }
        self.buf[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
        Ok(())
    }

    pub fn byte(&mut self, byte: u8) -> Result<(), Error> {
        if self.len >= self.buf.len() {
            return Err(Error::BufferTooSmall);
        }
        self.buf[self.len] = byte;
        self.len += 1;
        Ok(())
    }

    /// Write a properly escaped JSON string (including quotes).
    pub fn string(&mut self, value: &str) -> Result<(), Error> {
        self.byte(b'"')?;
        for ch in value.chars() {
            match ch {
                '"' => self.raw("\\\"")?,
                '\\' => self.raw("\\\\")?,
                '\n' => self.raw("\\n")?,
                '\r' => self.raw("\\r")?,
                '\t' => self.raw("\\t")?,
                '\u{08}' => self.raw("\\b")?,
                '\u{0c}' => self.raw("\\f")?,
                c if (c as u32) < 0x20 => {
                    write!(self, "\\u{:04x}", c as u32).map_err(|_| Error::InvalidInput)?;
                }
                c => {
                    let mut encoded = [0u8; 4];
                    self.raw(c.encode_utf8(&mut encoded))?;
                }
            }
        }
        self.byte(b'"')
    }

    pub fn key(&mut self, key: &str) -> Result<(), Error> {
        self.string(key)?;
        self.byte(b':')
    }

    pub fn int(&mut self, value: i64) -> Result<(), Error> {
        write!(self, "{value}").map_err(|_| Error::InvalidInput)
    }

    pub fn uint(&mut self, value: u32) -> Result<(), Error> {
        write!(self, "{value}").map_err(|_| Error::InvalidInput)
    }

    pub fn float(&mut self, value: f64) -> Result<(), Error> {
        write!(self, "{value}").map_err(|_| Error::InvalidInput)
    }

    pub fn bool(&mut self, value: bool) -> Result<(), Error> {
        self.raw(if value { "true" } else { "false" })
    }

    pub fn null(&mut self) -> Result<(), Error> {
        self.raw("null")
    }

    /// Write a `"key":value` pair with the raw JSON value inserted verbatim.
    pub fn raw_field(&mut self, key: &str, raw_json: &str) -> Result<(), Error> {
        self.key(key)?;
        self.raw(raw_json)
    }

    /// Write a `"key":"value"` pair.
    pub fn str_field(&mut self, key: &str, value: &str) -> Result<(), Error> {
        self.key(key)?;
        self.string(value)
    }

    /// Write a `"key":123` pair.
    pub fn uint_field(&mut self, key: &str, value: u32) -> Result<(), Error> {
        self.key(key)?;
        self.uint(value)
    }

    /// Write a comma-separated array of strings.
    pub fn string_array(&mut self, values: &[&str]) -> Result<(), Error> {
        self.byte(b'[')?;
        for (index, value) in values.iter().enumerate() {
            if index > 0 {
                self.byte(b',')?;
            }
            self.string(value)?;
        }
        self.byte(b']')
    }
}

impl fmt::Write for JsonWriter<'_> {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        self.raw(s).map_err(|_| fmt::Error)
    }
}

// ---------------------------------------------------------------------------
// Info
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub struct InfoConfig<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub edition: &'a str,
    pub icon: Option<&'a str>,
    pub description: Option<&'a str>,
    pub transport: &'a str,
    pub protocol_version: u32,
    pub assets_version: &'a str,
    pub auth_mode: &'a str,
    pub ws: bool,
    pub batch: bool,
    pub settings: bool,
    pub declarative_only: bool,
    pub max_concurrent_requests: u32,
    pub max_telemetry_hz: u32,
}

impl<'a> InfoConfig<'a> {
    pub const fn new(id: &'a str, name: &'a str, edition: &'a str, assets_version: &'a str) -> Self {
        Self {
            id,
            name,
            edition,
            icon: None,
            description: None,
            transport: "http",
            protocol_version: PANELS_API_VERSION,
            assets_version,
            auth_mode: "none",
            ws: true,
            batch: true,
            settings: true,
            declarative_only: false,
            max_concurrent_requests: 6,
            max_telemetry_hz: 60,
        }
    }

    pub fn write_to(&self, w: &mut JsonWriter<'_>) -> Result<(), Error> {
        w.byte(b'{')?;
        w.str_field("id", self.id)?;
        w.byte(b',')?;
        w.str_field("name", self.name)?;
        if let Some(icon) = self.icon {
            w.byte(b',')?;
            w.str_field("icon", icon)?;
        }
        if let Some(description) = self.description {
            w.byte(b',')?;
            w.str_field("description", description)?;
        }
        w.byte(b',')?;
        w.str_field("transport", self.transport)?;
        w.byte(b',')?;
        w.uint_field("protocolVersion", self.protocol_version)?;
        w.byte(b',')?;
        w.str_field("assetsVersion", self.assets_version)?;
        w.byte(b',')?;
        w.str_field("edition", self.edition)?;
        w.byte(b',')?;
        w.key("auth")?;
        w.byte(b'{')?;
        w.str_field("mode", self.auth_mode)?;
        w.byte(b'}')?;
        w.byte(b',')?;
        w.key("capabilities")?;
        w.byte(b'{')?;
        w.key("ws")?;
        w.bool(self.ws)?;
        w.byte(b',')?;
        w.key("batch")?;
        w.bool(self.batch)?;
        w.byte(b',')?;
        w.key("settings")?;
        w.bool(self.settings)?;
        w.byte(b',')?;
        w.key("declarativeOnly")?;
        w.bool(self.declarative_only)?;
        w.byte(b'}')?;
        w.byte(b',')?;
        w.key("limits")?;
        w.byte(b'{')?;
        w.uint_field("maxConcurrentRequests", self.max_concurrent_requests)?;
        w.byte(b',')?;
        w.uint_field("maxTelemetryHz", self.max_telemetry_hz)?;
        w.byte(b'}')?;
        w.byte(b'}')
    }
}

// ---------------------------------------------------------------------------
// Discovery beacon
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub struct BeaconOptions<'a> {
    pub port: u16,
    pub host: Option<&'a str>,
    pub path: Option<&'a str>,
    pub ttl_ms: u32,
}

impl<'a> BeaconOptions<'a> {
    pub const fn new(port: u16) -> Self {
        Self {
            port,
            host: None,
            path: None,
            ttl_ms: 2500,
        }
    }
}

pub fn write_beacon(
    info: &InfoConfig<'_>,
    options: BeaconOptions<'_>,
    w: &mut JsonWriter<'_>,
) -> Result<(), Error> {
    w.byte(b'{')?;
    w.str_field("t", "panels.beacon")?;
    w.byte(b',')?;
    w.str_field("id", info.id)?;
    w.byte(b',')?;
    w.str_field("name", info.name)?;
    w.byte(b',')?;
    w.uint_field("port", options.port as u32)?;
    if let Some(host) = options.host {
        w.byte(b',')?;
        w.str_field("host", host)?;
    }
    if let Some(path) = options.path {
        w.byte(b',')?;
        w.str_field("path", path)?;
    }
    w.byte(b',')?;
    w.str_field("transport", info.transport)?;
    w.byte(b',')?;
    w.uint_field("protocolVersion", info.protocol_version)?;
    w.byte(b',')?;
    w.str_field("assetsVersion", info.assets_version)?;
    w.byte(b',')?;
    w.str_field("edition", info.edition)?;
    w.byte(b',')?;
    w.key("auth")?;
    w.byte(b'{')?;
    w.str_field("mode", info.auth_mode)?;
    w.byte(b'}')?;
    if let Some(icon) = info.icon {
        w.byte(b',')?;
        w.str_field("icon", icon)?;
    }
    if let Some(description) = info.description {
        w.byte(b',')?;
        w.str_field("description", description)?;
    }
    w.byte(b',')?;
    w.key("capabilities")?;
    w.byte(b'{')?;
    w.key("ws")?;
    w.bool(info.ws)?;
    w.byte(b',')?;
    w.key("batch")?;
    w.bool(info.batch)?;
    w.byte(b',')?;
    w.key("settings")?;
    w.bool(info.settings)?;
    w.byte(b',')?;
    w.key("declarativeOnly")?;
    w.bool(info.declarative_only)?;
    w.byte(b'}')?;
    w.byte(b',')?;
    w.key("limits")?;
    w.byte(b'{')?;
    w.uint_field("maxConcurrentRequests", info.max_concurrent_requests)?;
    w.byte(b',')?;
    w.uint_field("maxTelemetryHz", info.max_telemetry_hz)?;
    w.byte(b'}')?;
    w.byte(b',')?;
    w.uint_field("ttlMs", options.ttl_ms)?;
    w.byte(b'}')
}

// ---------------------------------------------------------------------------
// Declarative manifest builder
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub struct AssetSpec<'a> {
    pub path: &'a str,
    pub kind: &'a str,
    pub etag: Option<&'a str>,
    pub sha256: Option<&'a str>,
    pub size: Option<u32>,
}

#[derive(Clone, Copy, Debug)]
pub struct ComponentSpec<'a> {
    pub id: &'a str,
    pub name: &'a str,
    /// Builtin widget/navlet id (`telemetry`, `plot`, `controls`, `joystick`,
    /// `workspaces`, `connection`, `badge`) for zero-JS robots.
    pub builtin: &'a str,
    /// Raw JSON object for the declarative `config` field.
    pub config_json: Option<&'a str>,
    pub min_w: Option<u32>,
    pub min_h: Option<u32>,
    pub max_w: Option<u32>,
    pub max_h: Option<u32>,
    pub topics: &'a [&'a str],
}

impl<'a> ComponentSpec<'a> {
    pub const fn builtin(id: &'a str, name: &'a str, builtin: &'a str) -> Self {
        Self {
            id,
            name,
            builtin,
            config_json: None,
            min_w: None,
            min_h: None,
            max_w: None,
            max_h: None,
            topics: &[],
        }
    }

    pub const fn with_config(mut self, config_json: &'a str) -> Self {
        self.config_json = Some(config_json);
        self
    }

    pub const fn with_size(mut self, min_w: u32, min_h: u32) -> Self {
        self.min_w = Some(min_w);
        self.min_h = Some(min_h);
        self
    }

    pub const fn with_topics(mut self, topics: &'a [&'a str]) -> Self {
        self.topics = topics;
        self
    }
}

#[derive(Clone, Copy, Debug)]
pub struct TemplateGroupSpec<'a> {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub widget_ids: &'a [&'a str],
}

#[derive(Clone, Copy, Debug)]
pub struct TemplateSpec<'a> {
    pub name: &'a str,
    pub widgets: &'a [TemplateGroupSpec<'a>],
    pub navlets: &'a [&'a str],
}

#[derive(Clone, Copy, Debug)]
pub struct ManifestSpec<'a> {
    pub assets_version: &'a str,
    pub assets_base_url: Option<&'a str>,
    pub assets: &'a [AssetSpec<'a>],
    pub widgets: &'a [ComponentSpec<'a>],
    pub navlets: &'a [ComponentSpec<'a>],
    pub templates: &'a [TemplateSpec<'a>],
    /// Raw JSON `settingsSchema` object, or `None` to omit it.
    pub settings_schema_json: Option<&'a str>,
}

impl<'a> ManifestSpec<'a> {
    pub const fn new(assets_version: &'a str) -> Self {
        Self {
            assets_version,
            assets_base_url: None,
            assets: &[],
            widgets: &[],
            navlets: &[],
            templates: &[],
            settings_schema_json: None,
        }
    }

    pub fn write_to(&self, w: &mut JsonWriter<'_>) -> Result<(), Error> {
        w.byte(b'{')?;
        w.str_field("assetsVersion", self.assets_version)?;
        if let Some(base) = self.assets_base_url {
            w.byte(b',')?;
            w.str_field("assetsBaseUrl", base)?;
        }
        w.byte(b',')?;
        w.key("assets")?;
        w.byte(b'[')?;
        for (index, asset) in self.assets.iter().enumerate() {
            if index > 0 {
                w.byte(b',')?;
            }
            w.byte(b'{')?;
            w.str_field("path", asset.path)?;
            w.byte(b',')?;
            w.str_field("kind", asset.kind)?;
            if let Some(sha256) = asset.sha256 {
                w.byte(b',')?;
                w.str_field("sha256", sha256)?;
            }
            if let Some(etag) = asset.etag {
                w.byte(b',')?;
                w.str_field("etag", etag)?;
            }
            if let Some(size) = asset.size {
                w.byte(b',')?;
                w.uint_field("size", size)?;
            }
            w.byte(b'}')?;
        }
        w.byte(b']')?;
        w.byte(b',')?;
        w.key("widgets")?;
        write_components(w, self.widgets, true)?;
        w.byte(b',')?;
        w.key("navlets")?;
        write_components(w, self.navlets, false)?;
        w.byte(b',')?;
        w.key("templates")?;
        w.byte(b'[')?;
        for (index, template) in self.templates.iter().enumerate() {
            if index > 0 {
                w.byte(b',')?;
            }
            w.byte(b'{')?;
            w.str_field("name", template.name)?;
            w.byte(b',')?;
            w.key("widgets")?;
            w.byte(b'[')?;
            for (gi, group) in template.widgets.iter().enumerate() {
                if gi > 0 {
                    w.byte(b',')?;
                }
                w.byte(b'{')?;
                w.uint_field("x", group.x)?;
                w.byte(b',')?;
                w.uint_field("y", group.y)?;
                w.byte(b',')?;
                w.uint_field("w", group.w)?;
                w.byte(b',')?;
                w.uint_field("h", group.h)?;
                w.byte(b',')?;
                w.key("widgets")?;
                w.byte(b'[')?;
                for (wi, widget_id) in group.widget_ids.iter().enumerate() {
                    if wi > 0 {
                        w.byte(b',')?;
                    }
                    w.byte(b'{')?;
                    w.str_field("widgetID", widget_id)?;
                    w.byte(b'}')?;
                }
                w.byte(b']')?;
                w.byte(b'}')?;
            }
            w.byte(b']')?;
            w.byte(b',')?;
            w.key("navlets")?;
            w.byte(b'[')?;
            for (ni, navlet_id) in template.navlets.iter().enumerate() {
                if ni > 0 {
                    w.byte(b',')?;
                }
                w.byte(b'{')?;
                w.str_field("navletID", navlet_id)?;
                w.byte(b'}')?;
            }
            w.byte(b']')?;
            w.byte(b'}')?;
        }
        w.byte(b']')?;
        if let Some(schema) = self.settings_schema_json {
            w.byte(b',')?;
            w.raw_field("settingsSchema", schema)?;
        }
        w.byte(b'}')
    }
}

fn write_components(
    w: &mut JsonWriter<'_>,
    components: &[ComponentSpec<'_>],
    is_widget: bool,
) -> Result<(), Error> {
    w.byte(b'[')?;
    for (index, component) in components.iter().enumerate() {
        if index > 0 {
            w.byte(b',')?;
        }
        w.byte(b'{')?;
        w.str_field("id", component.id)?;
        w.byte(b',')?;
        w.str_field("name", component.name)?;
        w.byte(b',')?;
        w.str_field("builtin", component.builtin)?;
        if let Some(config) = component.config_json {
            w.byte(b',')?;
            w.raw_field("config", config)?;
        }
        if is_widget {
            for (name, value) in [
                ("minW", component.min_w),
                ("minH", component.min_h),
                ("maxW", component.max_w),
                ("maxH", component.max_h),
            ] {
                if let Some(value) = value {
                    w.byte(b',')?;
                    w.uint_field(name, value)?;
                }
            }
        }
        if !component.topics.is_empty() {
            w.byte(b',')?;
            w.key("topics")?;
            w.string_array(component.topics)?;
        }
        w.byte(b'}')?;
    }
    w.byte(b']')
}

/// Convenience helper: write a value into a fixed buffer and return the written length.
pub fn write_into<'a>(
    buf: &'a mut [u8],
    emit: impl FnOnce(&mut JsonWriter<'_>) -> Result<(), Error>,
) -> Result<&'a str, Error> {
    let mut writer = JsonWriter::new(buf);
    emit(&mut writer)?;
    writer.into_str()
}
