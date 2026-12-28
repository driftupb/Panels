/*
 * Embedded (no-malloc, no-std) Generic Panels robot SDK for Arduino and
 * other constrained C99/C++ targets.
 *
 * Contract of the MCU tier:
 *   - zero-JS declarative manifests (builtin widgets/navlets only)
 *   - HTTP polling (ws: false), batching disabled (batch: false)
 *   - none/key auth (account auth is std-tier only)
 *   - ETag static assets
 *   - compact UDP discovery beacons
 *
 * All buffers are caller-owned; the core never allocates memory.
 */
#ifndef PANELS_H
#define PANELS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define PANELS_API_VERSION 1u
#define PANELS_DEFAULT_TTL_MS 2500u
#define PANELS_JSON_CONTENT_TYPE "application/json; charset=utf-8"
#define PANELS_TEXT_CONTENT_TYPE "text/plain; charset=utf-8"

/* ------------------------------------------------------------------------- */
/* JSON writer (fixed capacity, append-only, rollback via truncate)          */
/* ------------------------------------------------------------------------- */

typedef struct PanelsWriter {
    uint8_t *buffer;
    size_t capacity;
    size_t length;
    bool overflow;
} PanelsWriter;

void panels_writer_init(PanelsWriter *writer, void *buffer, size_t capacity);
bool panels_writer_raw(PanelsWriter *writer, const char *text);
bool panels_writer_raw_len(PanelsWriter *writer, const char *text, size_t length);
bool panels_writer_byte(PanelsWriter *writer, char byte);
bool panels_writer_string(PanelsWriter *writer, const char *text);
bool panels_writer_key(PanelsWriter *writer, const char *key);
bool panels_writer_uint(PanelsWriter *writer, unsigned long value);
bool panels_writer_int(PanelsWriter *writer, long value);
bool panels_writer_bool(PanelsWriter *writer, bool value);
void panels_writer_truncate(PanelsWriter *writer, size_t length);

/* ------------------------------------------------------------------------- */
/* Device configuration                                                      */
/* ------------------------------------------------------------------------- */

typedef struct PanelsInfoConfig {
    const char *id;
    const char *name;
    const char *edition;     /* required, e.g. "Pico Edition" */
    const char *icon;        /* optional, e.g. "/panels/v1/assets/icon.svg" */
    const char *description; /* optional */
    const char *assets_version;
    uint16_t max_concurrent_requests; /* 0 => default 2 */
    uint16_t max_telemetry_hz;        /* 0 => default 5 */
} PanelsInfoConfig;

typedef struct PanelsStaticFile {
    /* File name under /panels/v1/assets/ (no slashes), e.g. "icon.svg". */
    const char *name;
    const uint8_t *content;
    size_t content_len;
    const char *content_type; /* static string, e.g. "image/svg+xml" */
    const char *etag;         /* optional, typically a quoted string */
} PanelsStaticFile;

typedef struct PanelsAssetSpec {
    const char *path; /* "/panels/v1/assets/..." */
    const char *kind; /* bundle | style | icon | static */
    const char *etag; /* optional */
    const char *sha256; /* optional 64 hex chars */
    long size; /* < 0 => omitted */
} PanelsAssetSpec;

typedef struct PanelsComponentSpec {
    const char *id;
    const char *name;
    const char *builtin; /* telemetry | plot | controls | joystick | workspaces | connection | badge */
    const char *config_json; /* optional raw JSON object */
    uint16_t min_w; /* 0 => omitted (widgets only) */
    uint16_t min_h;
    uint16_t max_w;
    uint16_t max_h;
    const char *const *topics;
    size_t topic_count;
} PanelsComponentSpec;

typedef struct PanelsTemplateGroup {
    uint16_t x;
    uint16_t y;
    uint16_t w;
    uint16_t h;
    const char *const *widget_ids;
    size_t widget_count;
} PanelsTemplateGroup;

typedef struct PanelsTemplateSpec {
    const char *name;
    const PanelsTemplateGroup *groups;
    size_t group_count;
    const char *const *navlet_ids;
    size_t navlet_count;
} PanelsTemplateSpec;

