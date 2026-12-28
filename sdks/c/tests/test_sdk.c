#include "../src/panels.h"
#include "../src/panels_http.h"
#include <stdio.h>
#include <string.h>

#define CHECK(cond, msg) do { if (!(cond)) { fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, msg); failures++; } } while (0)

static int failures = 0;

typedef struct TestState {
    char name[32];
    char last_topic[64];
    char last_payload[128];
    int publish_count;
    int patch_count;
} TestState;

static bool write_settings(void *user, PanelsWriter *writer)
{
    TestState *state = (TestState *)user;
    return panels_writer_raw(writer, "{\"enabled\":true,\"rate\":2,\"mode\":\"low\",\"name\":") &&
           panels_writer_string(writer, state->name) &&
           panels_writer_byte(writer, '}');
}

static void on_settings_patch(void *user, const uint8_t *body, size_t body_len)
{
    TestState *state = (TestState *)user;
    char name[32];
    state->patch_count++;
    if (panels_json_string_field(body, body_len, "name", name, sizeof(name), NULL)) {
        strncpy(state->name, name, sizeof(state->name) - 1);
        state->name[sizeof(state->name) - 1] = '\0';
    }
}

static bool write_topic(void *user, const char *topic, PanelsWriter *writer)
{
    (void)user;
    if (strcmp(topic, "telemetry") == 0) {
        return panels_writer_raw(writer, "{\"battery\":90}");
    }
    if (strcmp(topic, "drive") == 0) {
        return panels_writer_raw(writer, "{\"speed\":0,\"led\":false}");
    }
    if (strcmp(topic, "panels.logs") == 0) {
        return panels_writer_raw(writer, "[{\"level\":\"info\",\"message\":\"tick\"}]");
    }
    return false;
}

static void on_publish(void *user, const char *topic, const uint8_t *payload, size_t payload_len)
{
    TestState *state = (TestState *)user;
    size_t tlen = strlen(topic);
    size_t plen = payload_len < sizeof(state->last_payload) - 1 ? payload_len : sizeof(state->last_payload) - 1;
    if (tlen >= sizeof(state->last_topic)) tlen = sizeof(state->last_topic) - 1;
    memcpy(state->last_topic, topic, tlen);
    state->last_topic[tlen] = '\0';
    memcpy(state->last_payload, payload, plen);
    state->last_payload[plen] = '\0';
    state->publish_count++;
}

