#include "panels.h"

/* ------------------------------------------------------------------------- */
/* Small string/byte helpers (no libc allocation, minimal dependencies)       */
/* ------------------------------------------------------------------------- */

static size_t p_len(const char *text)
{
    size_t length = 0;
    if (!text) {
        return 0;
    }
    while (text[length] != '\0') {
        length++;
    }
    return length;
}

static bool p_eq(const char *a, const char *b)
{
    size_t index = 0;
    if (!a || !b) {
        return false;
    }
    while (a[index] != '\0' && b[index] != '\0') {
        if (a[index] != b[index]) {
            return false;
        }
        index++;
    }
    return a[index] == b[index];
}

static char p_lower(char c)
{
    return (c >= 'A' && c <= 'Z') ? (char)(c + ('a' - 'A')) : c;
}

static bool p_eq_ignore_case_n(const char *a, const char *b, size_t n)
{
    size_t index = 0;
    if (!a || !b) {
        return false;
    }
    for (index = 0; index < n; index++) {
        if (a[index] == '\0' || b[index] == '\0') {
            return false;
        }
        if (p_lower(a[index]) != p_lower(b[index])) {
            return false;
        }
    }
    return true;
}

static bool p_eq_ignore_case(const char *a, const char *b)
{
    size_t index = 0;
    if (!a || !b) {
        return false;
    }
    while (a[index] != '\0' && b[index] != '\0') {
        if (p_lower(a[index]) != p_lower(b[index])) {
            return false;
        }
        index++;
    }
    return a[index] == b[index];
}

