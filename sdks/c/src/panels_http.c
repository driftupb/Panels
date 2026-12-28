#include "panels_http.h"

static size_t h_len(const char *text)
{
    size_t length = 0;
    if (!text) return 0;
    while (text[length] != '\0') length++;
    return length;
}

static char h_lower(char c)
{
    return (c >= 'A' && c <= 'Z') ? (char)(c + ('a' - 'A')) : c;
}

static bool h_eq_ignore_case_n(const uint8_t *a, const char *b, size_t n)
{
    size_t index;
    for (index = 0; index < n; index++) {
        if (b[index] == '\0' || h_lower((char)a[index]) != h_lower(b[index])) {
            return false;
        }
    }
    return true;
}

static size_t h_find_header_end(const uint8_t *buf, size_t len, bool *found)
{
    size_t index;
    *found = false;
    for (index = 0; index + 3 < len; index++) {
        if (buf[index] == '\r' && buf[index + 1] == '\n' && buf[index + 2] == '\r' && buf[index + 3] == '\n') {
            *found = true;
            return index;
        }
    }
    return 0;
}

static size_t h_find_crlf(const uint8_t *buf, size_t start, size_t end)
{
    size_t index;
    for (index = start; index <= end; index++) {
        if (buf[index] == '\r' && buf[index + 1] == '\n') {
            return index;
        }
    }
    return (size_t)-1;
}

/* Returns 0 on success, -1 on invalid Content-Length. */
static int h_content_length(const uint8_t *buf, size_t header_end, size_t *content_length)
{
    size_t cursor = h_find_crlf(buf, 0, header_end);
    if (cursor == (size_t)-1) {
        return -1;
    }
    cursor += 2;
    *content_length = 0;
    while (cursor < header_end) {
        size_t line_end = h_find_crlf(buf, cursor, header_end);
        size_t colon;
        size_t value_start;
        size_t value_end;
        size_t value = 0;
        size_t index;
        if (line_end == (size_t)-1) {
            return -1;
        }
        colon = cursor;
        while (colon < line_end && buf[colon] != ':') colon++;
        if (colon < line_end && (colon - cursor) == 14 &&
            h_eq_ignore_case_n(buf + cursor, "content-length", 14)) {
            value_start = colon + 1;
            while (value_start < line_end && (buf[value_start] == ' ' || buf[value_start] == '\t')) value_start++;
            value_end = line_end;
            while (value_end > value_start && (buf[value_end - 1] == ' ' || buf[value_end - 1] == '\t')) value_end--;
            if (value_start == value_end) {
                return -1;
            }
            for (index = value_start; index < value_end; index++) {
                uint8_t c = buf[index];
                if (c < '0' || c > '9') {
                    return -1;
                }
                if (value > 200000000u) {
                    return -1;
                }
                value = value * 10u + (size_t)(c - '0');
            }
            *content_length = value;
        }
        cursor = line_end + 2;
    }
    return 0;
}