static const char TELEMETRY_CFG[] = "{\"title\":\"Telemetry\",\"topic\":\"telemetry\",\"metrics\":[{\"key\":\"battery\",\"label\":\"Battery\",\"unit\":\"%\"},{\"key\":\"speed\",\"label\":\"Speed\",\"unit\":\"m/s\"}]}";
static const char CONTROLS_CFG[] = "{\"title\":\"Controls\",\"actions\":[{\"label\":\"Beep\",\"topic\":\"command\",\"payload\":{\"beep\":true}}]}";
static const char BADGE_CFG[] = "{\"label\":\"Battery\",\"topic\":\"telemetry\",\"field\":\"battery\",\"unit\":\"%\"}";
static const char SETTINGS_SCHEMA[] = "{\"sections\":[{\"id\":\"node\",\"title\":\"Node\",\"fields\":[{\"key\":\"enabled\",\"label\":\"Enabled\",\"type\":\"boolean\",\"default\":true},{\"key\":\"rate\",\"label\":\"Rate (Hz)\",\"type\":\"range\",\"min\":1,\"max\":10,\"step\":1,\"default\":2},{\"key\":\"mode\",\"label\":\"Mode\",\"type\":\"select\",\"options\":[{\"label\":\"Low\",\"value\":\"low\"},{\"label\":\"High\",\"value\":\"high\"}],\"default\":\"low\"},{\"key\":\"name\",\"label\":\"Name\",\"type\":\"string\",\"default\":\"Fixture\"},{\"key\":\"reboot\",\"label\":\"Reboot\",\"type\":\"action\"}]}]}";
static const char EXPECTED_MANIFEST[] = "{\"assetsVersion\":\"fixture-1\",\"assets\":[{\"path\":\"/panels/v1/assets/icon.svg\",\"kind\":\"icon\",\"etag\":\"\\\"icon-1\\\"\"}],\"widgets\":[{\"id\":\"telemetry\",\"name\":\"Telemetry\",\"builtin\":\"telemetry\",\"config\":{\"title\":\"Telemetry\",\"topic\":\"telemetry\",\"metrics\":[{\"key\":\"battery\",\"label\":\"Battery\",\"unit\":\"%\"},{\"key\":\"speed\",\"label\":\"Speed\",\"unit\":\"m/s\"}]},\"minW\":3,\"minH\":2,\"topics\":[\"telemetry\"]},{\"id\":\"controls\",\"name\":\"Controls\",\"builtin\":\"controls\",\"config\":{\"title\":\"Controls\",\"actions\":[{\"label\":\"Beep\",\"topic\":\"command\",\"payload\":{\"beep\":true}}]},\"minW\":3,\"minH\":2,\"topics\":[\"command\"]}],\"navlets\":[{\"id\":\"workspaces\",\"name\":\"Workspaces\",\"builtin\":\"workspaces\"},{\"id\":\"badge\",\"name\":\"Battery Badge\",\"builtin\":\"badge\",\"config\":{\"label\":\"Battery\",\"topic\":\"telemetry\",\"field\":\"battery\",\"unit\":\"%\"},\"topics\":[\"telemetry\"]}],\"templates\":[{\"name\":\"Fixture Dashboard\",\"widgets\":[{\"x\":0,\"y\":0,\"w\":4,\"h\":3,\"widgets\":[{\"widgetID\":\"telemetry\"}]},{\"x\":4,\"y\":0,\"w\":4,\"h\":3,\"widgets\":[{\"widgetID\":\"controls\"}]}],\"navlets\":[{\"navletID\":\"workspaces\"},{\"navletID\":\"badge\"}]}],\"settingsSchema\":{\"sections\":[{\"id\":\"node\",\"title\":\"Node\",\"fields\":[{\"key\":\"enabled\",\"label\":\"Enabled\",\"type\":\"boolean\",\"default\":true},{\"key\":\"rate\",\"label\":\"Rate (Hz)\",\"type\":\"range\",\"min\":1,\"max\":10,\"step\":1,\"default\":2},{\"key\":\"mode\",\"label\":\"Mode\",\"type\":\"select\",\"options\":[{\"label\":\"Low\",\"value\":\"low\"},{\"label\":\"High\",\"value\":\"high\"}],\"default\":\"low\"},{\"key\":\"name\",\"label\":\"Name\",\"type\":\"string\",\"default\":\"Fixture\"},{\"key\":\"reboot\",\"label\":\"Reboot\",\"type\":\"action\"}]}]}}";
static const char EXPECTED_INFO[] = "{\"id\":\"fixture-robot\",\"name\":\"Fixture Robot\",\"icon\":\"/panels/v1/assets/icon.svg\",\"description\":\"Shared conformance robot\",\"transport\":\"http\",\"protocolVersion\":1,\"assetsVersion\":\"fixture-1\",\"edition\":\"Fixture Edition\",\"auth\":{\"mode\":\"none\"},\"capabilities\":{\"ws\":false,\"batch\":false,\"settings\":true,\"declarativeOnly\":true},\"limits\":{\"maxConcurrentRequests\":4,\"maxTelemetryHz\":10}}";
static const char EXPECTED_BEACON[] = "{\"t\":\"panels.beacon\",\"id\":\"fixture-robot\",\"name\":\"Fixture Robot\",\"port\":8080,\"host\":\"127.0.0.1\",\"transport\":\"http\",\"protocolVersion\":1,\"assetsVersion\":\"fixture-1\",\"edition\":\"Fixture Edition\",\"auth\":{\"mode\":\"none\"},\"icon\":\"/panels/v1/assets/icon.svg\",\"description\":\"Shared conformance robot\",\"capabilities\":{\"ws\":false,\"batch\":false,\"settings\":true,\"declarativeOnly\":true},\"limits\":{\"maxConcurrentRequests\":4,\"maxTelemetryHz\":10},\"ttlMs\":2500}";