static bool p_is_space(char c)
{
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

static bool p_path_eq(const char *target, size_t target_len, const char *path)
{
    size_t index = 0;
    if (!path) {
        return false;
    }
    while (index < target_len && path[index] != '\0') {
        if (target[index] != path[index]) {
            return false;
        }
        index++;
    }
    return index == target_len && path[index] == '\0';
}

static bool p_path_starts_with(const char *target, size_t target_len, const char *prefix, size_t prefix_len)
{
    size_t index = 0;
    if (target_len < prefix_len) {
        return false;
    }
    for (index = 0; index < prefix_len; index++) {
        if (target[index] != prefix[index]) {
            return false;
        }
    }
    return true;
}

/* ------------------------------------------------------------------------- */
/* JSON writer                                                               */
/* ------------------------------------------------------------------------- */

void panels_writer_init(PanelsWriter *writer, void *buffer, size_t capacity)
{
    writer->buffer = (uint8_t *)buffer;
    writer->capacity = capacity;
    writer->length = 0;
    writer->overflow = false;
}

static bool p_reserve(PanelsWriter *writer, size_t count)
{
    if (writer->overflow) {
        return false;
    }
    if (count > writer->capacity - writer->length) {
        writer->overflow = true;
        return false;
    }
    return true;
}

bool panels_writer_raw_len(PanelsWriter *writer, const char *text, size_t length)
{
    size_t index = 0;
    if (!writer || (!text && length > 0)) {
        return false;
    }
    if (!p_reserve(writer, length)) {
        return false;
    }
    for (index = 0; index < length; index++) {
        writer->buffer[writer->length + index] = (uint8_t)text[index];
    }
    writer->length += length;
    return true;
}

bool panels_writer_raw(PanelsWriter *writer, const char *text)
{
    if (!writer || !text) {
        return false;
    }
    return panels_writer_raw_len(writer, text, p_len(text));
}

bool panels_writer_byte(PanelsWriter *writer, char byte)
{
    if (!writer || !p_reserve(writer, 1)) {
        return false;
    }
    writer->buffer[writer->length] = (uint8_t)byte;
    writer->length++;
    return true;
}

static bool p_writer_hex_escape(PanelsWriter *writer, unsigned int byte)
{
    static const char hex[] = "0123456789abcdef";
    if (!p_reserve(writer, 6)) {
        return false;
    }
    writer->buffer[writer->length++] = (uint8_t)'\\';
    writer->buffer[writer->length++] = (uint8_t)'u';
    writer->buffer[writer->length++] = (uint8_t)'0';
    writer->buffer[writer->length++] = (uint8_t)'0';
    writer->buffer[writer->length++] = (uint8_t)hex[(byte >> 4) & 0x0F];
    writer->buffer[writer->length++] = (uint8_t)hex[byte & 0x0F];
    return true;
}

bool panels_writer_string(PanelsWriter *writer, const char *text)
{
    size_t index = 0;
    if (!writer) {
        return false;
    }
    if (!text) {
        text = "";
    }
    if (!panels_writer_byte(writer, '"')) {
        return false;
    }
    while (text[index] != '\0') {
        unsigned char c = (unsigned char)text[index];
        switch (c) {
            case '"':
                if (!panels_writer_raw_len(writer, "\\\"", 2)) {
                    return false;
                }
                break;
            case '\\':
                if (!panels_writer_raw_len(writer, "\\\\", 2)) {
                    return false;
                }
                break;
            case '\n':
                if (!panels_writer_raw_len(writer, "\\n", 2)) {
                    return false;
                }
                break;
            case '\r':
                if (!panels_writer_raw_len(writer, "\\r", 2)) {
                    return false;
                }
                break;
            case '\t':
                if (!panels_writer_raw_len(writer, "\\t", 2)) {
                    return false;
                }
                break;
            case '\b':
                if (!panels_writer_raw_len(writer, "\\b", 2)) {
                    return false;
                }
                break;
            case '\f':
                if (!panels_writer_raw_len(writer, "\\f", 2)) {
                    return false;
                }
                break;
            default:
                if (c < 0x20) {
                    if (!p_writer_hex_escape(writer, c)) {
                        return false;
                    }
                } else if (!panels_writer_byte(writer, (char)c)) {
                    return false;
                }
                break;
        }
        index++;
    }
    return panels_writer_byte(writer, '"');
}

bool panels_writer_key(PanelsWriter *writer, const char *key)
{
    if (!panels_writer_string(writer, key)) {
        return false;
    }
    return panels_writer_byte(writer, ':');
}

bool panels_writer_uint(PanelsWriter *writer, unsigned long value)
{
    char digits[24];
    size_t count = 0;
    if (!writer) {
        return false;
    }
    if (value == 0) {
        digits[count++] = '0';
    } else {
        while (value > 0) {
            digits[count++] = (char)('0' + (value % 10));
            value /= 10;
        }
    }
    if (!p_reserve(writer, count)) {
        return false;
    }
    while (count > 0) {
        count--;
        writer->buffer[writer->length++] = (uint8_t)digits[count];
    }
    return true;
}

bool panels_writer_int(PanelsWriter *writer, long value)
{
    unsigned long magnitude;
    if (!writer) {
        return false;
    }
    if (value < 0) {
        if (!panels_writer_byte(writer, '-')) {
            return false;
        }
        magnitude = (unsigned long)(-(value + 1));
        magnitude += 1UL;
    } else {
        magnitude = (unsigned long)value;
    }
    return panels_writer_uint(writer, magnitude);
}

bool panels_writer_bool(PanelsWriter *writer, bool value)
{
    return panels_writer_raw(writer, value ? "true" : "false");
}

void panels_writer_truncate(PanelsWriter *writer, size_t length)
{
    if (writer && length <= writer->length) {
        writer->length = length;
    }
}

static bool p_str_field(PanelsWriter *writer, const char *key, const char *value)
{
    return panels_writer_key(writer, key) && panels_writer_string(writer, value ? value : "");
}

static bool p_uint_field(PanelsWriter *writer, const char *key, unsigned long value)
{
    return panels_writer_key(writer, key) && panels_writer_uint(writer, value);
}

static bool p_raw_field(PanelsWriter *writer, const char *key, const char *raw)
{
    if (!raw || raw[0] == '\0') {
        return true;
    }
    return panels_writer_key(writer, key) && panels_writer_raw(writer, raw);
}

/* ------------------------------------------------------------------------- */
/* Info / manifest / beacon builders                                         */
/* ------------------------------------------------------------------------- */

static const char *p_effective_auth_mode(const PanelsDevice *device)
{
    return (device->auth_key && device->auth_key[0] != '\0') ? "key" : "none";
}

bool panels_info_json(const PanelsDevice *device, PanelsWriter *writer)
{
    unsigned long max_concurrent;
    unsigned long max_telemetry;
    if (!device || !writer) {
        return false;
    }
    max_concurrent = device->info.max_concurrent_requests ? device->info.max_concurrent_requests : 6u;
    max_telemetry = device->info.max_telemetry_hz ? device->info.max_telemetry_hz : 60u;

    if (!panels_writer_byte(writer, '{')) return false;
    if (!p_str_field(writer, "id", device->info.id)) return false;
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "name", device->info.name)) return false;
    if (device->info.icon && device->info.icon[0] != '\0') {
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "icon", device->info.icon)) return false;
    }
    if (device->info.description && device->info.description[0] != '\0') {
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "description", device->info.description)) return false;
    }
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "transport", "http")) return false;
    if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "protocolVersion", PANELS_API_VERSION)) return false;
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "assetsVersion", device->info.assets_version)) return false;
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "edition", device->info.edition)) return false;
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "auth")) return false;
    if (!panels_writer_byte(writer, '{') || !p_str_field(writer, "mode", p_effective_auth_mode(device)) || !panels_writer_byte(writer, '}')) return false;
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "capabilities")) return false;
    if (!panels_writer_raw(writer, "{\"ws\":false,\"batch\":false,\"settings\":true,\"declarativeOnly\":true}")) return false;
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "limits")) return false;
    if (!panels_writer_byte(writer, '{')) return false;
    if (!p_uint_field(writer, "maxConcurrentRequests", max_concurrent)) return false;
    if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "maxTelemetryHz", max_telemetry)) return false;
    if (!panels_writer_byte(writer, '}')) return false;
    return panels_writer_byte(writer, '}');
}

