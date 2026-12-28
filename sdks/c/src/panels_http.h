/*
 * Minimal bounded HTTP/1.1 codec used by the Arduino adapter and the POSIX
 * host/interop harness. No heap allocation; parsing is done in place.
 */
#ifndef PANELS_HTTP_H
#define PANELS_HTTP_H

#include "panels.h"

#ifdef __cplusplus
extern "C" {
#endif

#define PANELS_HTTP_MAX_HEADERS 12

typedef enum PanelsHttpParseResult {
    PANELS_HTTP_INVALID = -1,
    PANELS_HTTP_INCOMPLETE = 0,
    PANELS_HTTP_COMPLETE = 1
} PanelsHttpParseResult;

/*
 * Parse a request held in mutable `buf[0..len]`.
 *
 * Returns PANELS_HTTP_INCOMPLETE (check `required`: 0 when headers are still
 * incomplete, otherwise the total number of bytes still needed) until the full
 * header block and Content-Length body have been received. On COMPLETE, the
 * buffer has been NUL-terminated in place and `request` points into it.
 */
PanelsHttpParseResult panels_http_parse_request(uint8_t *buf, size_t len, PanelsRequest *request,
                                                PanelsHeader *headers, size_t max_headers,
                                                size_t *required);

/* Format status line, Content-Type/Length, CORS and optional ETag headers.
 * Returns header byte count, or 0 if `out_cap` is too small. */
size_t panels_http_write_head(const PanelsResponse *response, void *out, size_t out_cap);

#ifdef __cplusplus
}
#endif

#endif /* PANELS_HTTP_H */
