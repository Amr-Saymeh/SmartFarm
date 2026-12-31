# SmartFarm

**[Download SmartFarm from GitHub Releases](https://github.com/Amr-Saymeh/SmartFarm/releases/latest)**

Under **Assets**, choose **Source code (zip)**. Extract the whole ZIP, then run `Simulation\Start-SmartFarm.bat` on Windows. The launcher downloads the two game files once (about 605 MB total).

We built a farm in Unreal Engine to see what happens when three fields and two greenhouses share the same weather but need different amounts of water. You can plant a crop, change the soil moisture or give a probe a bad reading and watch the sprinklers respond.

[**Read the report**](Report.pdf) · [Slides](Presentation.pdf) · [System diagram](Architecture.pdf) · [Wokwi ESP32](https://wokwi.com/projects/482788826730855425) · [Public ThingSpeak charts](https://thingspeak.mathworks.com/channels/3611600)

![East field in SmartFarm with the planting controls and live soil readings](Evidence/crop_field.png)

## Try it in a browser

Open [our circuit in Wokwi](https://wokwi.com/projects/482788826730855425) and press **Play**. Leave the reservoir full and the rain dial at zero. Turn both soil dials down to **20%** to light the blue irrigation LED, then up to **50%** to turn it off. The three dials on the left change nitrogen, phosphorus and potassium in the Serial Monitor.

The circuit runs on its own. [ThingSpeak](https://thingspeak.mathworks.com/channels/3611600) shows readings saved by the farm. Anyone can view them without signing in.

## Run the farm on Windows

1. Open [GitHub Releases](https://github.com/Amr-Saymeh/SmartFarm/releases/latest) and select **Assets → Source code (zip)**. Extract the whole ZIP to a short, writable path such as `C:\Farm`.
2. In the extracted folder, open `Simulation` and double-click `Start-SmartFarm.bat`. Keep the console open. The launcher checks and reuses the game files. The full course ZIP already includes both.
3. Choose **Enter farm**. Click a field and open the [Node-RED dashboard](http://127.0.0.1:18880/farm-dashboard/) on the same PC. Choose the same area in the dashboard.
4. When you finish, exit the game. [Stop-SmartFarm.bat](Simulation/Stop-SmartFarm.bat) stops services started by this copy. If the console says it reused another copy, use the stop file in the folder it names.

Use Windows 10 or 11 (x64). The Unreal Editor and a Wokwi CI subscription are unnecessary. For a DirectX 12 error, run `Start-SmartFarm.bat --dx11` from the Simulation folder.

<details>
<summary>If the automatic download fails</summary>

Download both files from the [Windows game files release](https://github.com/Amr-Saymeh/SmartFarm/releases/tag/game-v1) and put them in these folders inside the extracted project.

| File | Destination folder |
| --- | --- |
| `IOT_Project.exe` | `Simulation\Game\IOT_Project\Binaries\Win64` |
| `IOT_Project-Windows.ucas` | `Simulation\Game\IOT_Project\Content\Paks` |

Run `Simulation\Start-SmartFarm.bat` again.

</details>

## What to try first

| In the farm | What to watch |
| --- | --- |
| Choose clear weather, 24 °C and an 80% tank. Set the soil to 25%, then 37%, then 45%. | Watering starts, continues, then stops. Compare the moisture and flow graphs. |
| Set the tank to 6% and the soil to 25%. | The controller keeps the pump off to protect it. |
| Select a probe, choose **Simulate faulty reading** and enter 120%. | The dashboard separates the raw average from the accepted value. Select **Reset to normal** to see it recover. |
| Plant corn in an empty bed. Harvest it when ready, then fertilize. | Watch the crop grow and compare its N, P and K readings before and after harvest. |

## Follow a reading

Unreal sends measurements to Node-RED over HTTP. Mosquitto delivers each MQTT message to the right controller. Its decision returns through Node-RED, and Unreal reports the resulting water flow. On Windows the East field runs ESP32 firmware in QEMU. The other areas use the same C++ rules locally.

![Dashboard showing how a faulty probe changes the raw and accepted moisture readings](Evidence/Fault.jpg)

These links work on the PC running SmartFarm.

| Open | What you can do |
| --- | --- |
| [Dashboard](http://127.0.0.1:18880/farm-dashboard/) | Compare probes, watch water flow and inspect faults for one area. |
| [Node-RED editor](http://127.0.0.1:18880/farm-editor/) | Follow the **Farm Automation** and **Dashboard** flows. |
| [Pair phones](http://127.0.0.1:18880/farm/phone) | Create a four-digit code, enter it in [SmartFarm Pocket](https://smartfarm-pocket.pages.dev/) and approve it on the PC. Select **Pair another phone** for each additional device. |
| [ThingSpeak setup](http://127.0.0.1:18880/farm/setup) | Configure uploads with your own authorized keys. Local control works offline. |

## Project files

- [Simulation](Simulation/) contains the playable build, launchers and [Node-RED guide](Simulation/Project/SmartFarm%20Node-RED%20Guide.pdf).
- [Source](Source/README.md) contains the [ESP32 firmware](Source/SmartFarm/firmware/), [editable Node-RED flows](Source/SmartFarm/gateway/flows.json), [phone app](Source/SmartFarm/mobile/) and instructions for running the tests.
- [Evidence](Evidence/) includes screenshots, [controller results](Evidence/Scenarios/Results.json) and [five readings checked against ThingSpeak](Evidence/ThingSpeak-history.csv).

<details>
<summary>Linux and services-only startup</summary>

On Linux x86_64, open a terminal in `Simulation` and run `bash Start-SmartFarm-Linux.sh`. This starts the local services. Launch `Game/IOT_Project.exe` separately with a compatible Windows game runner. See the [setup notes](Simulation/START%20HERE.txt) for prerequisites.

To run just the local services, use `Start-SmartFarm.bat --services-only` on Windows or `bash Start-SmartFarm-Linux.sh --services-only` on Linux. This skips the game download.

</details>

## Team

| Student | ID | Contribution |
| --- | --- | --- |
| Amr Saymeh | 12323561 | Unreal simulation, HTTP integration and SmartFarm Pocket |
| Ashour Jarrar | 12324069 | ESP32 firmware, Wokwi circuit and MQTT |
| Kareem Halaweh | 12327129 | Node-RED flows, dashboard and ThingSpeak |

Internet of Things group project · Instructor Momen Abu Ghazaleh