static bool p_write_string_array(PanelsWriter *writer, const char *const *items, size_t count)
{
    size_t index;
    if (!panels_writer_byte(writer, '[')) return false;
    for (index = 0; index < count; index++) {
        if (index > 0 && !panels_writer_byte(writer, ',')) return false;
        if (!panels_writer_string(writer, items && items[index] ? items[index] : "")) return false;
    }
    return panels_writer_byte(writer, ']');
}

static bool p_write_components(PanelsWriter *writer, const PanelsComponentSpec *components, size_t count, bool is_widget)
{
    size_t index;
    if (!panels_writer_byte(writer, '[')) return false;
    for (index = 0; index < count; index++) {
        const PanelsComponentSpec *component = &components[index];
        if (index > 0 && !panels_writer_byte(writer, ',')) return false;
        if (!panels_writer_byte(writer, '{')) return false;
        if (!p_str_field(writer, "id", component->id)) return false;
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "name", component->name)) return false;
        if (component->builtin && component->builtin[0] != '\0') {
            if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "builtin", component->builtin)) return false;
        }
        if (component->config_json && component->config_json[0] != '\0') {
            if (!panels_writer_byte(writer, ',') || !p_raw_field(writer, "config", component->config_json)) return false;
        }
        if (is_widget) {
            if (component->min_w > 0) {
                if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "minW", component->min_w)) return false;
            }
            if (component->min_h > 0) {
                if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "minH", component->min_h)) return false;
            }
            if (component->max_w > 0) {
                if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "maxW", component->max_w)) return false;
            }
            if (component->max_h > 0) {
                if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "maxH", component->max_h)) return false;
            }
        }
        if (component->topics && component->topic_count > 0) {
            if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "topics")) return false;
            if (!p_write_string_array(writer, component->topics, component->topic_count)) return false;
        }
        if (!panels_writer_byte(writer, '}')) return false;
    }
    return panels_writer_byte(writer, ']');
}

bool panels_manifest_json(const PanelsManifestSpec *manifest, PanelsWriter *writer)
{
    size_t index;
    if (!manifest || !writer) {
        return false;
    }
    if (!panels_writer_byte(writer, '{')) return false;
    if (!p_str_field(writer, "assetsVersion", manifest->assets_version)) return false;
    if (manifest->assets_base_url && manifest->assets_base_url[0] != '\0') {
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "assetsBaseUrl", manifest->assets_base_url)) return false;
    }
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "assets")) return false;
    if (!panels_writer_byte(writer, '[')) return false;
    for (index = 0; index < manifest->asset_count; index++) {
        const PanelsAssetSpec *asset = &manifest->assets[index];
        if (index > 0 && !panels_writer_byte(writer, ',')) return false;
        if (!panels_writer_byte(writer, '{')) return false;
        if (!p_str_field(writer, "path", asset->path)) return false;
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "kind", asset->kind)) return false;
        if (asset->sha256 && asset->sha256[0] != '\0') {
            if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "sha256", asset->sha256)) return false;
        }
        if (asset->etag && asset->etag[0] != '\0') {
            if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "etag", asset->etag)) return false;
        }
        if (asset->size >= 0) {
            if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "size", (unsigned long)asset->size)) return false;
        }
        if (!panels_writer_byte(writer, '}')) return false;
    }
    if (!panels_writer_byte(writer, ']')) return false;
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "widgets")) return false;
    if (!p_write_components(writer, manifest->widgets, manifest->widget_count, true)) return false;
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "navlets")) return false;
    if (!p_write_components(writer, manifest->navlets, manifest->navlet_count, false)) return false;
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "templates")) return false;
    if (!panels_writer_byte(writer, '[')) return false;
    for (index = 0; index < manifest->template_count; index++) {
        const PanelsTemplateSpec *template_spec = &manifest->templates[index];
        size_t group_index;
        size_t navlet_index;
        if (index > 0 && !panels_writer_byte(writer, ',')) return false;
        if (!panels_writer_byte(writer, '{')) return false;
        if (!p_str_field(writer, "name", template_spec->name)) return false;
        if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "widgets")) return false;
        if (!panels_writer_byte(writer, '[')) return false;
        for (group_index = 0; group_index < template_spec->group_count; group_index++) {
            const PanelsTemplateGroup *group = &template_spec->groups[group_index];
            size_t widget_index;
            if (group_index > 0 && !panels_writer_byte(writer, ',')) return false;
            if (!panels_writer_byte(writer, '{')) return false;
            if (!p_uint_field(writer, "x", group->x)) return false;
            if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "y", group->y)) return false;
            if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "w", group->w)) return false;
            if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "h", group->h)) return false;
            if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "widgets")) return false;
            if (!panels_writer_byte(writer, '[')) return false;
            for (widget_index = 0; widget_index < group->widget_count; widget_index++) {
                if (widget_index > 0 && !panels_writer_byte(writer, ',')) return false;
                if (!panels_writer_byte(writer, '{')) return false;
                if (!p_str_field(writer, "widgetID", group->widget_ids[widget_index])) return false;
                if (!panels_writer_byte(writer, '}')) return false;
            }
            if (!panels_writer_byte(writer, ']')) return false;
            if (!panels_writer_byte(writer, '}')) return false;
        }
        if (!panels_writer_byte(writer, ']')) return false;
        if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "navlets")) return false;
        if (!panels_writer_byte(writer, '[')) return false;
        for (navlet_index = 0; navlet_index < template_spec->navlet_count; navlet_index++) {
            if (navlet_index > 0 && !panels_writer_byte(writer, ',')) return false;
            if (!panels_writer_byte(writer, '{')) return false;
            if (!p_str_field(writer, "navletID", template_spec->navlet_ids[navlet_index])) return false;
            if (!panels_writer_byte(writer, '}')) return false;
        }
        if (!panels_writer_byte(writer, ']')) return false;
        if (!panels_writer_byte(writer, '}')) return false;
    }
    if (!panels_writer_byte(writer, ']')) return false;
    if (manifest->settings_schema_json && manifest->settings_schema_json[0] != '\0') {
        if (!panels_writer_byte(writer, ',') || !p_raw_field(writer, "settingsSchema", manifest->settings_schema_json)) return false;
    }
    return panels_writer_byte(writer, '}');
}

