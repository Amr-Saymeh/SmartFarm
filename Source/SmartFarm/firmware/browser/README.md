# Smart Farm in the free Wokwi browser simulator

**Public ESP32 project**  
<https://wokwi.com/projects/482788826730855425>

The public board and this folder include the same N, P and K dials. Press Play and watch the NPK line in the Serial Monitor.

This ESP32 board runs the same decision core as the farm controllers. The mode switch selects **Field** or **Greenhouse**. In Field mode the DHT22 provides temperature, and the rain dial provides the land rainfall reading that pauses routine irrigation. In Greenhouse mode the same DHT22 provides temperature and humidity for the fan. The daylight sensor controls the service lights in Field mode and grow lights in Greenhouse mode. Two soil dials and the reservoir dial are shared. Blue shows irrigation, green shows the fan, yellow shows the lights, and red shows a warning.

## Save the circuit in your Wokwi account

1. Sign into your own Wokwi account and open a new ESP32 project. [Wokwi ESP32 template](https://wokwi.com/projects/new/esp32)
2. Paste [the complete sketch](sketch.ino) into `sketch.ino` and [the circuit](diagram.json) into `diagram.json`.
3. Use **Library Manager** to add **DHT sensor library**. Open the `libraries.txt` tab it creates and replace the contents with the [project library list](libraries.txt). [Wokwi library guide](https://docs.wokwi.com/guides/libraries)
4. Click **Save**, name it **Smart Farm ESP32**, and copy its link from **Share**. You can edit the original from your [Wokwi Projects dashboard](https://wokwi.com/dashboard/projects).
5. Click the green **Start Simulation** button. The Serial Monitor shows the measurements and the ESP32’s decision.

The free browser project runs without a CI token. It starts with the dials, DHT22 and LEDs so anyone with the share link can try the circuit.

The **N, P and K** dials simulate a soil nutrient probe. They start near **58 mg/kg nitrogen, 32 mg/kg phosphorus and 84 mg/kg potassium**. Turn each dial to see its value change in the Serial Monitor. The demo scale is 0–200 mg/kg.

## Optional browser connection to the East field

The packaged demonstration uses the local ESP32 emulator. These optional development steps require a suitable public MQTT endpoint and an available Wokwi Wi-Fi gateway. For offline tests, use the bench below.

1. Start the local Smart Farm stack, Unreal and the public demo endpoint.
2. From the source root in PowerShell 7, run `.\SmartFarm\scripts\Copy-FarmWokwiConnection.ps1` to copy the private connection line.
3. Start the Wokwi simulation. Paste the line into the Serial Monitor and press **Enter**. It has the format `connect <public-hostname> <controller-code>`. Keep the connection line in the Serial Monitor and out of the saved sketch.
4. Look for **Mosquitto connected** followed by **Unreal East field** and a decision in the Serial Monitor. In this mode the ESP32 responds to Unreal’s East-field telemetry. The dials are available again in bench mode.
5. In Unreal, select **East field** and lower soil moisture below 25% with clear weather and enough reservoir water. The blue LED and the East-field sprinklers should turn on together. Raise moisture past 42% and verify both turn off.
6. Enter `disconnect` to return to the bench and release East field back to the local controller.

In live mode, the NPK line shows the East field’s average for each nutrient. Plant a crop in Unreal and watch the values fall as it grows. Apply fertilizer and watch them rise. A dash pair (`--`) means no valid reading was received. Nutrient readings leave the automatic watering and safety rules unchanged.

The public Wokwi link shows the editable circuit and public source. The simulator uses Wokwi’s Public Gateway for the optional live connection, which is intended for classroom telemetry. [Wokwi Wi-Fi guide](https://docs.wokwi.com/guides/esp32-wifi#the-public-gateway)

## Try the bench

| Action | Expected GPIO output |
| --- | --- |
| Turn both soil dials to 27% or lower with the tank at least 12% and the field rain dial at zero. | Blue switches on. Raise both to 42% to turn it off. |
| In Greenhouse mode, heat the DHT22 to 35°C or raise humidity above 84%. | Green switches on. |
| Set the daylight sensor to near darkness. | Yellow switches on. |
| Raise the DHT22 temperature to at least 55°C. | The red alert turns on. Blue also turns on if the tank has enough water. Lower the tank to stop water while the warning stays visible. |
| Move the mode switch to **Field** and increase the rain dial while soil is dry. | Routine outdoor watering pauses. |
| Set the two soil dials more than 22 percentage points apart. | Red shows a probe disagreement and routine watering pauses. |

To refresh the self-contained sketch after a firmware change, run `Export-BrowserWokwi.ps1` from the firmware directory.
