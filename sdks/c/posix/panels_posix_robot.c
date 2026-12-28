/*
 * POSIX host/interop harness for the embedded C SDK.
 *
 * Not part of the Arduino library: it only exercises the same portable core
 * (panels.c + panels_http.c) over blocking POSIX sockets so the shared
 * conformance robot can be used by the TypeScript, Python and Rust clients.
 *
 * Usage:
 *   panels_posix_robot [--host 127.0.0.1] [--port 4102] [--key SECRET]
 *   panels_posix_robot --emit-beacon [--host 127.0.0.1] [--port 4102]
 */
#ifndef _WIN32
#include "../src/panels.h"
#include "../src/panels_http.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>

static const char TELEMETRY_CFG[] = "{\"title\":\"Telemetry\",\"topic\":\"telemetry\",\"metrics\":[{\"key\":\"battery\",\"label\":\"Battery\",\"unit\":\"%\"},{\"key\":\"speed\",\"label\":\"Speed\",\"unit\":\"m/s\"}]}";
static const char CONTROLS_CFG[] = "{\"title\":\"Controls\",\"actions\":[{\"label\":\"Beep\",\"topic\":\"command\",\"payload\":{\"beep\":true}}]}";
static const char BADGE_CFG[] = "{\"label\":\"Battery\",\"topic\":\"telemetry\",\"field\":\"battery\",\"unit\":\"%\"}";
static const char SETTINGS_SCHEMA[] = "{\"sections\":[{\"id\":\"node\",\"title\":\"Node\",\"fields\":[{\"key\":\"enabled\",\"label\":\"Enabled\",\"type\":\"boolean\",\"default\":true},{\"key\":\"rate\",\"label\":\"Rate (Hz)\",\"type\":\"range\",\"min\":1,\"max\":10,\"step\":1,\"default\":2},{\"key\":\"mode\",\"label\":\"Mode\",\"type\":\"select\",\"options\":[{\"label\":\"Low\",\"value\":\"low\"},{\"label\":\"High\",\"value\":\"high\"}],\"default\":\"low\"},{\"key\":\"name\",\"label\":\"Name\",\"type\":\"string\",\"default\":\"Fixture\"},{\"key\":\"reboot\",\"label\":\"Reboot\",\"type\":\"action\"}]}]}";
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
static const uint8_t fixture_icon[] = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 16 16\"><circle cx=\"8\" cy=\"8\" r=\"6\"/></svg>";
static const PanelsStaticFile fixture_files[] = {
    {"icon.svg", fixture_icon, sizeof(fixture_icon) - 1, "image/svg+xml", "\"icon-1\""},
};

typedef struct HarnessState {
    char name[32];
    char last_topic[64];
    char last_payload[256];
    int publish_count;
} HarnessState;

static bool write_settings(void *user, PanelsWriter *writer)
{
    HarnessState *state = (HarnessState *)user;
    return panels_writer_raw(writer, "{\"enabled\":true,\"rate\":2,\"mode\":\"low\",\"name\":") &&
           panels_writer_string(writer, state->name) &&
           panels_writer_byte(writer, '}');
}

static void on_settings_patch(void *user, const uint8_t *body, size_t body_len)
{
    HarnessState *state = (HarnessState *)user;
    char name[32];
    if (panels_json_string_field(body, body_len, "name", name, sizeof(name), NULL)) {
        strncpy(state->name, name, sizeof(state->name) - 1);
        state->name[sizeof(state->name) - 1] = '\0';
    }
}

static bool write_topic(void *user, const char *topic, PanelsWriter *writer)
{
    HarnessState *state = (HarnessState *)user;
    if (strcmp(topic, "telemetry") == 0) {
        return panels_writer_raw(writer, "{\"battery\":90}");
    }
    if (strcmp(topic, "drive") == 0) {
        return panels_writer_raw(writer, "{\"speed\":0,\"led\":false}");
    }
    if (strcmp(topic, "panels.logs") == 0) {
        return panels_writer_raw(writer, "[{\"level\":\"info\",\"message\":\"tick\"}]");
    }
    if (strcmp(topic, "panels.echo") == 0) {
        return panels_writer_raw(writer, "{\"topic\":") &&
               panels_writer_string(writer, state->last_topic) &&
               panels_writer_raw(writer, ",\"payload\":") &&
               panels_writer_raw(writer, state->last_payload[0] ? state->last_payload : "null") &&
               panels_writer_byte(writer, '}');
    }
    return false;
}

static void on_publish(void *user, const char *topic, const uint8_t *payload, size_t payload_len)
{
    HarnessState *state = (HarnessState *)user;
    size_t tlen = strlen(topic);
    size_t plen = payload_len < sizeof(state->last_payload) - 1 ? payload_len : sizeof(state->last_payload) - 1;
    if (tlen >= sizeof(state->last_topic)) tlen = sizeof(state->last_topic) - 1;
    memcpy(state->last_topic, topic, tlen);
    state->last_topic[tlen] = '\0';
    memcpy(state->last_payload, payload, plen);
    state->last_payload[plen] = '\0';
    state->publish_count++;
    printf("PUBLISH %s %s\n", topic, state->last_payload);
    fflush(stdout);
}

static void init_device(PanelsDevice *device, HarnessState *state, const char *key)
{
    memset(device, 0, sizeof(*device));
    memset(state, 0, sizeof(*state));
    strcpy(state->name, "Fixture");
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
    device->auth_key = key;
    device->callbacks.user = state;
    device->callbacks.write_settings = write_settings;
    device->callbacks.on_settings_patch = on_settings_patch;
    device->callbacks.write_topic = write_topic;
    device->callbacks.on_publish = on_publish;
}

