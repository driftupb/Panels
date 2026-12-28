//! Embedded (`no_std`, zero-allocation) Generic Panels robot SDK — MCU tier.
//!
//! Supports the constrained device contract: zero-JS declarative manifests,
//! `ws: false` + HTTP polling, `batch: false`, `none`/`key` auth, ETag assets,
//! UDP beacon packets, and a bounded HTTP/1.1 codec usable with Embassy or any
//! `embedded-io-async` transport.

#![no_std]
#![forbid(unsafe_code)]

use panels_protocol::{
    write_beacon, BeaconOptions, Error as ProtoError, InfoConfig, JsonWriter, ManifestSpec,
    PANELS_API_VERSION,
};

pub use panels_protocol;

#[cfg(feature = "embedded-io")]
pub mod http;

#[cfg(feature = "embassy")]
pub mod embassy;

pub const JSON_CONTENT_TYPE: &str = "application/json; charset=utf-8";
pub const TEXT_CONTENT_TYPE: &str = "text/plain; charset=utf-8";

#[derive(Clone, Copy, Debug)]
pub struct StaticFile<'a> {
    /// File name under `/panels/v1/assets/` (e.g. `"icon.svg"`).
    pub name: &'a str,
    pub content: &'a [u8],
    pub content_type: &'static str,
    pub etag: Option<&'a str>,
}

impl<'a> StaticFile<'a> {
    pub const fn new(name: &'a str, content: &'a [u8], content_type: &'static str) -> Self {
        Self {
            name,
            content,
            content_type,
            etag: None,
        }
    }

    pub const fn with_etag(mut self, etag: &'a str) -> Self {
        self.etag = Some(etag);
        self
    }
}

#[derive(Clone, Copy, Debug)]
pub struct DeviceConfig<'a> {
    pub info: InfoConfig<'a>,
    pub manifest: ManifestSpec<'a>,
    pub files: &'a [StaticFile<'a>],
    /// Static API key; `None` means auth mode `none`. Account auth is std-tier only.
    pub auth_key: Option<&'a str>,
}

pub struct HttpRequest<'a> {
    pub method: &'a str,
    pub target: &'a str,
    pub headers: &'a [(&'a str, &'a str)],
    pub body: &'a [u8],
}

impl<'a> HttpRequest<'a> {
    pub const fn new(method: &'a str, target: &'a str) -> Self {
        Self {
            method,
            target,
            headers: &[],
            body: &[],
        }
    }

    pub const fn with_headers(mut self, headers: &'a [(&'a str, &'a str)]) -> Self {
        self.headers = headers;
        self
    }

    pub const fn with_body(mut self, body: &'a [u8]) -> Self {
        self.body = body;
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ResponseMeta<'a> {
    pub status: u16,
    pub content_type: &'static str,
    pub length: usize,
    pub etag: Option<&'a str>,
}

/// Transport-neutral embedded robot. `state` is caller-owned application data
/// (no heap), and callbacks are plain function pointers to keep the core tiny.
pub struct EmbeddedRobot<'a, C> {
    pub config: DeviceConfig<'a>,
    pub state: C,
    pub write_settings: Option<fn(&C, &mut JsonWriter<'_>) -> Result<(), ProtoError>>,
    /// Called with the raw JSON body of `PATCH /panels/v1/settings`.
    pub on_settings_patch: Option<fn(&mut C, &[u8])>,
    /// Writes a raw JSON value for a polled topic; must only append to `writer`
    /// when it returns `true` (omitted topics return `false` without writing).
    pub write_topic: Option<fn(&mut C, &str, &mut JsonWriter<'_>) -> bool>,
    /// Called with the raw JSON payload of `POST /panels/v1/publish`.
    pub on_publish: Option<fn(&mut C, &str, &[u8])>,
}

impl<'a, C> EmbeddedRobot<'a, C> {
    pub const fn new(config: DeviceConfig<'a>, state: C) -> Self {
        Self {
            config,
            state,
            write_settings: None,
            on_settings_patch: None,
            write_topic: None,
            on_publish: None,
        }
    }

    /// Effective advertised info: embedded devices are always polling-only and
    /// batching-disabled so clients never send unsupported traffic.
    pub fn effective_info(&self) -> InfoConfig<'a> {
        let mut info = self.config.info;
        info.ws = false;
        info.batch = false;
        info.auth_mode = if self.config.auth_key.is_some() {
            "key"
        } else {
            "none"
        };
        if info.protocol_version == 0 {
            info.protocol_version = PANELS_API_VERSION;
        }
        info
    }

    pub fn beacon(&self, options: BeaconOptions<'_>, out: &mut [u8]) -> Result<usize, ProtoError> {
        let info = self.effective_info();
        let mut writer = JsonWriter::new(out);
        write_beacon(&info, options, &mut writer)?;
        Ok(writer.len())
    }

    fn error_meta(out: &mut [u8], status: u16, message: &str) -> ResponseMeta<'static> {
        let mut writer = JsonWriter::new(out);
        let mut write = || -> Result<(), ProtoError> {
            writer.raw("{\"error\":")?;
            writer.string(message)?;
            writer.byte(b'}')
        };
        if write().is_ok() {
            ResponseMeta {
                status,
                content_type: JSON_CONTENT_TYPE,
                length: writer.len(),
                etag: None,
            }
        } else {
            ResponseMeta {
                status: 500,
                content_type: TEXT_CONTENT_TYPE,
                length: 0,
                etag: None,
            }
        }
    }