static const char *telemetry_topics[] = {"telemetry"};
static const char *command_topics[] = {"command"};
static const char *fixture_widget_ids[] = {"telemetry"};
static const char *fixture_widget_ids2[] = {"controls"};
static const char *fixture_navlet_ids[] = {"workspaces", "badge"};
static const PanelsTemplateGroup fixture_groups[] = {
    {0, 0, 4, 3, fixture_widget_ids, 1},
    {4, 0, 4, 3, fixture_widget_ids2, 1},
};
static const PanelsTemplateSpec fixture_templates[] = {
    {"Fixture Dashboard", fixture_groups, 2, fixture_navlet_ids, 2},
};
static const PanelsComponentSpec fixture_widgets[] = {
    {"telemetry", "Telemetry", "telemetry", TELEMETRY_CFG, 3, 2, 0, 0, telemetry_topics, 1},
    {"controls", "Controls", "controls", CONTROLS_CFG, 3, 2, 0, 0, command_topics, 1},
};
static const PanelsComponentSpec fixture_navlets[] = {
    {"workspaces", "Workspaces", "workspaces", NULL, 0, 0, 0, 0, NULL, 0},
    {"badge", "Battery Badge", "badge", BADGE_CFG, 0, 0, 0, 0, telemetry_topics, 1},
};
static const PanelsAssetSpec fixture_assets[] = {
    {"/panels/v1/assets/icon.svg", "icon", "\"icon-1\"", NULL, -1},
};
static const uint8_t fixture_icon[] = "<svg/>";
static const PanelsStaticFile fixture_files[] = {
    {"icon.svg", fixture_icon, 6, "image/svg+xml", "\"icon-1\""},
};

static void init_device(PanelsDevice *device, TestState *state)
{
    memset(device, 0, sizeof(*device));
    device->info.id = "fixture-robot";
    device->info.name = "Fixture Robot";
    device->info.edition = "Fixture Edition";
    device->info.icon = "/panels/v1/assets/icon.svg";
    device->info.description = "Shared conformance robot";
    device->info.assets_version = "fixture-1";
    device->info.max_concurrent_requests = 4;
    device->info.max_telemetry_hz = 10;

    device->manifest.assets_version = "fixture-1";
    device->manifest.assets = fixture_assets;
    device->manifest.asset_count = 1;
    device->manifest.widgets = fixture_widgets;
    device->manifest.widget_count = 2;
    device->manifest.navlets = fixture_navlets;
    device->manifest.navlet_count = 2;
    device->manifest.templates = fixture_templates;
    device->manifest.template_count = 1;
    device->manifest.settings_schema_json = SETTINGS_SCHEMA;

    device->files = fixture_files;
    device->file_count = 1;

    state->name[0] = '\0';
    strcpy(state->name, "Fixture");
    state->last_topic[0] = '\0';
    state->last_payload[0] = '\0';
    state->publish_count = 0;
    state->patch_count = 0;

    device->callbacks.user = state;
    device->callbacks.write_settings = write_settings;
    device->callbacks.on_settings_patch = on_settings_patch;
    device->callbacks.write_topic = write_topic;
    device->callbacks.on_publish = on_publish;
}

static PanelsResponse request(PanelsDevice *device, const char *method, const char *target,
                              const PanelsHeader *headers, size_t header_count,
                              const char *body, void *out, size_t out_cap)
{
    PanelsRequest req;
    req.method = method;
    req.target = target;
    req.headers = headers;
    req.header_count = header_count;
    req.body = (const uint8_t *)(body ? body : "");
    req.body_len = body ? strlen(body) : 0;
    return panels_device_handle(device, &req, out, out_cap);
}

static bool body_equals(const char *out, size_t length, const char *expected)
{
    return length == strlen(expected) && memcmp(out, expected, length) == 0;
}

