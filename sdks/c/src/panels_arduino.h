/*
 * Arduino WiFi adapter for the embedded Generic Panels SDK.
 *
 * Works with ESP32/ESP8266 `WiFiServer`/`WiFiClient`/`WiFiUDP` (the standard
 * Arduino WiFi API). The transport-neutral core in panels.h is also usable on
 * other network stacks or with a custom socket adapter.
 */
#ifndef PANELS_ARDUINO_H
#define PANELS_ARDUINO_H

#include "panels.h"
#include "panels_http.h"

#if defined(ARDUINO)
#include <Arduino.h>
#if defined(ESP8266)
#include <ESP8266WiFi.h>
#else
#include <WiFi.h>
#endif

class PanelsArduinoRobot {
public:
    static const size_t kRequestBuffer = 1024;
    static const size_t kResponseBuffer = 2048;
    static const size_t kHeadBuffer = 512;

    PanelsArduinoRobot(PanelsDevice *device, uint16_t port, uint16_t beacon_port = 4100);

    /* Start the HTTP server and bind the UDP discovery socket. */
    void begin();

    /* Accept one pending HTTP client and send beacon packets when due. */
    void loop();

    /* Serve a connected WiFiClient (also callable from a custom loop). */
    void handleClient(WiFiClient &client);

    /* Send one discovery beacon to target (default: LAN broadcast). */
    void sendBeacon(const IPAddress &target = IPAddress(255, 255, 255, 255));
    void sendBeacon(const IPAddress &target, uint16_t target_port);

    uint32_t beacon_interval_ms; /* 0 disables automatic beacons */
    uint32_t beacon_ttl_ms;
    const char *beacon_host;
    const char *beacon_path;

private:
    PanelsDevice *device_;
    WiFiServer server_;
    WiFiUDP udp_;
    uint16_t port_;
    uint16_t beacon_port_;
    unsigned long last_beacon_ms_;
    uint8_t request_buffer_[kRequestBuffer];
    uint8_t response_buffer_[kResponseBuffer];
    uint8_t head_buffer_[kHeadBuffer];
    PanelsHeader headers_[PANELS_HTTP_MAX_HEADERS];
};

#endif /* ARDUINO */

#endif /* PANELS_ARDUINO_H */
