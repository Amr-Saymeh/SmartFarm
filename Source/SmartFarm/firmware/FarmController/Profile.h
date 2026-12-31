#pragma once

#if __has_include("LocalProfile.h")
#include "LocalProfile.h"
#endif

// 0: circuit only, 1: private Wi-Fi and MQTT, 2: serial test transport
#ifndef FARM_MODE
#define FARM_MODE 0
#endif
#ifndef FARM_CONTROLLER
#define FARM_CONTROLLER "greenhouse"
#endif
#ifndef FARM_WIFI_SSID
#define FARM_WIFI_SSID "Wokwi-GUEST"
#endif
#ifndef FARM_WIFI_PASSWORD
#define FARM_WIFI_PASSWORD ""
#endif
#ifndef FARM_MQTT_HOST
#define FARM_MQTT_HOST "host.wokwi.internal"
#endif
#ifndef FARM_MQTT_PORT
#define FARM_MQTT_PORT 18883
#endif
#ifndef FARM_MQTT_USERNAME
#define FARM_MQTT_USERNAME ""
#endif
#ifndef FARM_MQTT_PASSWORD
#define FARM_MQTT_PASSWORD ""
#endif
