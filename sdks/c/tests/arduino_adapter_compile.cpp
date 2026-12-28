#include "../src/panels_arduino.h"
#include "../src/panels_http.h"

/* Compile-only check of the Arduino adapter against minimal WiFi stubs. */
void panels_arduino_compile_reference(PanelsDevice *device)
{
    PanelsArduinoRobot robot(device, 4102);
    WiFiClient client;
    robot.handleClient(client);
    robot.sendBeacon(IPAddress(255, 255, 255, 255));
}