PanelsHttpParseResult panels_http_parse_request(uint8_t *buf, size_t len, PanelsRequest *request,
                                                PanelsHeader *headers, size_t max_headers,
                                                size_t *required)
{
    bool found = false;
    size_t header_end;
    size_t content_length = 0;
    size_t total;
    size_t request_line_end;
    size_t method_end;
    size_t target_end;
    size_t cursor;
    size_t header_count = 0;

    if (!buf || !request || !headers || !required) {
        return PANELS_HTTP_INVALID;
    }
    header_end = h_find_header_end(buf, len, &found);
    if (!found) {
        *required = 0;
        return PANELS_HTTP_INCOMPLETE;
    }
    if (h_content_length(buf, header_end, &content_length) != 0) {
        return PANELS_HTTP_INVALID;
    }
    total = header_end + 4 + content_length;
    if (total < header_end + 4) {
        return PANELS_HTTP_INVALID;
    }
    *required = total;
    if (len < total) {
        return PANELS_HTTP_INCOMPLETE;
    }

    request_line_end = h_find_crlf(buf, 0, header_end);
    if (request_line_end == (size_t)-1) {
        return PANELS_HTTP_INVALID;
    }
    method_end = 0;
    while (method_end < request_line_end && buf[method_end] != ' ') method_end++;
    if (method_end == 0 || method_end >= request_line_end) {
        return PANELS_HTTP_INVALID;
    }
    buf[method_end] = '\0';
    target_end = method_end + 1;
    while (target_end < request_line_end && buf[target_end] != ' ') target_end++;
    if (target_end == method_end + 1 || target_end >= request_line_end) {
        return PANELS_HTTP_INVALID;
    }
    buf[target_end] = '\0';
    buf[request_line_end] = '\0';

    cursor = request_line_end + 2;
    while (cursor < header_end) {
        size_t line_end = h_find_crlf(buf, cursor, header_end);
        size_t colon;
        size_t value_start;
        size_t value_end;
        if (line_end == (size_t)-1) {
            return PANELS_HTTP_INVALID;
        }
        if (line_end == cursor) {
            cursor = line_end + 2;
            continue;
        }
        if (header_count >= max_headers) {
            return PANELS_HTTP_INVALID;
        }
        colon = cursor;
        while (colon < line_end && buf[colon] != ':') colon++;
        if (colon >= line_end) {
            return PANELS_HTTP_INVALID;
        }
        buf[colon] = '\0';
        value_start = colon + 1;
        while (value_start < line_end && (buf[value_start] == ' ' || buf[value_start] == '\t')) value_start++;
        value_end = line_end;
        while (value_end > value_start && (buf[value_end - 1] == ' ' || buf[value_end - 1] == '\t')) value_end--;
        headers[header_count].name = (const char *)(buf + cursor);
        headers[header_count].value = (const char *)(buf + value_start);
        if (value_end < line_end) {
            buf[value_end] = '\0';
        } else {
            buf[line_end] = '\0';
        }
        header_count++;
        cursor = line_end + 2;
    }
    buf[header_end] = '\0';

    request->method = (const char *)(buf);
    request->target = (const char *)(buf + method_end + 1);
    request->headers = headers;
    request->header_count = header_count;
    request->body = buf + header_end + 4;
    request->body_len = content_length;
    return PANELS_HTTP_COMPLETE;
}

static const char *h_reason(uint16_t status)
{
    switch (status) {
        case 200: return "OK";
        case 204: return "No Content";
        case 304: return "Not Modified";
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 500: return "Internal Server Error";
        default: return "Response";
    }
}

size_t panels_http_write_head(const PanelsResponse *response, void *out, size_t out_cap)
{
    PanelsWriter writer;
    const char *content_type;
    if (!response || !out) {
        return 0;
    }
    content_type = (response->content_type && response->content_type[0] != '\0')
                       ? response->content_type
                       : PANELS_TEXT_CONTENT_TYPE;
    panels_writer_init(&writer, out, out_cap);
    if (!panels_writer_raw(&writer, "HTTP/1.1 ") ||
        !panels_writer_uint(&writer, response->status) ||
        !panels_writer_byte(&writer, ' ') ||
        !panels_writer_raw(&writer, h_reason(response->status)) ||
        !panels_writer_raw(&writer, "\r\nContent-Type: ") ||
        !panels_writer_raw(&writer, content_type) ||
        !panels_writer_raw(&writer, "\r\nContent-Length: ") ||
        !panels_writer_uint(&writer, response->length) ||
        !panels_writer_raw(&writer,
            "\r\nConnection: close\r\n"
            "Access-Control-Allow-Origin: *\r\n"
            "Access-Control-Allow-Headers: authorization, content-type, accept, if-none-match\r\n"
            "Access-Control-Allow-Methods: GET,POST,PATCH,PUT,DELETE,OPTIONS\r\n")) {
        return 0;
    }
    if (response->etag && response->etag[0] != '\0') {
        if (!panels_writer_raw(&writer, "ETag: ") ||
            !panels_writer_raw(&writer, response->etag) ||
            !panels_writer_raw(&writer, "\r\n")) {
            return 0;
        }
    }
    if (!panels_writer_raw(&writer, "\r\n")) {
        return 0;
    }
    (void)h_len;
    return writer.length;
}