    fn ok_json(
        out: &mut [u8],
        emit: impl FnOnce(&mut JsonWriter<'_>) -> Result<(), ProtoError>,
    ) -> ResponseMeta<'static> {
        let mut writer = JsonWriter::new(out);
        match emit(&mut writer) {
            Ok(()) => ResponseMeta {
                status: 200,
                content_type: JSON_CONTENT_TYPE,
                length: writer.len(),
                etag: None,
            },
            Err(_) => Self::error_meta(out, 500, "response buffer too small"),
        }
    }

    fn is_authorized(&self, headers: &[(&str, &str)]) -> bool {
        let Some(expected) = self.config.auth_key else {
            return true;
        };
        for (name, value) in headers {
            if name.eq_ignore_ascii_case("authorization") {
                let value = value.trim();
                if value.len() > 7 && value[..7].eq_ignore_ascii_case("bearer ") {
                    return &value[7..] == expected;
                }
                return false;
            }
        }
        false
    }

    fn header<'h>(&self, headers: &'h [(&'h str, &'h str)], name: &str) -> Option<&'h str> {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| *value)
    }

    fn serve_file(
        &self,
        name: &str,
        headers: &[(&str, &str)],
        out: &mut [u8],
    ) -> ResponseMeta<'a> {
        if name.is_empty() || name.contains("..") || name.contains('/') || name.contains('\\') {
            let meta = Self::error_meta(out, 400, "bad asset path");
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }
        let Some(file) = self.config.files.iter().find(|f| f.name == name) else {
            let meta = Self::error_meta(out, 404, "asset not found");
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        };
        if let Some(etag) = file.etag {
            if self.header(headers, "if-none-match") == Some(etag) {
                return ResponseMeta {
                    status: 304,
                    content_type: file.content_type,
                    length: 0,
                    etag: Some(etag),
                };
            }
        }
        if file.content.len() > out.len() {
            let meta = Self::error_meta(out, 500, "response buffer too small");
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }
        out[..file.content.len()].copy_from_slice(file.content);
        ResponseMeta {
            status: 200,
            content_type: file.content_type,
            length: file.content.len(),
            etag: file.etag,
        }
    }

    fn handle_poll(&mut self, query: &str, out: &mut [u8]) -> ResponseMeta<'a> {
        let mut topics_value = "";
        for pair in query.split('&') {
            if let Some((key, value)) = pair.split_once('=') {
                if key == "topics" {
                    topics_value = value;
                    break;
                }
            }
        }
        let Some(write_topic) = self.write_topic else {
            let meta = Self::ok_json(out, |w| w.raw("{\"values\":{}}"));
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        };
        let state = &mut self.state;
        let meta = Self::ok_json(out, |writer| {
            writer.raw("{\"values\":{")?;
            let mut first = true;
            let mut topic_buf = [0u8; 64];
            let mut topic_len = 0usize;
            let bytes = topics_value.as_bytes();
            let mut index = 0usize;
            while index < bytes.len() {
                let byte = bytes[index];
                if byte == b'%' && index + 2 < bytes.len() {
                    if let Ok(hex) = core::str::from_utf8(&bytes[index + 1..index + 3]) {
                        if let Ok(decoded) = u8::from_str_radix(hex, 16) {
                            index += 3;
                            if decoded == b',' {
                                flush_topic(
                                    writer,
                                    &mut first,
                                    &topic_buf,
                                    topic_len,
                                    state,
                                    write_topic,
                                )?;
                                topic_len = 0;
                                continue;
                            }
                            if topic_len < topic_buf.len() {
                                topic_buf[topic_len] = decoded;
                                topic_len += 1;
                            }
                            continue;
                        }
                    }
                }
                index += 1;
                if byte == b',' {
                    flush_topic(
                        writer,
                        &mut first,
                        &topic_buf,
                        topic_len,
                        state,
                        write_topic,
                    )?;
                    topic_len = 0;
                    continue;
                }
                let decoded = if byte == b'+' { b' ' } else { byte };
                if topic_len < topic_buf.len() {
                    topic_buf[topic_len] = decoded;
                    topic_len += 1;
                }
            }
            flush_topic(
                writer,
                &mut first,
                &topic_buf,
                topic_len,
                state,
                write_topic,
            )?;
            writer.raw("}}")?;
            Ok(())
        });
        ResponseMeta {
            status: meta.status,
            content_type: meta.content_type,
            length: meta.length,
            etag: None,
        }
    }

    fn handle_publish(&mut self, body: &[u8], out: &mut [u8]) -> ResponseMeta<'static> {
        let mut topic_buf = [0u8; 64];
        let Some(topic) = json_string_field(body, b"topic", &mut topic_buf) else {
            return Self::error_meta(out, 400, "topic required");
        };
        let payload = json_raw_field(body, b"payload").unwrap_or(b"null");
        if let Some(callback) = self.on_publish {
            callback(&mut self.state, topic, payload);
        }
        Self::ok_json(out, |w| w.raw("{\"ok\":true}"))
    }

    /// Handle one Panels HTTP request, writing the body into `out`.
    pub fn handle(&mut self, request: &HttpRequest<'_>, out: &mut [u8]) -> ResponseMeta<'a> {
        let (path, query) = match request.target.split_once('?') {
            Some((path, query)) => (path, query),
            None => (request.target, ""),
        };
        let method = request.method;
        let is_method = |expected: &str| method.eq_ignore_ascii_case(expected);

        if is_method("OPTIONS") {
            return ResponseMeta {
                status: 204,
                content_type: TEXT_CONTENT_TYPE,
                length: 0,
                etag: None,
            };
        }

        if path == "/panels/v1/info" && is_method("GET") {
            let info = self.effective_info();
            let meta = Self::ok_json(out, |w| info.write_to(w));
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }

        if !self.is_authorized(request.headers) {
            let meta = Self::error_meta(out, 401, "unauthorized");
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }

        if path == "/panels/v1/auth/login" && is_method("POST") {
            let meta = Self::error_meta(out, 404, "account auth is disabled");
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }

        if path == "/panels/v1/manifest" && is_method("GET") {
            let manifest = self.config.manifest;
            let meta = Self::ok_json(out, |w| manifest.write_to(w));
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }

        if let Some(name) = path.strip_prefix("/panels/v1/assets/") {
            if is_method("GET") {
                return self.serve_file(name, request.headers, out);
            }
            let meta = Self::error_meta(out, 405, "method not allowed");
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }

        if path == "/panels/v1/settings" {
            if is_method("GET") {
                let meta = Self::ok_json(out, |w| self.write_settings_into(w));
                return ResponseMeta {
                    status: meta.status,
                    content_type: meta.content_type,
                    length: meta.length,
                    etag: None,
                };
            }
            if is_method("PATCH") {
                let trimmed = trim_ascii(request.body);
                if !trimmed.starts_with(b"{") {
                    let meta = Self::error_meta(out, 400, "invalid body");
                    return ResponseMeta {
                        status: meta.status,
                        content_type: meta.content_type,
                        length: meta.length,
                        etag: None,
                    };
                }
                if let Some(callback) = self.on_settings_patch {
                    callback(&mut self.state, request.body);
                }
                let meta = Self::ok_json(out, |w| self.write_settings_into(w));
                return ResponseMeta {
                    status: meta.status,
                    content_type: meta.content_type,
                    length: meta.length,
                    etag: None,
                };
            }
            let meta = Self::error_meta(out, 405, "method not allowed");
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }

        if path == "/panels/v1/poll" && is_method("GET") {
            return self.handle_poll(query, out);
        }

        if path == "/panels/v1/publish" && is_method("POST") {
            return self.handle_publish(request.body, out);
        }

        if path == "/panels/v1/batch" {
            let meta = Self::error_meta(out, 405, "batching disabled on this robot");
            return ResponseMeta {
                status: meta.status,
                content_type: meta.content_type,
                length: meta.length,
                etag: None,
            };
        }

        let meta = Self::error_meta(out, 404, "not found");
        ResponseMeta {
            status: meta.status,
            content_type: meta.content_type,
            length: meta.length,
            etag: None,
        }
    }

    fn write_settings_into(&self, writer: &mut JsonWriter<'_>) -> Result<(), ProtoError> {
        match self.write_settings {
            Some(writer_fn) => writer_fn(&self.state, writer),
            None => writer.raw("{}"),
        }
    }
}

