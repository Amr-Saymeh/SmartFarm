# Portable Smart Farm controllers

This source folder keeps the original SHA-256 values. The matching binaries are in `Simulation/Services/firmware/portable` in the extracted submission. Arduino and Visual Studio are only needed to rebuild the binaries.

| File | Purpose |
| --- | --- |
| `field-east-flash.bin` | 4 MB ESP32 flash image for the East field, including the bootloader and partition table. Run it with Espressif QEMU `esp-develop-9.2.2-20261109`. |
| `controller_host.exe` | Native x64 controller for the local farm and fallback. The executable includes its C++ runtime and imports only Windows’ built-in `KERNEL32.dll`. |
| `SHA256SUMS.txt` | SHA-256 checksums for the two binaries. |

The flash image was built with Arduino ESP32 core 3.3.5 using `Build-Esp32.ps1 -Mode Serial -Controller field-east`. The Windows executable was built with MSVC 14.44.35207 and ArduinoJson 7.4.2 from the same farm controller source. [Build instructions](../README.md) · [Verified QEMU release](https://github.com/espressif/qemu/releases/tag/esp-develop-9.2.2-20261109)

The packaged flash image booted in QEMU and processed dry and wet soil samples over UART. It turned watering on for dry soil, turned it off at the target moisture, and started emergency watering at 55°C during rain. It reported `stale` after disconnect. The packaged Windows executable passed the JSON protocol tests for freshness, duplicate samples, link loss, nursery control and the outdoor Barn field.