static bool p_write_effective_capabilities(PanelsWriter *writer)
{
    return panels_writer_raw(writer, "{\"ws\":false,\"batch\":false,\"settings\":true,\"declarativeOnly\":true}");
}

static bool p_write_limits(PanelsWriter *writer, const PanelsDevice *device)
{
    unsigned long max_concurrent = device->info.max_concurrent_requests ? device->info.max_concurrent_requests : 6u;
    unsigned long max_telemetry = device->info.max_telemetry_hz ? device->info.max_telemetry_hz : 60u;
    if (!panels_writer_byte(writer, '{')) return false;
    if (!p_uint_field(writer, "maxConcurrentRequests", max_concurrent)) return false;
    if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "maxTelemetryHz", max_telemetry)) return false;
    return panels_writer_byte(writer, '}');
}

bool panels_beacon_json(const PanelsDevice *device, const PanelsBeaconOptions *options, PanelsWriter *writer)
{
    unsigned long ttl;
    if (!device || !options || !writer) {
        return false;
    }
    ttl = options->ttl_ms ? options->ttl_ms : PANELS_DEFAULT_TTL_MS;
    if (!panels_writer_byte(writer, '{')) return false;
    if (!p_str_field(writer, "t", "panels.beacon")) return false;
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "id", device->info.id)) return false;
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "name", device->info.name)) return false;
    if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "port", options->port)) return false;
    if (options->host && options->host[0] != '\0') {
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "host", options->host)) return false;
    }
    if (options->path && options->path[0] != '\0') {
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "path", options->path)) return false;
    }
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "transport", "http")) return false;
    if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "protocolVersion", PANELS_API_VERSION)) return false;
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "assetsVersion", device->info.assets_version)) return false;
    if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "edition", device->info.edition)) return false;
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "auth")) return false;
    if (!panels_writer_byte(writer, '{') || !p_str_field(writer, "mode", p_effective_auth_mode(device)) || !panels_writer_byte(writer, '}')) return false;
    if (device->info.icon && device->info.icon[0] != '\0') {
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "icon", device->info.icon)) return false;
    }
    if (device->info.description && device->info.description[0] != '\0') {
        if (!panels_writer_byte(writer, ',') || !p_str_field(writer, "description", device->info.description)) return false;
    }
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "capabilities")) return false;
    if (!p_write_effective_capabilities(writer)) return false;
    if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, "limits")) return false;
    if (!p_write_limits(writer, device)) return false;
    if (!panels_writer_byte(writer, ',') || !p_uint_field(writer, "ttlMs", ttl)) return false;
    return panels_writer_byte(writer, '}');
}

size_t panels_write_info(const PanelsDevice *device, void *out, size_t out_cap)
{
    PanelsWriter writer;
    panels_writer_init(&writer, out, out_cap);
    if (!panels_info_json(device, &writer)) {
        return 0;
    }
    return writer.length;
}

size_t panels_write_manifest(const PanelsManifestSpec *manifest, void *out, size_t out_cap)
{
    PanelsWriter writer;
    panels_writer_init(&writer, out, out_cap);
    if (!panels_manifest_json(manifest, &writer)) {
        return 0;
    }
    return writer.length;
}