static volatile sig_atomic_t running = 1;

static void stop_handler(int signal_number)
{
    (void)signal_number;
    running = 0;
}

static bool send_all(int fd, const uint8_t *data, size_t length)
{
    size_t sent = 0;
    while (sent < length) {
        ssize_t result = send(fd, data + sent, length - sent, 0);
        if (result <= 0) {
            if (result < 0 && errno == EINTR) continue;
            return false;
        }
        sent += (size_t)result;
    }
    return true;
}

static void handle_client(int client, PanelsDevice *device)
{
    uint8_t request_buffer[8192];
    uint8_t response_buffer[8192];
    uint8_t head[1024];
    size_t length = 0;
    size_t required = 0;
    PanelsRequest request;
    PanelsHeader headers[PANELS_HTTP_MAX_HEADERS];
    PanelsHttpParseResult result = PANELS_HTTP_INCOMPLETE;
    PanelsResponse response;
    size_t head_length;

    while (length < sizeof(request_buffer)) {
        ssize_t count = recv(client, request_buffer + length, sizeof(request_buffer) - length, 0);
        if (count <= 0) {
            if (count < 0 && errno == EINTR) continue;
            break;
        }
        length += (size_t)count;
        result = panels_http_parse_request(request_buffer, length, &request, headers,
                                           PANELS_HTTP_MAX_HEADERS, &required);
        if (result == PANELS_HTTP_COMPLETE || result == PANELS_HTTP_INVALID) {
            break;
        }
        if (required > sizeof(request_buffer)) {
            result = PANELS_HTTP_INVALID;
            break;
        }
    }
    if (result != PANELS_HTTP_COMPLETE) {
        response.status = 400;
        response.content_type = PANELS_TEXT_CONTENT_TYPE;
        response.length = 0;
        response.etag = NULL;
    } else {
        response = panels_device_handle(device, &request, response_buffer, sizeof(response_buffer));
    }
    head_length = panels_http_write_head(&response, head, sizeof(head));
    if (head_length > 0) {
        send_all(client, head, head_length);
        if (response.length > 0) {
            send_all(client, response_buffer, response.length);
        }
    }
    shutdown(client, SHUT_RDWR);
    close(client);
}

int main(int argc, char **argv)
{
    const char *host = "127.0.0.1";
    unsigned long port = 4102;
    const char *key = NULL;
    bool emit_beacon = false;
    int index;
    PanelsDevice device;
    HarnessState state;

    for (index = 1; index < argc; index++) {
        if (strcmp(argv[index], "--host") == 0 && index + 1 < argc) {
            host = argv[++index];
        } else if (strcmp(argv[index], "--port") == 0 && index + 1 < argc) {
            port = strtoul(argv[++index], NULL, 10);
        } else if (strcmp(argv[index], "--key") == 0 && index + 1 < argc) {
            key = argv[++index];
        } else if (strcmp(argv[index], "--emit-beacon") == 0) {
            emit_beacon = true;
        } else {
            fprintf(stderr, "unknown argument: %s\n", argv[index]);
            return 2;
        }
    }
    if (port == 0 || port > 65535) {
        fprintf(stderr, "invalid port\n");
        return 2;
    }
    init_device(&device, &state, key);

    if (emit_beacon) {
        PanelsBeaconOptions options;
        char buffer[512];
        size_t length;
        options.port = (uint16_t)port;
        options.host = host;
        options.path = NULL;
        options.ttl_ms = 0;
        length = panels_write_beacon(&device, &options, buffer, sizeof(buffer));
        if (length == 0) {
            return 1;
        }
        fwrite(buffer, 1, length, stdout);
        fputc('\n', stdout);
        return 0;
    }

    signal(SIGINT, stop_handler);
    signal(SIGTERM, stop_handler);
    signal(SIGPIPE, SIG_IGN);
    {
        int server = socket(AF_INET, SOCK_STREAM, 0);
        int reuse = 1;
        struct sockaddr_in address;
        if (server < 0) {
            perror("socket");
            return 1;
        }
        setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
        memset(&address, 0, sizeof(address));
        address.sin_family = AF_INET;
        address.sin_port = htons((uint16_t)port);
        if (inet_pton(AF_INET, host, &address.sin_addr) != 1) {
            fprintf(stderr, "invalid host: %s\n", host);
            close(server);
            return 2;
        }
        if (bind(server, (struct sockaddr *)&address, sizeof(address)) != 0) {
            perror("bind");
            close(server);
            return 1;
        }
        if (listen(server, 8) != 0) {
            perror("listen");
            close(server);
            return 1;
        }
        printf("READY http://%s:%lu\n", host, port);
        fflush(stdout);
        while (running) {
            fd_set read_set;
            struct timeval timeout;
            int ready;
            FD_ZERO(&read_set);
            FD_SET(server, &read_set);
            timeout.tv_sec = 0;
            timeout.tv_usec = 200000;
            ready = select(server + 1, &read_set, NULL, NULL, &timeout);
            if (ready < 0) {
                if (errno == EINTR) continue;
                break;
            }
            if (ready == 0) continue;
            {
                int client = accept(server, NULL, NULL);
                if (client < 0) continue;
                handle_client(client, &device);
            }
        }
        close(server);
    }
    return 0;
}
#else
#include <stdio.h>
int main(void) { fprintf(stderr, "POSIX harness unavailable on this platform\n"); return 1; }
#endif