static void test_builders_and_writer(void)
{
    PanelsDevice device;
    TestState state;
    char buffer[2048];
    size_t len;
    init_device(&device, &state);

    len = panels_write_info(&device, buffer, sizeof(buffer));
    CHECK(len > 0 && body_equals(buffer, len, EXPECTED_INFO), "info JSON matches embedded fixture expectations");

    len = panels_write_manifest(&device.manifest, buffer, sizeof(buffer));
    CHECK(len > 0, "manifest writes");
    CHECK(body_equals(buffer, len, EXPECTED_MANIFEST), "manifest exactly matches protocol fixture");
    CHECK(panels_write_manifest(&device.manifest, buffer, 32) == 0, "small buffer reports overflow");

    device.auth_key = "secret";
    len = panels_write_info(&device, buffer, sizeof(buffer));
    CHECK(len > 0 && strstr(buffer, "\"auth\":{\"mode\":\"key\"}") != NULL, "key auth advertised");
    device.auth_key = NULL;

    {
        PanelsBeaconOptions options = {8080, "127.0.0.1", NULL, 0};
        len = panels_write_beacon(&device, &options, buffer, sizeof(buffer));
        CHECK(len > 0 && body_equals(buffer, len, EXPECTED_BEACON), "beacon JSON matches expected embedded beacon");
        options.ttl_ms = 99999;
        options.host = NULL;
        len = panels_write_beacon(&device, &options, buffer, sizeof(buffer));
        CHECK(len > 0 && strstr(buffer, "\"ttlMs\":99999") != NULL && strstr(buffer, "\"host\"") == NULL, "beacon ttl/host options");
    }

    {
        PanelsWriter writer;
        char tiny[8];
        panels_writer_init(&writer, tiny, sizeof(tiny));
        CHECK(panels_writer_raw(&writer, "{\"a\":1}") == true, "exact fit raw write succeeds");
        CHECK(panels_writer_raw(&writer, "xx") == false && writer.overflow, "overflow flagged");
        panels_writer_truncate(&writer, 1);
        CHECK(writer.length == 1, "truncate rolls back length");
    }
    {
        PanelsWriter writer;
        char json[64];
        panels_writer_init(&writer, json, sizeof(json));
        CHECK(panels_writer_key(&writer, "s") && panels_writer_string(&writer, "a\"b\\c\n"), "string escape writes");
        CHECK(strcmp(json, "{\"s\":\"a\\\"b\\\\c\\n\"}") != 0, "no braces added by writer");
        CHECK(strcmp(json, "\"s\":\"a\\\"b\\\\c\\n\"") == 0, "escaped JSON string");
        CHECK(panels_writer_uint(&writer, 0) && panels_writer_byte(&writer, ',') && panels_writer_int(&writer, -42) &&
              panels_writer_byte(&writer, ',') && panels_writer_bool(&writer, true), "numbers and booleans");
        CHECK(strstr(json, "0,-42,true") != NULL, "number formatting");
    }
}

static void test_json_extractors(void)
{
    const char *body = "{\"topic\":\"command\",\"payload\":{\"beep\":true,\"nested\":{\"x\":[1,2]}},\"name\":\"A\\\"B\\\\C\\n\"}";
    char topic[64];
    char name[64];
    const uint8_t *raw = NULL;
    size_t raw_len = 0;
    size_t out_len = 0;
    CHECK(panels_json_string_field((const uint8_t *)body, strlen(body), "topic", topic, sizeof(topic), &out_len), "topic extracted");
    CHECK(strcmp(topic, "command") == 0 && out_len == 7, "topic value");
    CHECK(panels_json_raw_field((const uint8_t *)body, strlen(body), "payload", &raw, &raw_len), "payload extracted");
    CHECK(raw_len == strlen("{\"beep\":true,\"nested\":{\"x\":[1,2]}}") &&
          memcmp(raw, "{\"beep\":true,\"nested\":{\"x\":[1,2]}}", raw_len) == 0, "raw nested payload exact");
    CHECK(panels_json_string_field((const uint8_t *)body, strlen(body), "name", name, sizeof(name), NULL), "escaped name extracted");
    CHECK(strcmp(name, "A\"B\\C\n") == 0, "basic JSON unescape");
    CHECK(!panels_json_string_field((const uint8_t *)body, strlen(body), "missing", topic, sizeof(topic), NULL), "missing field");
    CHECK(!panels_json_string_field((const uint8_t *)body, strlen(body), "topic", topic, 4, NULL), "too-small out rejected");
    CHECK(!panels_json_raw_field((const uint8_t *)"not json", 8, "topic", &raw, &raw_len), "non-object body rejected");
    {
        const char *nested_first = "{\"payload\":{\"topic\":\"wrong\"},\"topic\":\"right\"}";
        CHECK(panels_json_string_field((const uint8_t *)nested_first, strlen(nested_first), "topic", topic, sizeof(topic), NULL), "top-level key after nested value");
        CHECK(strcmp(topic, "right") == 0, "nested key ignored");
    }
}