typedef struct PanelsManifestSpec {
    const char *assets_version;
    const char *assets_base_url; /* optional */
    const PanelsAssetSpec *assets;
    size_t asset_count;
    const PanelsComponentSpec *widgets;
    size_t widget_count;
    const PanelsComponentSpec *navlets;
    size_t navlet_count;
    const PanelsTemplateSpec *templates;
    size_t template_count;
    const char *settings_schema_json; /* optional raw JSON object */
} PanelsManifestSpec;

typedef struct PanelsBeaconOptions {
    uint16_t port;
    const char *host; /* optional */
    const char *path; /* optional */
    uint32_t ttl_ms;  /* 0 => PANELS_DEFAULT_TTL_MS */
} PanelsBeaconOptions;

/* ------------------------------------------------------------------------- */
/* HTTP transport-neutral core                                               */
/* ------------------------------------------------------------------------- */

typedef struct PanelsHeader {
    const char *name;
    const char *value;
} PanelsHeader;

typedef struct PanelsRequest {
    const char *method;
    const char *target;
    const PanelsHeader *headers;
    size_t header_count;
    const uint8_t *body;
    size_t body_len;
} PanelsRequest;

typedef struct PanelsResponse {
    uint16_t status;
    const char *content_type;
    size_t length;
    const char *etag; /* borrowed from the static file config, or NULL */
} PanelsResponse;

typedef struct PanelsDeviceCallbacks {
    void *user;
    /* Append the settings JSON object to writer. Optional; default "{}". */
    bool (*write_settings)(void *user, PanelsWriter *writer);
    /* Called with the raw JSON body of PATCH /panels/v1/settings. */
    void (*on_settings_patch)(void *user, const uint8_t *body, size_t body_len);
    /* Append a raw JSON value for a polled topic. Return true when written;
     * return false (without writing) to omit unknown topics. */
    bool (*write_topic)(void *user, const char *topic, PanelsWriter *writer);
    /* Called with the raw JSON payload of POST /panels/v1/publish. */
    void (*on_publish)(void *user, const char *topic, const uint8_t *payload, size_t payload_len);
} PanelsDeviceCallbacks;

typedef struct PanelsDevice {
    PanelsInfoConfig info;
    PanelsManifestSpec manifest;
    const PanelsStaticFile *files;
    size_t file_count;
    const char *auth_key; /* NULL/empty => auth mode "none"; otherwise "key" */
    PanelsDeviceCallbacks callbacks;
} PanelsDevice;

/* Builders. Each returns the number of bytes written, or 0 on overflow. */
bool panels_info_json(const PanelsDevice *device, PanelsWriter *writer);
bool panels_manifest_json(const PanelsManifestSpec *manifest, PanelsWriter *writer);
bool panels_beacon_json(const PanelsDevice *device, const PanelsBeaconOptions *options, PanelsWriter *writer);

size_t panels_write_info(const PanelsDevice *device, void *out, size_t out_cap);
size_t panels_write_manifest(const PanelsManifestSpec *manifest, void *out, size_t out_cap);
size_t panels_write_beacon(const PanelsDevice *device, const PanelsBeaconOptions *options, void *out, size_t out_cap);

/*
 * Handle one Panels HTTP request. The response body is written into `out`
 * (up to `out_cap` bytes); metadata is returned in PanelsResponse. `etag`
 * may point into device configuration and stays valid for the device lifetime.
 */
PanelsResponse panels_device_handle(PanelsDevice *device, const PanelsRequest *request, void *out, size_t out_cap);

/* JSON field extraction helpers for callbacks (no full parser required). */
bool panels_json_string_field(const uint8_t *body, size_t body_len, const char *key,
                              char *out, size_t out_cap, size_t *out_len);
bool panels_json_raw_field(const uint8_t *body, size_t body_len, const char *key,
                           const uint8_t **value, size_t *value_len);

#ifdef __cplusplus
}
#endif

#endif /* PANELS_H */
