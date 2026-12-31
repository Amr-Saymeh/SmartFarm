# SmartFarm | IoT source

**Wokwi ESP32**  
<https://wokwi.com/projects/482788826730855425>

**ThingSpeak charts**  
<https://thingspeak.mathworks.com/channels/3611600>

Anyone can view the charts. Use [local setup](http://127.0.0.1:18880/farm/setup) only to configure uploads on this computer.

The public project and the [included circuit](SmartFarm/firmware/browser/README.md) have the same sketch. Start the simulation and turn the three dials on the left. The Serial Monitor shows nitrogen, phosphorus and potassium in mg/kg. No CI token is needed.

The Windows launcher can reuse the owner's encrypted channel profile at `%LOCALAPPDATA%\SmartFarm\channel-3611600.dpapi`. This profile stays on the owner's PC. A copy configured through the local setup page takes priority. The gateway uploads one area every 16 seconds. The area name, decision and N/P/K values travel in the status string. Field 1 stores soil moisture, 2 temperature, 3 greenhouse humidity, 4 greenhouse light, 5 outdoor rainfall, 7 reservoir and 8 flow. Field 6 is unused.

## Run and edit

1. Extract the whole submission. On Windows, open `Simulation/Start-SmartFarm.bat` and choose **Enter farm**. Press **W** for Wokwi, **T** for ThingSpeak or **L** to list all links.
2. Open [Node-RED](http://127.0.0.1:18880/farm-editor/) to inspect or edit **Farm Automation** and **Dashboard**. The original export is [flows.json](SmartFarm/gateway/flows.json). The launcher supplies the broker credentials and the farm and dashboard objects that the flows use.
3. Choose an area in the [dashboard](http://127.0.0.1:18880/farm-dashboard/). Change soil moisture in the simulation from 25% to 45% in clear weather with a full tank. Watch the irrigation state and flow rate.

## Find the code

| Folder under SmartFarm | Purpose |
| --- | --- |
| [firmware](SmartFarm/firmware/README.md) | ESP32 decision logic, Wokwi projects, native host and controller tests |
| gateway | Node-RED, MQTT, dashboard, local history, ThingSpeak uploads and phone bridge |
| [mobile](SmartFarm/mobile/README.md) | Installable phone app, pairing relay, example configuration and tests |
| scripts | Service startup, local accounts and the [East field ESP32 emulator](SmartFarm/docs/LOCAL_ESP32.md) |
| public-demo and matlab | Read-only monitor and offline history analysis |

## Verify or rebuild

From the folder containing **Simulation** and **Source**, run the following command in Windows PowerShell. It uses the bundled runtime and controller for offline tests.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Source\Check-Source.ps1
```

For development, use a separate copy of Source and Node.js 24. Run `npm install`, `npm run build` and `npm test` inside `SmartFarm/mobile` to generate the phone libraries and icons. Then run `npm ci` and `npm test` inside `SmartFarm/gateway`. The controller build steps are in the firmware guide. The launchers in Source are for development. The playable farm is under Simulation.
