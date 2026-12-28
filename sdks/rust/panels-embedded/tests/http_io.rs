#![cfg(feature = "embedded-io")]

use embedded_io_async::{ErrorType, Read, Write};
use panels_embedded::http::{parse_request, read_request, serve_connection, HttpIoError};
use panels_embedded::panels_protocol::{
    ComponentSpec, InfoConfig, ManifestSpec, TemplateGroupSpec, TemplateSpec,
};
use panels_embedded::{DeviceConfig, EmbeddedRobot, StaticFile};
use serde_json::Value;

struct Reader {
    input: Vec<u8>,
    pos: usize,
}

impl ErrorType for Reader {
    type Error = embedded_io_async::ErrorKind;
}

impl Read for Reader {
    async fn read(&mut self, buf: &mut [u8]) -> Result<usize, Self::Error> {
        if self.pos >= self.input.len() {
            return Ok(0);
        }
        let remaining = self.input.len() - self.pos;
        let count = remaining.min(buf.len());
        buf[..count].copy_from_slice(&self.input[self.pos..self.pos + count]);
        self.pos += count;
        Ok(count)
    }
}

struct Writer {
    output: Vec<u8>,
}

impl ErrorType for Writer {
    type Error = embedded_io_async::ErrorKind;
}

impl Write for Writer {
    async fn write(&mut self, buf: &[u8]) -> Result<usize, Self::Error> {
        self.output.extend_from_slice(buf);
        Ok(buf.len())
    }

    async fn flush(&mut self) -> Result<(), Self::Error> {
        Ok(())
    }
}

struct State {
    published: u32,
}

fn write_settings(_state: &State, writer: &mut panels_embedded::panels_protocol::JsonWriter<'_>) -> Result<(), panels_embedded::panels_protocol::Error> {
    writer.raw("{}")
}

fn make_robot<'a>(schema: &'a str) -> EmbeddedRobot<'a, State> {
    let widgets: &'static [ComponentSpec<'static>] = Box::leak(Box::new([
        ComponentSpec::builtin("telemetry", "Telemetry", "telemetry")
            .with_config(r#"{"title":"Telemetry","topic":"telemetry"}"#)
            .with_size(3, 2)
            .with_topics(&["telemetry"]),
    ]));
    let navlets: &'static [ComponentSpec<'static>] =
        Box::leak(Box::new([ComponentSpec::builtin("workspaces", "Workspaces", "workspaces")]));
    let groups: &'static [TemplateGroupSpec<'static>] = Box::leak(Box::new([
        TemplateGroupSpec {
            x: 0,
            y: 0,
            w: 4,
            h: 3,
            widget_ids: &["telemetry"],
        },
    ]));
    let templates: &'static [TemplateSpec<'static>] = Box::leak(Box::new([TemplateSpec {
        name: "Main",
        widgets: groups,
        navlets: &["workspaces"],
    }]));
    let files: &'static [StaticFile<'static>] = Box::leak(Box::new([
        StaticFile::new("icon.svg", b"<svg/>", "image/svg+xml").with_etag("\"etag-1\""),
    ]));
    let mut info = InfoConfig::new("io-robot", "IO Robot", "IO Edition", "io-1");
    info.icon = Some("/panels/v1/assets/icon.svg");
    info.declarative_only = true;
    info.max_concurrent_requests = 2;
    info.max_telemetry_hz = 5;
    let mut robot = EmbeddedRobot::new(
        DeviceConfig {
            info,
            manifest: ManifestSpec {
                assets_version: "io-1",
                assets_base_url: None,
                assets: &[],
                widgets,
                navlets,
                templates,
                settings_schema_json: Some(schema),
            },
            files,
            auth_key: None,
        },
        State { published: 0 },
    );
    robot.write_settings = Some(write_settings);
    robot.on_publish = Some(|state, _topic, _payload| {
        state.published += 1;
    });
    robot
}

