# Farm controllers

The ESP32 and Windows test runner share the same C++ decisions and message codec. The controller accepts a fresh sample and returns irrigation, ventilation and lighting states. Node-RED supplies the readings and handles cloud uploads separately.

## Build

From this directory, install the pinned Arduino dependencies and compile the required profile.

```powershell
arduino-cli core install esp32:esp32@3.3.5 --additional-urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
arduino-cli lib install 'ArduinoJson@7.4.2' 'DHT sensor library@1.4.6' 'Adafruit Unified Sensor@1.1.15' 'MQTT@2.5.3'
.\Build-Esp32.ps1 -Mode Standalone -Controller greenhouse
```

The default `wokwi.toml` uses `build/FarmController.ino.bin` and `.elf` from the standalone greenhouse build. The template also creates a Wokwi project for each chosen mode and controller inside `build/wokwi-<mode>/<controller>`. Throwaway build output and local configuration are ignored.

Build the East-field UART firmware with `./Build-Esp32.ps1 -Mode Serial -Controller field-east`. The builder exports a 4 MB ESP32 flash image to `build/wokwi-serial/field-east/build/FarmController.ino.merged.bin`. Espressif QEMU release `esp-develop-9.2.2-20261109` was verified with this image on Windows. Boot the `esp32` machine from a writable copy of the image as a raw `mtd` drive. [Verified QEMU release](https://github.com/espressif/qemu/releases/tag/esp-develop-9.2.2-20261109) · [Espressif QEMU guide](https://github.com/espressif/esp-toolchain-docs/blob/main/qemu/esp32/README.md#run-qemu)

The serial firmware uses UART0 at 115200 baud. It reads one version 1 farm sample per line and returns status and decision JSON on separate lines. The `@disconnect` line clears active outputs and reports `stale` when a sample was active. This profile needs no Wi-Fi configuration or Wokwi credentials.

## Wokwi circuit

The DHT22 supplies temperature in all zones and humidity for greenhouse ventilation. Five dials substitute for two soil probes, daylight, land rain rate and reservoir level. Flow is derived from the blue irrigation output in the independent circuit. Green is the fan and yellow is the daylight-controlled lighting relay. Integrated profiles use the simulated farm readings and equipment status in place of the bench inputs. Build the standalone `field-east` profile to demonstrate rain pausing irrigation or use the mode switch in the browser circuit to try both zone types.

Three additional dials emulate a single NPK reading in the standalone and browser circuits. They cover 0–200 mg/kg. When connected, the controller accepts optional zone means `sensor.nitrogenMgKg`, `sensor.phosphorusMgKg` and `sensor.potassiumMgKg` from Unreal. The browser prints missing or out-of-range readings as `--`. Nutrients inform fertilizer choices and never override irrigation or fire control. Per-probe measurements stay in the gateway so controller frames fit the 1,024-byte serial limit.

Lower both soil dials to about 20% to start irrigation, then raise both to 42% to stop it. A difference above 22 percentage points makes the controller wait for a reliable reading. In the greenhouse, raise the DHT22 temperature to 29°C to start ventilation and lower the light dial to 22% to turn on lighting. At 55°C the controller starts the simulated fire response. Emergency watering requires working irrigation equipment and enough water in the tank.

## Optional Wokwi CLI tests

The packaged demo uses no CI minutes. To run the separate CI tests, set `WOKWI_CLI_TOKEN` privately in the shell from the Wokwi CI dashboard before a headless run. `Test-Wokwi.ps1` uses the token from the environment and writes the simulator serial log under `build`.

```powershell
.\Test-Wokwi.ps1 -Mode Standalone
.\Build-Esp32.ps1 -Mode Serial -Controller greenhouse
.\Test-Wokwi.ps1 -Mode Serial
node tests/wokwi-interactive-test.js
```

The serial scenario checks ESP32 output pins through the simulated circuit. The interactive test checks the CLI stdin/stdout behavior that the live relay uses. The source includes the test scenarios.

## Integrated transport

| Mode | Decision runtime | Path to Mosquitto |
| --- | --- | --- |
| Native | Windows executable builds and runs the shared C++ core | Local Node MQTT client |
| Local ESP32 | Espressif QEMU boots the compiled ESP32 firmware | UART over loopback through the local Node MQTT adapter |
| Wokwi serial | Wokwi runs the compiled ESP32 image | Wokwi CI UART stream through the local Node MQTT adapter |
| Wokwi Wi-Fi | Wokwi runs the compiled ESP32 image | ESP32 Wi-Fi through an entitled Private Gateway to `host.wokwi.internal:18883` |

Build the Windows simulator with `Build-Native.ps1`. The script accepts `-ArduinoJsonInclude` and `-VcVars64` to locate custom installations and runs the decision tests. `node tests/wire-test.js` exercises the executable's JSON protocol, duplicate suppression and link loss. `node --test tests/controller-supervision.test.js` checks budget-free timeout recovery and broker reconnect. The Windows simulation uses the emulated ESP32 for East field and native controllers elsewhere. For optional Wokwi CI, build `-Mode Serial` for `field-east`, `field-west`, `field-barn`, `greenhouse` and `greenhouse-nursery`, then select `-Controllers wokwi` at startup.

Each optional CI session restarts independently after its provider timeout. A booting controller waits for fresh readings and published decisions identify the Wokwi source only after the ESP32 replies. Account quota or authorization errors pause that controller's retries. The independently usable [free Wokwi browser circuit](browser/README.md) needs no CI quota. [Wokwi CI limits](https://docs.wokwi.com/wokwi-ci/getting-started#simulation-time-and-limits)

Wi-Fi runs in Wokwi for VS Code or the browser with the Wokwi Private Gateway. Start the entitled gateway on the Windows host, use a controller-specific local MQTT account, and build `-Mode Mqtt -Controller <id> -LocalProfile <path>`. Use `FarmController/LocalProfile.h.example` as the template. Treat the generated MQTT firmware like its local settings because it contains the broker password. Keep private gateway profiles and resulting images local.

## MQTT topics

Use the zone’s MQTT root for routing. Keep the controller ID in the JSON `controller` field and the local broker account.

| Controller ID | MQTT root |
| --- | --- |
| `field-east` | `farm/east-field` |
| `field-west` | `farm/west-field` |
| `field-barn` | `farm/barn-field` |
| `greenhouse` | `farm/main-house` |
| `greenhouse-nursery` | `farm/nursery` |

The broker delivers QoS 1 non-retained samples on `<root>/sample`. For example, the East field controller reads `farm/east-field/sample`, replies on `farm/east-field/decision` with the accepted `run` and `seq`, and publishes retained availability on `farm/east-field/status`. The browser sketch reads the same samples and publishes on `farm/east-field/browser/decision` and `farm/east-field/browser/status`. Each client sets a Last Will on its status topic for unexpected disconnects.

Outdoor samples accept `sensor.humidityPct` as `null`. The ESP32 uses humidity for the greenhouse fan, daylight for automatic lighting, both soil probes for moisture decisions, and `sensor.rainMmH` for outdoor rain pauses. Fire detection uses `sensor.temperatureC` and the optional `thresholds.fireTempOn`, which accepts 35–100°C and defaults to 55°C. Freshness expires in five seconds. A disconnect disables outputs and requires a newer sample before they can start again. Reusing the same authenticated account for competing processes can disconnect an active controller.

References [Wokwi CLI authentication](https://docs.wokwi.com/wokwi-ci/cli-usage), [Wokwi automation scenarios](https://docs.wokwi.com/wokwi-ci/automation-scenarios), [Wokwi Private Gateway](https://docs.wokwi.com/guides/esp32-wifi#the-private-gateway).