static void test_http_core(void)
{
    PanelsDevice device;
    TestState state;
    uint8_t out[4096];
    PanelsResponse response;
    init_device(&device, &state);

    response = request(&device, "GET", "/panels/v1/info", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 200 && body_equals((const char *)out, response.length, EXPECTED_INFO) &&
          strcmp(response.content_type, PANELS_JSON_CONTENT_TYPE) == 0 && response.etag == NULL, "GET info");

    response = request(&device, "GET", "/panels/v1/manifest", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 200 && body_equals((const char *)out, response.length, EXPECTED_MANIFEST), "GET manifest");

    response = request(&device, "OPTIONS", "/panels/v1/anything", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 204 && response.length == 0 && strcmp(response.content_type, PANELS_TEXT_CONTENT_TYPE) == 0, "OPTIONS preflight");

    response = request(&device, "GET", "/panels/v1/assets/icon.svg", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 200 && response.length == 6 && memcmp(out, "<svg/>", 6) == 0 &&
          strcmp(response.content_type, "image/svg+xml") == 0 && response.etag && strcmp(response.etag, "\"icon-1\"") == 0, "GET asset with etag");
    {
        PanelsHeader headers[] = {{"If-None-Match", "\"icon-1\""}};
        response = request(&device, "GET", "/panels/v1/assets/icon.svg", headers, 1, NULL, out, sizeof(out));
        CHECK(response.status == 304 && response.length == 0 && response.etag && strcmp(response.etag, "\"icon-1\"") == 0, "asset 304");
        response = request(&device, "GET", "/panels/v1/assets/icon.svg", (PanelsHeader[]){{"if-none-match", "\"other\""}}, 1, NULL, out, sizeof(out));
        CHECK(response.status == 200 && response.length == 6, "asset mismatched etag returns body");
    }
    response = request(&device, "GET", "/panels/v1/assets/..%2Fx", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 400 && strstr((const char *)out, "bad asset path") != NULL, "asset traversal rejected");
    response = request(&device, "GET", "/panels/v1/assets/missing", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 404, "missing asset");
    response = request(&device, "POST", "/panels/v1/assets/icon.svg", NULL, 0, "", out, sizeof(out));
    CHECK(response.status == 405, "asset method not allowed");

    response = request(&device, "GET", "/panels/v1/settings", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 200 && strstr((const char *)out, "\"name\":\"Fixture\"") != NULL, "GET settings");
    response = request(&device, "PATCH", "/panels/v1/settings", NULL, 0, "{\"name\":\"Changed\"}", out, sizeof(out));
    CHECK(response.status == 200 && strstr((const char *)out, "\"name\":\"Changed\"") != NULL && state.patch_count == 1 &&
          strcmp(state.name, "Changed") == 0, "PATCH settings callback updates state");
    response = request(&device, "PATCH", "/panels/v1/settings", NULL, 0, "not-json", out, sizeof(out));
    CHECK(response.status == 400 && strstr((const char *)out, "invalid body") != NULL, "PATCH invalid body");
    response = request(&device, "DELETE", "/panels/v1/settings", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 405, "settings method not allowed");

    response = request(&device, "GET", "/panels/v1/poll?topics=telemetry%2Cdrive%2Cunknown", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 200 && body_equals((const char *)out, response.length,
          "{\"values\":{\"telemetry\":{\"battery\":90},\"drive\":{\"speed\":0,\"led\":false}}}"), "GET poll decoded topics");
    response = request(&device, "GET", "/panels/v1/poll?topics=telemetry,panels.logs", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 200 && strstr((const char *)out, "\"panels.logs\":[{\"level\":\"info\",\"message\":\"tick\"}]") != NULL, "GET poll plain comma topics");
    device.callbacks.write_topic = NULL;
    response = request(&device, "GET", "/panels/v1/poll?topics=telemetry", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 200 && body_equals((const char *)out, response.length, "{\"values\":{}}"), "poll without callback");
    device.callbacks.write_topic = write_topic;

    response = request(&device, "POST", "/panels/v1/publish", NULL, 0, "{\"topic\":\"command\",\"payload\":{\"beep\":true}}", out, sizeof(out));
    CHECK(response.status == 200 && body_equals((const char *)out, response.length, "{\"ok\":true}") &&
          state.publish_count == 1 && strcmp(state.last_topic, "command") == 0 &&
          strcmp(state.last_payload, "{\"beep\":true}") == 0, "POST publish");
    response = request(&device, "POST", "/panels/v1/publish", NULL, 0, "{\"topic\":\"command\"}", out, sizeof(out));
    CHECK(response.status == 200 && state.publish_count == 2 && strcmp(state.last_payload, "null") == 0, "publish defaults payload to null");
    response = request(&device, "POST", "/panels/v1/publish", NULL, 0, "{}", out, sizeof(out));
    CHECK(response.status == 400 && strstr((const char *)out, "topic required") != NULL, "publish requires topic");

    response = request(&device, "POST", "/panels/v1/batch", NULL, 0, "[]", out, sizeof(out));
    CHECK(response.status == 405 && strstr((const char *)out, "batching disabled") != NULL, "batch 405");
    response = request(&device, "POST", "/panels/v1/auth/login", NULL, 0, "{}", out, sizeof(out));
    CHECK(response.status == 404 && strstr((const char *)out, "account auth is disabled") != NULL, "login disabled");
    response = request(&device, "GET", "/panels/v1/nope", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 404 && strstr((const char *)out, "not found") != NULL, "unknown route 404");

    response = request(&device, "GET", "/panels/v1/manifest", NULL, 0, NULL, out, 8);
    CHECK(response.status == 500 && response.length == 0 && strcmp(response.content_type, PANELS_TEXT_CONTENT_TYPE) == 0, "tiny response buffer fallback");
    response = request(&device, "GET", "/panels/v1/manifest", NULL, 0, NULL, out, 64);
    CHECK(response.status == 500 && strstr((const char *)out, "response buffer too small") != NULL, "small response buffer JSON error");

    // Key auth
    device.auth_key = "secret";
    response = request(&device, "GET", "/panels/v1/info", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 200 && strstr((const char *)out, "\"auth\":{\"mode\":\"key\"}") != NULL, "key auth info public");
    response = request(&device, "GET", "/panels/v1/manifest", NULL, 0, NULL, out, sizeof(out));
    CHECK(response.status == 401 && strstr((const char *)out, "unauthorized") != NULL, "manifest requires auth");
    {
        PanelsHeader bad[] = {{"Authorization", "Bearer wrong"}};
        PanelsHeader good[] = {{"authorization", "Bearer secret"}};
        response = request(&device, "GET", "/panels/v1/manifest", bad, 1, NULL, out, sizeof(out));
        CHECK(response.status == 401, "wrong key rejected");
        response = request(&device, "GET", "/panels/v1/manifest", good, 1, NULL, out, sizeof(out));
        CHECK(response.status == 200 && body_equals((const char *)out, response.length, EXPECTED_MANIFEST), "correct key accepted");
        response = request(&device, "GET", "/panels/v1/assets/icon.svg", good, 1, NULL, out, sizeof(out));
        CHECK(response.status == 200 && response.length == 6, "asset with key auth");
        response = request(&device, "OPTIONS", "/panels/v1/manifest", NULL, 0, NULL, out, sizeof(out));
        CHECK(response.status == 204, "OPTIONS bypasses auth");
    }
}