fn flush_topic<C>(
    writer: &mut JsonWriter<'_>,
    first: &mut bool,
    topic_buf: &[u8],
    topic_len: usize,
    state: &mut C,
    write_topic: fn(&mut C, &str, &mut JsonWriter<'_>) -> bool,
) -> Result<(), ProtoError> {
    if topic_len == 0 {
        return Ok(());
    }
    let Ok(topic) = core::str::from_utf8(&topic_buf[..topic_len]) else {
        return Ok(());
    };
    let before = writer.len();
    if *first {
        writer.key(topic)?;
    } else {
        writer.byte(b',')?;
        writer.key(topic)?;
    }
    if write_topic(state, topic, writer) {
        *first = false;
    } else {
        writer.truncate(before);
    }
    Ok(())
}

fn trim_ascii(mut bytes: &[u8]) -> &[u8] {
    while let Some((first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((last, rest)) = bytes.split_last() {
        if last.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

/// Find a JSON string field and copy its (unescaped basic) value into `out`.
pub fn json_string_field<'o>(body: &[u8], key: &[u8], out: &'o mut [u8]) -> Option<&'o str> {
    let value = find_json_field(body, key)?;
    let bytes = trim_ascii(value);
    if bytes.first() != Some(&b'"') {
        return None;
    }
    let mut index = 1usize;
    let mut length = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'"' {
            return core::str::from_utf8(&out[..length]).ok();
        }
        let decoded = if byte == b'\\' && index + 1 < bytes.len() {
            index += 1;
            match bytes[index] {
                b'"' => b'"',
                b'\\' => b'\\',
                b'/' => b'/',
                b'n' => b'\n',
                b't' => b'\t',
                b'r' => b'\r',
                other => other,
            }
        } else {
            byte
        };
        if length >= out.len() {
            return None;
        }
        out[length] = decoded;
        length += 1;
        index += 1;
    }
    None
}

/// Return the raw JSON value slice for a top-level field (used for `payload`).
pub fn json_raw_field<'b>(body: &'b [u8], key: &[u8]) -> Option<&'b [u8]> {
    let value = trim_ascii(find_json_field(body, key)?);
    if value.is_empty() {
        return None;
    }
    Some(scan_json_value(value))
}

