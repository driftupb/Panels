/*
 * Minimal Generic Panels robot for ESP32/ESP8266 using the embedded C SDK.
 *
 * Fill in your WiFi credentials, upload, and discover the robot via its UDP
 * beacon (port 4102) or open its HTTP endpoints:
 *   http://<device-ip>:4102/panels/v1/info
 *   http://<device-ip>:4102/panels/v1/manifest
 */
#include <panels_arduino.h>

static const char *WIFI_SSID = "your-ssid";
static const char *WIFI_PASSWORD = "your-password";

static const char SETTINGS_SCHEMA[] =
    "{\"sections\":[{\"id\":\"node\",\"title\":\"Node\",\"fields\":["
    "{\"key\":\"enabled\",\"label\":\"Enabled\",\"type\":\"boolean\",\"default\":true},"
    "{\"key\":\"rate\",\"label\":\"Rate (Hz)\",\"type\":\"range\",\"min\":1,\"max\":10,\"step\":1,\"default\":2}"
    "]}]}";
static const char TELEMETRY_CFG[] =
    "{\"title\":\"Telemetry\",\"topic\":\"telemetry\",\"metrics\":["
    "{\"key\":\"battery\",\"label\":\"Battery\",\"unit\":\"%\"}]}";
static const char *telemetry_topics[] = {"telemetry"};
static const char *template_widget_ids[] = {"telemetry"};
static const PanelsTemplateGroup template_groups[] = {
    {0, 0, 4, 2, template_widget_ids, 1},
};
static const PanelsTemplateSpec templates[] = {
    {"Main", template_groups, 1, NULL, 0},
};
static const PanelsComponentSpec widgets[] = {
    {"telemetry", "Telemetry", "telemetry", TELEMETRY_CFG, 3, 2, 0, 0, telemetry_topics, 1},
};
static const PanelsAssetSpec assets[] = {
    {"/panels/v1/assets/icon.svg", "icon", "\"icon-1\"", NULL, -1},
};
static const uint8_t icon_svg[] =
    "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 16 16\"><circle cx=\"8\" cy=\"8\" r=\"6\"/></svg>";
static const PanelsStaticFile files[] = {
    {"icon.svg", icon_svg, sizeof(icon_svg) - 1, "image/svg+xml", "\"icon-1\""},
};

static PanelsDevice device;
static PanelsArduinoRobot robot(&device, 4102, 4100);
static char settings_name[32] = "Fixture";
static float battery_percent = 90.0f;

static bool write_settings(void *user, PanelsWriter *writer)
{
    (void)user;
    return panels_writer_raw(writer, "{\"enabled\":true,\"rate\":2,\"name\":") &&
           panels_writer_string(writer, settings_name) &&
           panels_writer_byte(writer, '}');
}

static void on_settings_patch(void *user, const uint8_t *body, size_t body_len)
{
    char name[32];
    (void)user;
    if (panels_json_string_field(body, body_len, "name", name, sizeof(name), NULL)) {
        strncpy(settings_name, name, sizeof(settings_name) - 1);
        settings_name[sizeof(settings_name) - 1] = '\0';
    }
}

static bool write_topic(void *user, const char *topic, PanelsWriter *writer)
{
    char number[16];
    unsigned int whole = (unsigned int)battery_percent;
    unsigned int hundredths = (unsigned int)((battery_percent - (float)whole) * 100.0f);
    size_t index = 0;
    (void)user;
    if (strcmp(topic, "telemetry") != 0) {
        return false;
    }
    /* Format battery with up to two decimals without printf/float support. */
    if (whole == 0) {
        number[index++] = '0';
    } else {
        char digits[12];
        size_t count = 0;
        while (whole > 0) {
            digits[count++] = (char)('0' + (whole % 10));
            whole /= 10;
        }
        while (count > 0) number[index++] = digits[--count];
    }
    number[index++] = '.';
    number[index++] = (char)('0' + (hundredths / 10) % 10);
    number[index++] = (char)('0' + hundredths % 10);
    number[index] = '\0';
    return panels_writer_raw(writer, "{\"battery\":") &&
           panels_writer_raw(writer, number) &&
           panels_writer_byte(writer, '}');
}

static void on_publish(void *user, const char *topic, const uint8_t *payload, size_t payload_len)
{
    (void)user;
    (void)topic;
    (void)payload;
    (void)payload_len;
}

void setup()
{
    Serial.begin(115200);
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    while (WiFi.status() != WL_CONNECTED) {
        delay(250);
    }

    memset(&device, 0, sizeof(device));
    device.info.id = "pico-robot-01";
    device.info.name = "Pico Robot";
    device.info.edition = "Pico Edition";
    device.info.icon = "/panels/v1/assets/icon.svg";
    device.info.description = "Arduino embedded robot";
    device.info.assets_version = "v1";
    device.info.max_concurrent_requests = 2;
    device.info.max_telemetry_hz = 5;
    device.manifest.assets_version = "v1";
    device.manifest.assets = assets;
    device.manifest.asset_count = 1;
    device.manifest.widgets = widgets;
    device.manifest.widget_count = 1;
    device.manifest.templates = templates;
    device.manifest.template_count = 1;
    device.manifest.settings_schema_json = SETTINGS_SCHEMA;
    device.files = files;
    device.file_count = 1;
    device.callbacks.user = NULL;
    device.callbacks.write_settings = write_settings;
    device.callbacks.on_settings_patch = on_settings_patch;
    device.callbacks.write_topic = write_topic;
    device.callbacks.on_publish = on_publish;
    /* Optional static API key: device.auth_key = "my-secret"; */

    robot.begin();
    Serial.print("Panels robot: http://");
    Serial.println(WiFi.localIP());
}

void loop()
{
    robot.loop();
    battery_percent -= 0.01f;
    if (battery_percent < 0.0f) {
        battery_percent = 100.0f;
    }
    delay(2);
}
