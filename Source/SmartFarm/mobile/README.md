# SmartFarm Pocket

[Install on a phone](https://smartfarm-pocket.pages.dev/) · [Pair on the PC](http://127.0.0.1:18880/farm/phone) · [Node-RED](http://127.0.0.1:18880/farm-editor/) · [Dashboard](http://127.0.0.1:18880/farm-dashboard/)

## Try it in class

1. Run **Simulation/Start-SmartFarm.bat** from the extracted submission. Choose **Enter farm** and leave the simulation running.
2. On the phone, open SmartFarm Pocket and tap **Install**. On iPhone use Safari → Share → Add to Home Screen. Launch the app from the new icon.
3. If the phone is already paired, reopen the app. For a new phone, open **Pair your phone** on the PC and press **Create pairing code**. Enter the four-digit PIN in the app or scan the QR. Check that both screens show the same three-digit confirmation number, then click **Approve phone** on the PC within two minutes.
4. Tap a field or swipe sideways. Under **Controls**, choose **Run all sprinklers** for that area or **Whole farm → Run all farm sprinklers** for all connected areas. **Pause all** pauses watering and **Auto** restores automatic control. Run and Pause last ten simulation seconds. Group controls reset individual overrides. Low tanks and equipment faults can prevent watering. For one head, use **Individual sprinklers**.
5. Open **Crops**, choose a single empty bed, tap **Lettuce**, then **Fertilize**. Watch that probe's N, P and K readings. Harvest when ready. Choosing **All beds** applies the action to eligible beds in that area.
6. Open **Alerts** and enable phone notifications. On the PC pairing page, click **Send test** beside your phone. With the farm running, place a fire, simulate a probe fault or lower a reservoir to 19%. Tap an alert to see its area. **Fire history** keeps the last 12 incidents from the current run, even if the fire went out before the next phone update.
7. Disconnect from the phone settings or the PC pairing page to revoke access. Keep the code private. Select **Pair another phone** on the PC to add another device. Each phone needs its own PIN and approval. Disconnecting one phone leaves the others connected. Only the optional phone connection requires the cloud relay.

## How to explain it

**Unreal → Node-RED → Mosquitto → Node-RED → phone.** Unreal posts the readings to the existing local Node-RED gateway. Node-RED publishes separate probe readings to the local Mosquitto broker. For example, `farm/east-field/1/temp` is the first East probe. The subscription `farm/+/+/temp` matches all areas and all probe numbers. Node-RED groups by area and sample, and the phone shares those averages with the dashboard. The same logic handles moisture, NPK and greenhouse humidity. The farm checks individual probes for local faults and nutrient shortages. Unreal reports a fire flag and a counter for each area. The PC remembers each new incident, requests an immediate refresh and sends a separate high-priority notification if enabled. Older game builds fall back to heat readings and controller decisions.

**Phone → Cloudflare → Node-RED → Unreal.** The phone uses HTTPS. The Pages Function holds the latest snapshot and one short-lived request per phone in D1. The gateway passes commands to Unreal one at a time and returns each reply to the phone that sent it. The paired PC contacts the relay over outbound HTTPS. The existing Node-RED `/farm/v1/state` response delivers a validated manual request to the game. Unreal applies the same checks as its sidebar and posts a matching result with the next sample. The phone previews an action immediately. Once Unreal responds, it shows the result and replaces the preview with the real readings. A whole-farm request uses a single irrigation command with the special target `all-areas`. Unreal checks each connected area and reports how many were updated or skipped. If the farm stops, the app shows the last readings and disables controls. The automatic controller still receives `farm/east-field/sample` and publishes `farm/east-field/decision`.

**Show the MQTT traffic.** To watch a manual action, connect an MQTT In node to Debug in the existing editor. Select the **SmartFarm Mosquitto** broker, topic `farm/+/mobile/+`, JSON output, QoS 0. The two messages end in `request` and `result`. Their IDs match. They are non-retained copies for observation. Publishing to these topics cannot drive the game. The phone has no broker credentials. No public access to the Node-RED editor or inbound PC port is required.

## Files

- `public/` contains the installable app, original simple sprout logo and locally hosted Lucide icons. `functions/api/` contains the pairing and command relay.
- `../gateway/mobile.mjs` handles desktop updates, QR generation and notifications. `../gateway/mobile-alerts.mjs` contains alert rules. The gateway can run without a phone.
- `schema.sql` defines the pairing and command tables. The source ships with `wrangler.example.json`. An independent deployment needs its own Pages project and D1 database with the DB binding. Replace the example names and database ID in a local wrangler.json, apply schema.sql, then update the Pages address in the local bridge and PC page. No account changes are required for the submitted demo.
- To rebuild the bundled desktop libraries and phone icons on a development PC with Node 24, run `npm install`, `npm run build` and `npm test` here. The portable Windows demo already includes the libraries. Running the app requires none of these steps.
