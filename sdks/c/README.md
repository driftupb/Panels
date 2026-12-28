# Generic Panels C SDK (embedded / Arduino)

No-malloc, C99 (`extern "C"`) implementation of the embedded Panels robot
tier for Arduino/ESP32/ESP8266 and other constrained C targets.

## Contract

- `ws: false`, HTTP polling only; `batch: false` (`POST /panels/v1/batch` → 405)
- declarative zero-JS manifests (`builtin` widgets/navlets)
- `none` or `key` auth (account login disabled)
- ETag static assets (`If-None-Match` → 304)
- compact UDP discovery beacon JSON built into a fixed caller buffer
- fixed-buffer JSON writer, extractors, and bounded HTTP/1.1 codec; no heap use

## Layout

- `src/panels.h`, `src/panels.c` — transport-neutral device core, builders,
  callbacks, JSON extractors, HTTP route handler (`panels_device_handle`)
- `src/panels_http.h`, `src/panels_http.c` — bounded in-place HTTP request
  parser and response head formatter
- `src/panels_arduino.h`, `src/panels_arduino.cpp` — Arduino
  `WiFiServer`/`WiFiClient`/`WiFiUDP` adapter (`PanelsArduinoRobot`)
- `library.properties` — Arduino IDE library metadata (library name `Panels`)
- `examples/PanelsRobot/PanelsRobot.ino` — ESP32/ESP8266 sketch
- `posix/panels_posix_robot.c` — POSIX host/interop harness (not for MCU use);
  serves a shared fixture robot and can emit its beacon (`--emit-beacon`)
- `tests/` — C99 core tests, C++17 compatibility test, Arduino adapter compile
  stubs, `test.sh` (also runs the no-malloc symbol gate)

## Example (Arduino)

Copy `sdks/c` into your Arduino `libraries/Panels` folder (or symlink it), open
`examples/PanelsRobot/PanelsRobot.ino`, set `WIFI_SSID`/`WIFI_PASSWORD` and
upload to an ESP32/ESP8266. The robot listens on HTTP port 4102 and broadcasts
beacons on UDP port 4100.

## Example (native C)

```c
#include "panels.h"

PanelsDevice device = {0};
uint8_t out[2048];

void setup_device(void) {
    device.info.id = "sensor-1";
    device.info.name = "Sensor";
    device.info.edition = "Sensor Edition";
    device.info.assets_version = "v1";
    /* fill manifest, files, auth_key, callbacks ... */
}

PanelsResponse handle(const PanelsRequest *request) {
    return panels_device_handle(&device, request, out, sizeof(out));
}
```

Callbacks are plain function pointers with a `void *user` cookie; see
`tests/test_sdk.c` and `posix/panels_posix_robot.c` for a complete fixture
device with settings, polling topics and publish callbacks.

## Building and testing

From the repository root:

```sh
sh sdks/c/test.sh
```

The script compiles with `-std=c99 -Wall -Wextra -Werror -pedantic`, runs the C
tests, checks C++17 compatibility, compile-checks the Arduino adapter against
minimal WiFi stubs, verifies `panels.o`/`panels_http.o` have no malloc/free
references, and builds + smoke-tests the POSIX harness.
