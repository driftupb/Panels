//! Minimal bounded HTTP/1.1 codec over `embedded-io-async` (works with
//! Embassy TCP sockets, `picoserve`, or any embedded-io transport).

use crate::{EmbeddedRobot, HttpRequest, ResponseMeta, TEXT_CONTENT_TYPE};
use core::fmt::{self, Write as FmtWrite};
use embedded_io_async::{Error as IoErrorTrait, ErrorKind, Read, Write};

pub const MAX_HEADERS: usize = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpIoError {
    UnexpectedEof,
    TooLarge,
    BadRequest,
    Io(ErrorKind),
}

pub struct ParsedHttpRequest<'a> {
    pub method: &'a str,
    pub target: &'a str,
    pub headers: [(&'a str, &'a str); MAX_HEADERS],
    pub header_count: usize,
    pub body: &'a [u8],
}

impl<'a> ParsedHttpRequest<'a> {
    pub fn headers_slice(&self) -> &[(&'a str, &'a str)] {
        &self.headers[..self.header_count]
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|window| window == b"\r\n\r\n")
}

fn parse_content_length(header_bytes: &[u8]) -> usize {
    let text = match core::str::from_utf8(header_bytes) {
        Ok(text) => text,
        Err(_) => return 0,
    };
    for line in text.split("\r\n").skip(1) {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                return value.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }
    0
}

/// Parse a complete HTTP/1.1 request from `buf`.
pub fn parse_request(buf: &[u8]) -> Result<ParsedHttpRequest<'_>, HttpIoError> {
    let header_end = find_header_end(buf).ok_or(HttpIoError::BadRequest)?;
    let head = core::str::from_utf8(&buf[..header_end]).map_err(|_| HttpIoError::BadRequest)?;
    let mut lines = head.split("\r\n");
    let request_line = lines.next().ok_or(HttpIoError::BadRequest)?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().ok_or(HttpIoError::BadRequest)?;
    let target = parts.next().ok_or(HttpIoError::BadRequest)?;
    let mut headers = [("", ""); MAX_HEADERS];
    let mut header_count = 0usize;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if header_count >= MAX_HEADERS {
            return Err(HttpIoError::TooLarge);
        }
        headers[header_count] = (name.trim(), value.trim());
        header_count += 1;
    }
    let content_length = parse_content_length(&buf[..header_end]);
    let body_start = header_end + 4;
    let body_end = body_start
        .checked_add(content_length)
        .ok_or(HttpIoError::TooLarge)?;
    if body_end > buf.len() {
        return Err(HttpIoError::UnexpectedEof);
    }
    Ok(ParsedHttpRequest {
        method,
        target,
        headers,
        header_count,
        body: &buf[body_start..body_end],
    })
}

/// Read a single HTTP/1.1 request (headers + Content-Length body) into `buf`.
pub async fn read_request<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<usize, HttpIoError>
where
    R::Error: IoErrorTrait,
{
    let mut length = 0usize;
    let header_end = loop {
        if let Some(index) = find_header_end(&buf[..length]) {
            break index;
        }
        if length >= buf.len() {
            return Err(HttpIoError::TooLarge);
        }
        let read = reader
            .read(&mut buf[length..])
            .await
            .map_err(|error| HttpIoError::Io(error.kind()))?;
        if read == 0 {
            return Err(HttpIoError::UnexpectedEof);
        }
        length += read;
    };
    let content_length = parse_content_length(&buf[..header_end]);
    let total = header_end + 4 + content_length;
    if total > buf.len() {
        return Err(HttpIoError::TooLarge);
    }
    while length < total {
        let read = reader
            .read(&mut buf[length..total])
            .await
            .map_err(|error| HttpIoError::Io(error.kind()))?;
        if read == 0 {
            return Err(HttpIoError::UnexpectedEof);
        }
        length += read;
    }
    Ok(total)
}

struct StackString<const N: usize> {
    buf: [u8; N],
    len: usize,
}

impl<const N: usize> StackString<N> {
    fn new() -> Self {
        Self {
            buf: [0; N],
            len: 0,
        }
    }

    fn as_bytes(&self) -> &[u8] {
        &self.buf[..self.len]
    }
}

impl<const N: usize> FmtWrite for StackString<N> {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        let bytes = s.as_bytes();
        if self.len + bytes.len() > N {
            return Err(fmt::Error);
        }
        self.buf[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
        Ok(())
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        304 => "Not Modified",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        500 => "Internal Server Error",
        _ => "Response",
    }
}

async fn write_all<W: Write>(writer: &mut W, bytes: &[u8]) -> Result<(), HttpIoError>
where
    W::Error: IoErrorTrait,
{
    writer
        .write_all(bytes)
        .await
        .map_err(|error| HttpIoError::Io(error.kind()))
}

/// Write an HTTP/1.1 response (Connection: close, CORS + ETag headers).
pub async fn write_response<W: Write>(
    writer: &mut W,
    meta: &ResponseMeta<'_>,
    body: &[u8],
) -> Result<(), HttpIoError>
where
    W::Error: IoErrorTrait,
{
    let mut line = StackString::<64>::new();
    let _ = write!(line, "HTTP/1.1 {} {}\r\n", meta.status, reason_phrase(meta.status));
    write_all(writer, line.as_bytes()).await?;

    let mut header = StackString::<448>::new();
    let _ = write!(
        header,
        "Content-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: authorization, content-type, accept, if-none-match\r\nAccess-Control-Allow-Methods: GET,POST,PATCH,PUT,DELETE,OPTIONS\r\n",
        if meta.content_type.is_empty() { TEXT_CONTENT_TYPE } else { meta.content_type },
        meta.length
    );
    if let Some(etag) = meta.etag {
        let _ = write!(header, "ETag: {}\r\n", etag);
    }
    // Append terminating CRLF through the same bounded buffer.
    if header.len + 2 <= 448 {
        header.buf[header.len] = b'\r';
        header.buf[header.len + 1] = b'\n';
        header.len += 2;
    }
    write_all(writer, header.as_bytes()).await?;
    let length = meta.length.min(body.len());
    write_all(writer, &body[..length]).await?;
    writer
        .flush()
        .await
        .map_err(|error| HttpIoError::Io(error.kind()))
}

/// Read one request, dispatch it through the embedded robot and write the response.
pub async fn serve_connection<R, W, C>(
    robot: &mut EmbeddedRobot<'_, C>,
    reader: &mut R,
    writer: &mut W,
    request_buf: &mut [u8],
    response_buf: &mut [u8],
) -> Result<ResponseMeta<'static>, HttpIoError>
where
    R: Read,
    W: Write,
    R::Error: IoErrorTrait,
    W::Error: IoErrorTrait,
{
    let length = read_request(reader, request_buf).await?;
    let parsed = parse_request(&request_buf[..length])?;
    let request = HttpRequest {
        method: parsed.method,
        target: parsed.target,
        headers: parsed.headers_slice(),
        body: parsed.body,
    };
    // The response metadata borrows the etag from robot config; copy it out of the
    // borrowed response so callers can keep using the robot afterwards.
    let meta = robot.handle(&request, response_buf);
    let response_len = meta.length;
    write_response(writer, &meta, &response_buf[..response_len]).await?;
    Ok(ResponseMeta {
        status: meta.status,
        content_type: meta.content_type,
        length: response_len,
        etag: None,
    })
}