size_t panels_write_beacon(const PanelsDevice *device, const PanelsBeaconOptions *options, void *out, size_t out_cap)
{
    PanelsWriter writer;
    panels_writer_init(&writer, out, out_cap);
    if (!panels_beacon_json(device, options, &writer)) {
        return 0;
    }
    return writer.length;
}

/* ------------------------------------------------------------------------- */
/* JSON field extractors                                                     */
/* ------------------------------------------------------------------------- */

static size_t p_skip_string(const uint8_t *body, size_t len, size_t start)
{
    size_t index = start;
    if (index >= len || body[index] != '"') {
        return len + 1;
    }
    index++;
    while (index < len) {
        uint8_t c = body[index];
        if (c == '\\') {
            index += 2;
            continue;
        }
        if (c == '"') {
            return index + 1;
        }
        index++;
    }
    return len + 1;
}

static size_t p_scan_value(const uint8_t *body, size_t len, size_t start)
{
    size_t index = start;
    uint8_t first;
    if (index >= len) {
        return len + 1;
    }
    first = body[index];
    if (first == '"') {
        return p_skip_string(body, len, index);
    }
    if (first == '{' || first == '[') {
        int depth = 0;
        while (index < len) {
            uint8_t c = body[index];
            if (c == '"') {
                size_t next = p_skip_string(body, len, index);
                if (next > len) {
                    return len + 1;
                }
                index = next;
                continue;
            }
            if (c == '{' || c == '[') {
                depth++;
            } else if (c == '}' || c == ']') {
                depth--;
                if (depth == 0) {
                    return index + 1;
                }
            }
            index++;
        }
        return len + 1;
    }
    while (index < len) {
        uint8_t c = body[index];
        if (c == ',' || c == '}' || c == ']' || p_is_space((char)c)) {
            break;
        }
        index++;
    }
    return index;
}

static bool p_find_json_field(const uint8_t *body, size_t body_len, const char *key,
                              const uint8_t **value, size_t *value_len)
{
    size_t key_len;
    size_t index = 0;
    if (!body || !key) {
        return false;
    }
    key_len = p_len(key);
    while (index < body_len && p_is_space((char)body[index])) index++;
    if (index >= body_len || body[index] != '{') {
        return false;
    }
    index++;
    while (index < body_len) {
        size_t key_start;
        size_t key_end;
        size_t scan;
        while (index < body_len && p_is_space((char)body[index])) index++;
        if (index >= body_len) return false;
        if (body[index] == ',' || body[index] == '}') {
            if (body[index] == '}') return false;
            index++;
            continue;
        }
        if (body[index] != '"') return false;
        key_start = index + 1;
        key_end = p_skip_string(body, body_len, index);
        if (key_end > body_len) return false;
        index = key_end;
        while (index < body_len && p_is_space((char)body[index])) index++;
        if (index >= body_len || body[index] != ':') return false;
        index++;
        while (index < body_len && p_is_space((char)body[index])) index++;
        scan = p_scan_value(body, body_len, index);
        if (scan > body_len) return false;
        if ((key_end - key_start - 1) == key_len) {
            size_t k = 0;
            bool match = true;
            for (k = 0; k < key_len; k++) {
                if (body[key_start + k] != (uint8_t)key[k]) {
                    match = false;
                    break;
                }
            }
            if (match) {
                *value = body + index;
                *value_len = scan - index;
                return true;
            }
        }
        index = scan;
    }
    return false;
}

static int p_hex_value(uint8_t c)
{
    if (c >= '0' && c <= '9') return (int)(c - '0');
    if (c >= 'a' && c <= 'f') return (int)(c - 'a') + 10;
    if (c >= 'A' && c <= 'F') return (int)(c - 'A') + 10;
    return -1;
}