static void test_http_codec(void)
{
    uint8_t buffer[512];
    PanelsRequest req;
    PanelsHeader headers[PANELS_HTTP_MAX_HEADERS];
    size_t required = 0;
    PanelsHttpParseResult result;
    const char *raw = "POST /panels/v1/publish HTTP/1.1\r\nHost: robot\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{\"topic\":\"x\"}";
    size_t raw_len = strlen(raw);
    size_t headers_only = (size_t)(strstr(raw, "\r\n\r\n") - raw) + 4;

    memcpy(buffer, raw, raw_len);
    result = panels_http_parse_request(buffer, headers_only, &req, headers, PANELS_HTTP_MAX_HEADERS, &required);
    CHECK(result == PANELS_HTTP_INCOMPLETE && required == raw_len, "codec waits for body");
    result = panels_http_parse_request(buffer, raw_len, &req, headers, PANELS_HTTP_MAX_HEADERS, &required);
    CHECK(result == PANELS_HTTP_COMPLETE && required == raw_len, "codec parses complete request");
    CHECK(strcmp(req.method, "POST") == 0 && strcmp(req.target, "/panels/v1/publish") == 0 &&
          req.header_count == 3 && req.body_len == 13 && memcmp(req.body, "{\"topic\":\"x\"}", 13) == 0, "codec fields");
    CHECK(strcmp(req.headers[1].name, "Content-Type") == 0 && strcmp(req.headers[1].value, "application/json") == 0, "codec header split");

    {
        const char *incomplete = "GET /panels/v1/info HTTP/1.1\r\nHost: robot\r\n";
        memcpy(buffer, incomplete, strlen(incomplete));
        result = panels_http_parse_request(buffer, strlen(incomplete), &req, headers, PANELS_HTTP_MAX_HEADERS, &required);
        CHECK(result == PANELS_HTTP_INCOMPLETE && required == 0, "codec waits for headers");
    }
    {
        const char *lower = "get /x HTTP/1.1\r\ncontent-length: 3\r\n\r\nabc";
        memcpy(buffer, lower, strlen(lower));
        result = panels_http_parse_request(buffer, strlen(lower), &req, headers, PANELS_HTTP_MAX_HEADERS, &required);
        CHECK(result == PANELS_HTTP_COMPLETE && req.body_len == 3 && memcmp(req.body, "abc", 3) == 0, "codec lowercase content-length");
    }
    {
        const char *bad = "GET /x HTTP/1.1\r\nContent-Length: nope\r\n\r\n";
        memcpy(buffer, bad, strlen(bad));
        result = panels_http_parse_request(buffer, strlen(bad), &req, headers, PANELS_HTTP_MAX_HEADERS, &required);
        CHECK(result == PANELS_HTTP_INVALID, "codec rejects bad content-length");
    }
    {
        const char *bad = "GET\r\n\r\n";
        memcpy(buffer, bad, strlen(bad));
        result = panels_http_parse_request(buffer, strlen(bad), &req, headers, PANELS_HTTP_MAX_HEADERS, &required);
        CHECK(result == PANELS_HTTP_INVALID, "codec rejects malformed request line");
    }

    {
        PanelsResponse response;
        char head[512];
        size_t head_len;
        memset(&response, 0, sizeof(response));
        response.status = 200;
        response.content_type = PANELS_JSON_CONTENT_TYPE;
        response.length = 42;
        response.etag = "\"v1\"";
        head_len = panels_http_write_head(&response, head, sizeof(head));
        CHECK(head_len > 0 && strncmp(head, "HTTP/1.1 200 OK\r\n", 17) == 0, "response head status line");
        CHECK(strstr(head, "Content-Type: application/json; charset=utf-8\r\n") != NULL, "response head content type");
        CHECK(strstr(head, "Content-Length: 42\r\n") != NULL, "response head length");
        CHECK(strstr(head, "Access-Control-Allow-Origin: *\r\n") != NULL, "response head cors");
        CHECK(strstr(head, "ETag: \"v1\"\r\n") != NULL, "response head etag");
        CHECK(strstr(head, "Connection: close\r\n") != NULL, "response head close");
        CHECK(panels_http_write_head(&response, head, 16) == 0, "response head overflow");
        response.status = 404;
        response.etag = NULL;
        head_len = panels_http_write_head(&response, head, sizeof(head));
        CHECK(head_len > 0 && strncmp(head, "HTTP/1.1 404 Not Found\r\n", 24) == 0 && strstr(head, "ETag") == NULL, "response head error status");
    }
}

int main(void)
{
    test_builders_and_writer();
    test_json_extractors();
    test_http_core();
    test_http_codec();
    if (failures != 0) {
        fprintf(stderr, "%d check(s) failed\n", failures);
        return 1;
    }
    printf("C SDK tests passed\n");
    return 0;
}
