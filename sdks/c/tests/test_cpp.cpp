#include "../src/panels.h"
#include "../src/panels_http.h"
#include <cstdio>
#include <cstring>

static bool write_settings(void *user, PanelsWriter *writer)
{
    const char *name = static_cast<const char *>(user);
    return panels_writer_raw(writer, "{\"name\":") && panels_writer_string(writer, name) &&
           panels_writer_byte(writer, '}');
}

int main()
{
    PanelsDevice device;
    uint8_t out[1024];
    const char *settings_name = "C++";
    const char *widget_topics[] = {"telemetry"};
    const PanelsComponentSpec widgets[] = {
        {"telemetry", "Telemetry", "telemetry", NULL, 2, 2, 0, 0, widget_topics, 1},
    };
    const PanelsAssetSpec assets[] = {
        {"/panels/v1/assets/icon.svg", "icon", "\"v1\"", NULL, -1},
    };
    const PanelsTemplateGroup groups[] = {{0, 0, 4, 2, NULL, 0}};
    (void)groups;
    std::memset(&device, 0, sizeof(device));
    device.info.id = "cpp-robot";
    device.info.name = "C++ Robot";
    device.info.edition = "C++ Edition";
    device.info.assets_version = "v1";
    device.manifest.assets_version = "v1";
    device.manifest.assets = assets;
    device.manifest.asset_count = 1;
    device.manifest.widgets = widgets;
    device.manifest.widget_count = 1;
    device.callbacks.user = const_cast<char *>(settings_name);
    device.callbacks.write_settings = write_settings;

    size_t info_len = panels_write_info(&device, out, sizeof(out));
    if (info_len == 0 || out[0] != '{') {
        std::fprintf(stderr, "C++ info builder failed\n");
        return 1;
    }
    PanelsHeader headers[] = {{"Accept", "application/json"}};
    PanelsRequest request;
    request.method = "GET";
    request.target = "/panels/v1/info";
    request.headers = headers;
    request.header_count = 1;
    request.body = NULL;
    request.body_len = 0;
    PanelsResponse response = panels_device_handle(&device, &request, out, sizeof(out));
    if (response.status != 200 || response.length == 0) {
        std::fprintf(stderr, "C++ handle failed\n");
        return 1;
    }
    request.method = "GET";
    request.target = "/panels/v1/settings";
    response = panels_device_handle(&device, &request, out, sizeof(out));
    if (response.status != 200 || std::strstr(reinterpret_cast<const char *>(out), "\"name\":\"C++\"") == NULL) {
        std::fprintf(stderr, "C++ settings callback failed\n");
        return 1;
    }
    uint8_t raw[] = "POST /panels/v1/publish HTTP/1.1\r\nContent-Length: 13\r\n\r\n{\"topic\":\"x\"}";
    PanelsHeader parsed_headers[PANELS_HTTP_MAX_HEADERS];
    PanelsRequest parsed;
    size_t required = 0;
    PanelsHttpParseResult parsed_result =
        panels_http_parse_request(raw, sizeof(raw) - 1, &parsed, parsed_headers,
                                  PANELS_HTTP_MAX_HEADERS, &required);
    if (parsed_result != PANELS_HTTP_COMPLETE || parsed.body_len != 13) {
        std::fprintf(stderr, "C++ HTTP parser failed\n");
        return 1;
    }
    std::printf("C++ SDK test passed\n");
    return 0;
}