bool panels_json_string_field(const uint8_t *body, size_t body_len, const char *key,
                              char *out, size_t out_cap, size_t *out_len)
{
    const uint8_t *value = NULL;
    size_t value_len = 0;
    size_t index;
    size_t written = 0;
    if (!out || out_cap == 0 || !panels_json_raw_field(body, body_len, key, &value, &value_len)) {
        return false;
    }
    if (value_len < 2 || value[0] != '"') {
        return false;
    }
    index = 1;
    while (index < value_len) {
        uint8_t c = value[index];
        if (c == '"') {
            if (written >= out_cap) {
                return false;
            }
            out[written] = '\0';
            if (out_len) {
                *out_len = written;
            }
            return true;
        }
        if (c == '\\') {
            index++;
            if (index >= value_len) {
                return false;
            }
            switch (value[index]) {
                case '"': c = '"'; break;
                case '\\': c = '\\'; break;
                case '/': c = '/'; break;
                case 'b': c = '\b'; break;
                case 'f': c = '\f'; break;
                case 'n': c = '\n'; break;
                case 'r': c = '\r'; break;
                case 't': c = '\t'; break;
                case 'u': {
                    int h0;
                    int h1;
                    int h2;
                    int h3;
                    unsigned int code;
                    if (index + 4 >= value_len) {
                        return false;
                    }
                    h0 = p_hex_value(value[index + 1]);
                    h1 = p_hex_value(value[index + 2]);
                    h2 = p_hex_value(value[index + 3]);
                    h3 = p_hex_value(value[index + 4]);
                    if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) {
                        return false;
                    }
                    code = (unsigned int)((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
                    c = code <= 0x7F ? (uint8_t)code : (uint8_t)'?';
                    index += 4;
                    break;
                }
                default: c = value[index]; break;
            }
        }
        if (written + 1 >= out_cap) {
            return false;
        }
        out[written++] = (char)c;
        index++;
    }
    return false;
}

bool panels_json_raw_field(const uint8_t *body, size_t body_len, const char *key,
                           const uint8_t **value, size_t *value_len)
{
    if (!value || !value_len) {
        return false;
    }
    return p_find_json_field(body, body_len, key, value, value_len);
}

/* ------------------------------------------------------------------------- */
/* HTTP core                                                                 */
/* ------------------------------------------------------------------------- */

static PanelsResponse p_error(void *out, size_t out_cap, uint16_t status, const char *message)
{
    PanelsWriter writer;
    PanelsResponse response;
    panels_writer_init(&writer, out, out_cap);
    if (!panels_writer_raw(&writer, "{\"error\":") ||
        !panels_writer_string(&writer, message) ||
        !panels_writer_byte(&writer, '}')) {
        response.status = 500;
        response.content_type = PANELS_TEXT_CONTENT_TYPE;
        response.length = 0;
        response.etag = NULL;
        return response;
    }
    response.status = status;
    response.content_type = PANELS_JSON_CONTENT_TYPE;
    response.length = writer.length;
    response.etag = NULL;
    return response;
}

static PanelsResponse p_ok_writer(void *out, size_t out_cap, PanelsWriter *writer)
{
    PanelsResponse response;
    if (writer->overflow) {
        return p_error(out, out_cap, 500, "response buffer too small");
    }
    response.status = 200;
    response.content_type = PANELS_JSON_CONTENT_TYPE;
    response.length = writer->length;
    response.etag = NULL;
    return response;
}

static const char *p_header(const PanelsRequest *request, const char *name)
{
    size_t index;
    if (!request || !request->headers) {
        return NULL;
    }
    for (index = 0; index < request->header_count; index++) {
        if (p_eq_ignore_case(request->headers[index].name, name)) {
            return request->headers[index].value;
        }
    }
    return NULL;
}

static bool p_is_authorized(const PanelsDevice *device, const PanelsRequest *request)
{
    const char *header;
    if (!device->auth_key || device->auth_key[0] == '\0') {
        return true;
    }
    header = p_header(request, "authorization");
    if (!header) {
        return false;
    }
    if (p_len(header) <= 7 || !p_eq_ignore_case_n(header, "Bearer ", 7)) {
        return false;
    }
    return p_eq(header + 7, device->auth_key);
}

static bool p_serve_file(const PanelsDevice *device, const char *name, size_t name_len,
                         const PanelsRequest *request, void *out, size_t out_cap,
                         PanelsResponse *response)
{
    size_t index;
    size_t file_index;
    const PanelsStaticFile *file = NULL;
    if (name_len == 0) {
        *response = p_error(out, out_cap, 400, "bad asset path");
        return false;
    }
    for (index = 0; index < name_len; index++) {
        if (name[index] == '/' || name[index] == '\\') {
            *response = p_error(out, out_cap, 400, "bad asset path");
            return false;
        }
        if (index + 1 < name_len && name[index] == '.' && name[index + 1] == '.') {
            *response = p_error(out, out_cap, 400, "bad asset path");
            return false;
        }
    }
    for (file_index = 0; file_index < device->file_count; file_index++) {
        const PanelsStaticFile *candidate = &device->files[file_index];
        size_t candidate_len = p_len(candidate->name);
        if (candidate_len == name_len) {
            size_t k;
            bool match = true;
            for (k = 0; k < name_len; k++) {
                if (candidate->name[k] != name[k]) {
                    match = false;
                    break;
                }
            }
            if (match) {
                file = candidate;
                break;
            }
        }
    }
    if (!file) {
        *response = p_error(out, out_cap, 404, "asset not found");
        return false;
    }
    if (file->etag && file->etag[0] != '\0') {
        const char *if_none_match = p_header(request, "if-none-match");
        if (if_none_match && p_eq(if_none_match, file->etag)) {
            response->status = 304;
            response->content_type = file->content_type ? file->content_type : PANELS_TEXT_CONTENT_TYPE;
            response->length = 0;
            response->etag = file->etag;
            return true;
        }
    }
    if (file->content_len > out_cap) {
        *response = p_error(out, out_cap, 500, "response buffer too small");
        return false;
    }
    for (index = 0; index < file->content_len; index++) {
        ((uint8_t *)out)[index] = file->content[index];
    }
    response->status = 200;
    response->content_type = file->content_type ? file->content_type : PANELS_TEXT_CONTENT_TYPE;
    response->length = file->content_len;
    response->etag = (file->etag && file->etag[0] != '\0') ? file->etag : NULL;
    return true;
}

static bool p_write_settings(PanelsDevice *device, PanelsWriter *writer)
{
    if (device->callbacks.write_settings) {
        return device->callbacks.write_settings(device->callbacks.user, writer);
    }
    return panels_writer_raw(writer, "{}");
}

static bool p_flush_topic(PanelsDevice *device, PanelsWriter *writer, bool *first,
                          const char *topic_buf, size_t topic_len)
{
    size_t before;
    char topic[65];
    size_t index;
    bool written;
    if (topic_len == 0) {
        return true;
    }
    if (topic_len > 64) {
        topic_len = 64;
    }
    for (index = 0; index < topic_len; index++) {
        topic[index] = topic_buf[index];
    }
    topic[topic_len] = '\0';
    before = writer->length;
    if (*first) {
        if (!panels_writer_key(writer, topic)) {
            return false;
        }
    } else {
        if (!panels_writer_byte(writer, ',') || !panels_writer_key(writer, topic)) {
            return false;
        }
    }
    written = false;
    if (device->callbacks.write_topic) {
        written = device->callbacks.write_topic(device->callbacks.user, topic, writer);
    }
    if (!written) {
        panels_writer_truncate(writer, before);
    } else {
        *first = false;
    }
    return true;
}

static PanelsResponse p_handle_poll(PanelsDevice *device, const char *query, size_t query_len,
                                    void *out, size_t out_cap)
{
    const char *topics = NULL;
    size_t topics_len = 0;
    size_t pos = 0;
    PanelsWriter writer;
    bool first = true;
    char topic_buf[64];
    size_t topic_len = 0;

    while (pos < query_len) {
        size_t end = pos;
        while (end < query_len && query[end] != '&') end++;
        if (end - pos >= 7 && p_path_starts_with(query + pos, end - pos, "topics=", 7)) {
            topics = query + pos + 7;
            topics_len = end - pos - 7;
            break;
        }
        pos = end + 1;
    }

    panels_writer_init(&writer, out, out_cap);
    if (!panels_writer_raw(&writer, "{\"values\":{")) {
        return p_error(out, out_cap, 500, "response buffer too small");
    }
    if (topics && device->callbacks.write_topic) {
        size_t index = 0;
        while (index < topics_len) {
            char c = topics[index];
            if (c == '%' && index + 2 < topics_len) {
                int h0 = p_hex_value((uint8_t)topics[index + 1]);
                int h1 = p_hex_value((uint8_t)topics[index + 2]);
                if (h0 >= 0 && h1 >= 0) {
                    char decoded = (char)((h0 << 4) | h1);
                    index += 3;
                    if (decoded == ',') {
                        if (!p_flush_topic(device, &writer, &first, topic_buf, topic_len)) {
                            return p_error(out, out_cap, 500, "response buffer too small");
                        }
                        topic_len = 0;
                        continue;
                    }
                    if (topic_len < sizeof(topic_buf)) {
                        topic_buf[topic_len++] = decoded;
                    }
                    continue;
                }
            }
            index++;
            if (c == ',') {
                if (!p_flush_topic(device, &writer, &first, topic_buf, topic_len)) {
                    return p_error(out, out_cap, 500, "response buffer too small");
                }
                topic_len = 0;
                continue;
            }
            if (topic_len < sizeof(topic_buf)) {
                topic_buf[topic_len++] = (c == '+') ? ' ' : c;
            }
        }
        if (!p_flush_topic(device, &writer, &first, topic_buf, topic_len)) {
            return p_error(out, out_cap, 500, "response buffer too small");
        }
    }
    if (!panels_writer_raw(&writer, "}}")) {
        return p_error(out, out_cap, 500, "response buffer too small");
    }
    return p_ok_writer(out, out_cap, &writer);
}

static const uint8_t *p_trim_ascii(const uint8_t *bytes, size_t *len)
{
    size_t start = 0;
    size_t end = *len;
    while (start < end && p_is_space((char)bytes[start])) start++;
    while (end > start && p_is_space((char)bytes[end - 1])) end--;
    *len = end - start;
    return bytes + start;
}

PanelsResponse panels_device_handle(PanelsDevice *device, const PanelsRequest *request, void *out, size_t out_cap)
{
    const char *method;
    const char *target;
    size_t target_len;
    size_t path_len;
    const char *path;
    const char *query = "";
    size_t query_len = 0;
    size_t index;
    PanelsWriter writer;

    if (!device || !request || !request->method || !request->target) {
        return p_error(out, out_cap, 400, "invalid request");
    }
    method = request->method;
    target = request->target;
    target_len = p_len(target);
    path = target;
    path_len = target_len;
    for (index = 0; index < target_len; index++) {
        if (target[index] == '?') {
            path_len = index;
            query = target + index + 1;
            query_len = target_len - index - 1;
            break;
        }
    }

    if (p_eq_ignore_case(method, "OPTIONS")) {
        PanelsResponse response;
        response.status = 204;
        response.content_type = PANELS_TEXT_CONTENT_TYPE;
        response.length = 0;
        response.etag = NULL;
        return response;
    }

    if (p_path_eq(path, path_len, "/panels/v1/info") && p_eq_ignore_case(method, "GET")) {
        panels_writer_init(&writer, out, out_cap);
        if (!panels_info_json(device, &writer)) {
            return p_error(out, out_cap, 500, "response buffer too small");
        }
        return p_ok_writer(out, out_cap, &writer);
    }

    if (!p_is_authorized(device, request)) {
        return p_error(out, out_cap, 401, "unauthorized");
    }

    if (p_path_eq(path, path_len, "/panels/v1/auth/login") && p_eq_ignore_case(method, "POST")) {
        return p_error(out, out_cap, 404, "account auth is disabled");
    }

    if (p_path_eq(path, path_len, "/panels/v1/manifest") && p_eq_ignore_case(method, "GET")) {
        panels_writer_init(&writer, out, out_cap);
        if (!panels_manifest_json(&device->manifest, &writer)) {
            return p_error(out, out_cap, 500, "response buffer too small");
        }
        return p_ok_writer(out, out_cap, &writer);
    }

    {
        static const char assets_prefix[] = "/panels/v1/assets/";
        const size_t assets_prefix_len = sizeof(assets_prefix) - 1;
        if (p_path_starts_with(path, path_len, assets_prefix, assets_prefix_len)) {
            if (p_eq_ignore_case(method, "GET")) {
                PanelsResponse response;
                p_serve_file(device, path + assets_prefix_len, path_len - assets_prefix_len, request, out, out_cap, &response);
                return response;
            }
            return p_error(out, out_cap, 405, "method not allowed");
        }
    }

    if (p_path_eq(path, path_len, "/panels/v1/settings")) {
        if (p_eq_ignore_case(method, "GET")) {
            panels_writer_init(&writer, out, out_cap);
            if (!p_write_settings(device, &writer)) {
                return p_error(out, out_cap, 500, "response buffer too small");
            }
            return p_ok_writer(out, out_cap, &writer);
        }
        if (p_eq_ignore_case(method, "PATCH")) {
            size_t body_len = request->body_len;
            const uint8_t *trimmed = p_trim_ascii(request->body ? request->body : (const uint8_t *)"", &body_len);
            panels_writer_init(&writer, out, out_cap);
            if (body_len == 0 || trimmed[0] != '{') {
                return p_error(out, out_cap, 400, "invalid body");
            }
            if (device->callbacks.on_settings_patch) {
                device->callbacks.on_settings_patch(device->callbacks.user, request->body, request->body_len);
            }
            if (!p_write_settings(device, &writer)) {
                return p_error(out, out_cap, 500, "response buffer too small");
            }
            return p_ok_writer(out, out_cap, &writer);
        }
        return p_error(out, out_cap, 405, "method not allowed");
    }

    if (p_path_eq(path, path_len, "/panels/v1/poll") && p_eq_ignore_case(method, "GET")) {
        return p_handle_poll(device, query, query_len, out, out_cap);
    }

    if (p_path_eq(path, path_len, "/panels/v1/publish") && p_eq_ignore_case(method, "POST")) {
        char topic[64];
        const uint8_t *payload = (const uint8_t *)"null";
        size_t payload_len = 4;
        const uint8_t *raw = NULL;
        size_t raw_len = 0;
        const uint8_t *body = request->body ? request->body : (const uint8_t *)"";
        if (!panels_json_string_field(body, request->body_len, "topic", topic, sizeof(topic), NULL)) {
            return p_error(out, out_cap, 400, "topic required");
        }
        if (panels_json_raw_field(body, request->body_len, "payload", &raw, &raw_len)) {
            payload = raw;
            payload_len = raw_len;
        }
        if (device->callbacks.on_publish) {
            device->callbacks.on_publish(device->callbacks.user, topic, payload, payload_len);
        }
        panels_writer_init(&writer, out, out_cap);
        if (!panels_writer_raw(&writer, "{\"ok\":true}")) {
            return p_error(out, out_cap, 500, "response buffer too small");
        }
        return p_ok_writer(out, out_cap, &writer);
    }

    if (p_path_eq(path, path_len, "/panels/v1/batch")) {
        return p_error(out, out_cap, 405, "batching disabled on this robot");
    }

    return p_error(out, out_cap, 404, "not found");
}
