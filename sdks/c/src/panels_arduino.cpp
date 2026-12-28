#include "panels_arduino.h"

#if defined(ARDUINO)

PanelsArduinoRobot::PanelsArduinoRobot(PanelsDevice *device, uint16_t port, uint16_t beacon_port)
    : beacon_interval_ms(2500),
      beacon_ttl_ms(PANELS_DEFAULT_TTL_MS),
      beacon_host(NULL),
      beacon_path(NULL),
      device_(device),
      server_(port),
      udp_(),
      port_(port),
      beacon_port_(beacon_port),
      last_beacon_ms_(0)
{
}

void PanelsArduinoRobot::begin()
{
    server_.begin();
    udp_.begin(beacon_port_);
    last_beacon_ms_ = 0;
}

void PanelsArduinoRobot::sendBeacon(const IPAddress &target)
{
    sendBeacon(target, beacon_port_);
}

void PanelsArduinoRobot::sendBeacon(const IPAddress &target, uint16_t target_port)
{
    PanelsBeaconOptions options;
    uint8_t beacon[512];
    size_t length;
    options.port = port_;
    options.host = beacon_host;
    options.path = beacon_path;
    options.ttl_ms = beacon_ttl_ms;
    length = panels_write_beacon(device_, &options, beacon, sizeof(beacon));
    if (length == 0) {
        return;
    }
    if (udp_.beginPacket(target, target_port) == 0) {
        return;
    }
    udp_.write(beacon, length);
    udp_.endPacket();
}

void PanelsArduinoRobot::loop()
{
    WiFiClient client = server_.accept();
    if (client) {
        handleClient(client);
    }
    if (beacon_interval_ms > 0) {
        unsigned long now = millis();
        if (last_beacon_ms_ == 0 || (now - last_beacon_ms_) >= beacon_interval_ms) {
            sendBeacon();
            last_beacon_ms_ = now;
        }
    }
}

static void panels_arduino_send_error(WiFiClient &client, uint16_t status)
{
    PanelsResponse response;
    uint8_t head[256];
    size_t length;
    response.status = status;
    response.content_type = PANELS_TEXT_CONTENT_TYPE;
    response.length = 0;
    response.etag = NULL;
    length = panels_http_write_head(&response, head, sizeof(head));
    if (length > 0) {
        client.write(head, length);
    }
    client.stop();
}

void PanelsArduinoRobot::handleClient(WiFiClient &client)
{
    size_t length = 0;
    size_t required = 0;
    PanelsRequest request;
    PanelsResponse response;
    unsigned long started = millis();

    for (;;) {
        if (client.available()) {
            int count = client.read(request_buffer_ + length, kRequestBuffer - length);
            if (count > 0) {
                length += (size_t)count;
            }
        }
        PanelsHttpParseResult result =
            panels_http_parse_request(request_buffer_, length, &request, headers_,
                                      PANELS_HTTP_MAX_HEADERS, &required);
        if (result == PANELS_HTTP_COMPLETE) {
            break;
        }
        if (result == PANELS_HTTP_INVALID) {
            panels_arduino_send_error(client, 400);
            return;
        }
        if (required > kRequestBuffer || length >= kRequestBuffer) {
            panels_arduino_send_error(client, 500);
            return;
        }
        if (!client.connected() && !client.available()) {
            client.stop();
            return;
        }
        if ((millis() - started) > 2000) {
            client.stop();
            return;
        }
    }

    response = panels_device_handle(device_, &request, response_buffer_, kResponseBuffer);
    {
        size_t head_length = panels_http_write_head(&response, head_buffer_, kHeadBuffer);
        if (head_length == 0) {
            panels_arduino_send_error(client, 500);
            return;
        }
        client.write(head_buffer_, head_length);
        if (response.length > 0) {
            client.write(response_buffer_, response.length);
        }
    }
    client.stop();
}

#endif /* ARDUINO */
