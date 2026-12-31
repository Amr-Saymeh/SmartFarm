SmartFarm
Internet of Things group project

Amr Saymeh 12323561   Ashour Jarrar 12324069   Kareem Halaweh 12327129

Download SmartFarm from GitHub Releases
https://github.com/Amr-Saymeh/SmartFarm/releases/latest
Under Assets, choose Source code (zip). Extract the whole ZIP, then run
Simulation\Start-SmartFarm.bat on Windows. The launcher downloads the two
game files once. If you have the full course ZIP, both are already included.

Start here
Open Report.pdf for the project, Presentation.pdf for the talk and
Architecture.pdf to follow a reading from the field to the controller.

Try it without installing anything
ESP32 circuit      https://wokwi.com/projects/482788826730855425
Public charts      https://thingspeak.mathworks.com/channels/3611600
Phone app          https://smartfarm-pocket.pages.dev/
GitHub             https://github.com/Amr-Saymeh/SmartFarm

Press Play in Wokwi. Keep the tank full and rain at zero. Turn both soil
dials down to 20% and the blue LED lights up. At 50% it goes out. The
N, P and K dials change the nutrient readings in the Serial Monitor.

Run on Windows 10 or 11 (x64)
1. Extract the whole folder to a short, writable path such as C:\Farm.
2. Open Simulation\Start-SmartFarm.bat. Leave the console open.
   Allow about 605 MB for the first game download from GitHub.
3. Choose Enter farm. Click a field to focus on it.
4. Open the dashboard on the same PC and select the same field.
5. Exit the game and run Simulation\Stop-SmartFarm.bat. If the console
   lists another copy as the service owner, run its stop file there.

Dashboard          http://127.0.0.1:18880/farm-dashboard/
Node-RED editor    http://127.0.0.1:18880/farm-editor/
Phone pairing      http://127.0.0.1:18880/farm/phone
East field log     http://127.0.0.1:18880/farm/v1/history?controller=field-east&limit=60
ThingSpeak setup   http://127.0.0.1:18880/farm/setup

Try watering
In clear weather at 24 °C, keep the tank at 80% and choose Auto.
Set soil moisture to 25%, then 37%, then 45%. Watch watering start,
continue and stop. Try 25% again with the tank at 6% to see the pump
protection. The local dashboard shows the reason for each decision.

To connect more phones, choose Pair another phone on the PC. Each phone
needs a new PIN and approval. Disconnect each device separately.
For Linux and services-only startup, see Simulation\START HERE.txt.
To edit the flows or firmware, see Source\README.md. The Evidence folder
includes screenshots, test results and the readings saved to ThingSpeak.
Anyone can view the public charts. Uploading requires authorized keys
stored on the farm PC. Local controls work without ThingSpeak.
