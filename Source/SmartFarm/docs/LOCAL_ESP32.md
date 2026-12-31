# How the East field reaches the ESP32

The Windows simulation boots the East field firmware in Espressif QEMU. Node-RED receives an Unreal sample and publishes it to local Mosquitto. The adapter in `gateway/qemu-uart.mjs` forwards the sample from `farm/east-field/sample` over a loopback serial connection. The emulated ESP32 responds with a decision using the same run and sequence number. The adapter publishes this to `farm/east-field/decision`. Node-RED checks the reply and makes it available to Unreal. If the emulator becomes unavailable, a native controller can take over.

## Check the result

In the extracted **Simulation** directory, run `Start-SmartFarm.bat` and enter the farm. Click the East field, choose clear weather and keep the reservoir above 20%. Set soil moisture to 25%. Check that irrigation starts, then raise moisture to 45% and check that flow returns to zero. Select East field in the [local dashboard](http://127.0.0.1:18880/farm-dashboard/) to see controller and sensor updates.

## Rebuild for development

1. In a working copy of **Source**, build the gateway and phone libraries as described in the [source index](../../README.md). Install [the controller dependencies](../firmware/README.md) and make sure the native controller builds with the Windows C++ toolchain.
2. From **Source** in PowerShell 7, run `.\SmartFarm\firmware\Build-Native.ps1` and `.\SmartFarm\firmware\Build-Esp32.ps1 -Mode Serial -Controller field-east`. Use the 4 MB merged image generated under `SmartFarm/firmware/build/wokwi-serial/field-east/build`.
3. Run `.\SmartFarm\scripts\Bootstrap-FarmPortable.ps1 -ServicesOnly` to provision local tools and accounts. The launcher looks for [Espressif QEMU](https://github.com/espressif/qemu/releases/tag/esp-develop-9.2.2-20261109) under `Saved/SmartFarm/Tools/Qemu202611/qemu/bin`. Start the game separately, using the same local services. Stop with `.\SmartFarm\scripts\Bootstrap-FarmPortable.ps1 -Stop`.

The local serial route needs no Wokwi token or cloud pairing.