#[test]
fn parse_request_handles_headers_and_body_content_length() {
    let raw = b"POST /panels/v1/publish HTTP/1.1\r\nHost: robot\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{\"topic\":\"x\"}";
    let parsed = parse_request(raw).unwrap();
    assert_eq!(parsed.method, "POST");
    assert_eq!(parsed.target, "/panels/v1/publish");
    assert_eq!(parsed.header_count, 3);
    assert_eq!(parsed.body, b"{\"topic\":\"x\"}");
    assert_eq!(parse_request(b"GET / HTTP/1.1\r\n\r\n").unwrap().header_count, 0);
    assert!(matches!(
        parse_request(b"GET / HTTP/1.1\r\nContent-Length: 99\r\n\r\nshort"),
        Err(HttpIoError::UnexpectedEof)
    ));
}

#[test]
fn in_memory_embedded_io_http_roundtrip() {
    let schema: &'static str = Box::leak(
        serde_json::to_string(&serde_json::json!({
            "sections": [{
                "id": "main", "title": "Main",
                "fields": [{"key": "enabled", "label": "Enabled", "type": "boolean", "default": true}]
            }]
        }))
        .unwrap()
        .into_boxed_str(),
    );
    let mut robot = make_robot(schema);
    let mut req_buf = [0u8; 1024];
    let mut resp_buf = [0u8; 4096];

    let mut reader = Reader {
        input: b"GET /panels/v1/info HTTP/1.1\r\nHost: robot\r\n\r\n".to_vec(),
        pos: 0,
    };
    let mut writer = Writer { output: Vec::new() };
    let meta = futures_executor::block_on(serve_connection(
        &mut robot,
        &mut reader,
        &mut writer,
        &mut req_buf,
        &mut resp_buf,
    ))
    .unwrap();
    assert_eq!(meta.status, 200);
    let text = String::from_utf8(writer.output.clone()).unwrap();
    assert!(text.starts_with("HTTP/1.1 200 OK\r\n"));
    assert!(text.contains("Content-Type: application/json; charset=utf-8\r\n"));
    assert!(text.contains("Access-Control-Allow-Origin: *\r\n"));
    let body = text.split("\r\n\r\n").nth(1).unwrap();
    let info: Value = serde_json::from_str(body).unwrap();
    assert_eq!(info["id"], "io-robot");
    assert_eq!(info["capabilities"]["ws"], false);

    // ETag/304 response over the codec.
    let mut reader = Reader {
        input: b"GET /panels/v1/assets/icon.svg HTTP/1.1\r\nIf-None-Match: \"etag-1\"\r\n\r\n".to_vec(),
        pos: 0,
    };
    let mut writer = Writer { output: Vec::new() };
    let meta = futures_executor::block_on(serve_connection(
        &mut robot,
        &mut reader,
        &mut writer,
        &mut req_buf,
        &mut resp_buf,
    ))
    .unwrap();
    assert_eq!(meta.status, 304);
    let text = String::from_utf8(writer.output).unwrap();
    assert!(text.starts_with("HTTP/1.1 304 Not Modified\r\n"));
    assert!(text.contains("ETag: \"etag-1\"\r\n"));

    // POST publish with Content-Length body.
    let mut reader = Reader {
        input: b"POST /panels/v1/publish HTTP/1.1\r\nContent-Length: 37\r\n\r\n{\"topic\":\"command\",\"payload\":{\"x\":1}}".to_vec(),
        pos: 0,
    };
    let mut writer = Writer { output: Vec::new() };
    let meta = futures_executor::block_on(serve_connection(
        &mut robot,
        &mut reader,
        &mut writer,
        &mut req_buf,
        &mut resp_buf,
    ))
    .unwrap();
    assert_eq!(meta.status, 200);
    assert_eq!(robot.state.published, 1);

    // Oversized request body is rejected by read_request.
    let mut reader = Reader {
        input: b"POST /x HTTP/1.1\r\nContent-Length: 9999\r\n\r\n".to_vec(),
        pos: 0,
    };
    let mut tiny = [0u8; 128];
    let result = futures_executor::block_on(read_request(&mut reader, &mut tiny));
    assert_eq!(result, Err(HttpIoError::TooLarge));
}
