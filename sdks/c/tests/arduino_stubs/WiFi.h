#ifndef WIFI_H_STUB
#define WIFI_H_STUB
#include "Arduino.h"
class IPAddress {
public:
    IPAddress(uint8_t a = 0, uint8_t b = 0, uint8_t c = 0, uint8_t d = 0);
private:
    uint8_t octets_[4];
};
class WiFiClient {
public:
    operator bool() const;
    int available();
    int read(uint8_t *buffer, size_t size);
    int connected();
    size_t write(const uint8_t *buffer, size_t size);
    size_t write(uint8_t value);
    void stop();
};
class WiFiServer {
public:
    explicit WiFiServer(uint16_t port);
    void begin();
    WiFiClient accept();
};
class WiFiUDP {
public:
    uint8_t begin(uint16_t port);
    int beginPacket(IPAddress ip, uint16_t port);
    size_t write(const uint8_t *buffer, size_t size);
    int endPacket();
};
#endif