fn find_json_field<'b>(body: &'b [u8], key: &[u8]) -> Option<&'b [u8]> {
    let mut index = 0usize;
    while index < body.len() {
        if body[index] == b'"' {
            let start = index + 1;
            let mut end = start;
            while end < body.len() && body[end] != b'"' {
                if body[end] == b'\\' {
                    end += 1;
                }
                end += 1;
            }
            if end <= body.len() && &body[start..end] == key {
                let mut cursor = end + 1;
                while cursor < body.len() && body[cursor].is_ascii_whitespace() {
                    cursor += 1;
                }
                if body.get(cursor) == Some(&b':') {
                    cursor += 1;
                    while cursor < body.len() && body[cursor].is_ascii_whitespace() {
                        cursor += 1;
                    }
                    return Some(&body[cursor..]);
                }
            }
            index = end + 1;
        } else {
            index += 1;
        }
    }
    None
}

fn scan_json_value(bytes: &[u8]) -> &[u8] {
    match bytes.first().copied() {
        Some(b'"') => {
            let mut index = 1usize;
            while index < bytes.len() {
                if bytes[index] == b'\\' {
                    index += 2;
                    continue;
                }
                if bytes[index] == b'"' {
                    return &bytes[..=index];
                }
                index += 1;
            }
            bytes
        }
        Some(b'{') | Some(b'[') => {
            let mut depth = 0i32;
            let mut in_string = false;
            let mut escaped = false;
            for (index, byte) in bytes.iter().enumerate() {
                if in_string {
                    if escaped {
                        escaped = false;
                    } else if *byte == b'\\' {
                        escaped = true;
                    } else if *byte == b'"' {
                        in_string = false;
                    }
                    continue;
                }
                match *byte {
                    b'"' => in_string = true,
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => {
                        depth -= 1;
                        if depth == 0 {
                            return &bytes[..=index];
                        }
                    }
                    _ => {}
                }
            }
            bytes
        }
        _ => {
            let mut index = 0usize;
            while index < bytes.len() {
                let byte = bytes[index];
                if byte == b',' || byte == b'}' || byte.is_ascii_whitespace() {
                    break;
                }
                index += 1;
            }
            &bytes[..index]
        }
    }
}
