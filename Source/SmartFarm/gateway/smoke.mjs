import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { controllerIds } from './protocol.mjs';

const origin = 'http://127.0.0.1:18880';
const report = [];
const sessions = Object.fromEntries(controllerIds.map(controller => [controller, { run: randomUUID(), seq: 0 }]));
const sensorDefaults = {
    soilA: 55, soilB: 54, temperatureC: 24, humidityPct: 62, sunPct: 74,
    rainMmH: 0, tankPct: 80, flowLpm: 18,
};

async function api(path, value) {
    const response = await fetch(`${origin}/farm/v1/${path}`, {
        signal: AbortSignal.timeout(3000),
        ...(value === undefined ? {} : {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
        }),
    });
    assert(response.ok, `${path} returned ${response.status}`);
    return response.json();
}

async function sendSample(controller, sensor, equipment) {
    const session = sessions[controller];
    return api('samples', {
        v: 1, controller, run: session.run, seq: ++session.seq,
        sensor: { ...sensorDefaults, ...sensor },
        equipment: { pump: true, irrigation: true, ventilation: true, lighting: true, ...equipment },
        thresholds: { soilOn: 27, soilOff: 42, heatOn: 29, humidityOn: 84, fireTempOn: 55, tankMin: 12 },
    });
}

async function scenario(name, controller, sensor, expected, options = {}) {
    let current;
    for (let attempt = 0; attempt < 14; attempt += 1) {
        await sendSample(controller, sensor, options.equipment);
        await delay(180);
        const snapshot = await api('state');
        const state = snapshot.controllers[controller];
        current = state.decision;
        if (state.status !== 'online' || current?.run !== sessions[controller].run || current?.seq !== sessions[controller].seq) continue;
        if (Object.entries(expected).some(([actuator, value]) => current.actuators[actuator] !== value)) continue;
        if (options.warning && !current.warnings.includes(options.warning)) continue;
        assert(!options.cloud || snapshot.cloud === options.cloud);
        report.push({ name, controller, sensor, expected, actual: current, result: 'pass' });
        return;
    }
    report.push({ name, controller, sensor, expected, actual: current, result: 'fail' });
    assert.fail(`Unexpected result for ${name}. ${JSON.stringify(current)}`);
}

try {
    await scenario('Normal irrigated soil holds', 'field-east', {}, { irrigation: false });
    await scenario('Dry soil starts irrigation', 'field-east', { soilA: 19, soilB: 20 }, { irrigation: true });
    await scenario('Other field remains independent', 'field-west', {}, { irrigation: false });
    await scenario('Recovered soil stops irrigation', 'field-east', { soilA: 55, soilB: 54 }, { irrigation: false });
    await scenario('Rain holds routine irrigation', 'field-east', { soilA: 19, soilB: 20, rainMmH: 4 }, { irrigation: false });
    await scenario('One disconnected probe falls back to the healthy probe', 'field-east', { soilA: null, soilB: 19 }, { irrigation: true });
    await scenario('Fire temperature overrides rain and routine logic', 'field-west', { temperatureC: 66, rainMmH: 6 }, { irrigation: true });
    await scenario('Water shortage releases sprinkler', 'field-west', { temperatureC: 66, tankPct: 6 }, { irrigation: false });
    await scenario('Barn field has independent irrigation', 'field-barn', { soilA: 19, soilB: 20 }, { irrigation: true });
    await scenario('Pump fault releases sprinkler', 'field-east', { soilA: 19, soilB: 20 }, { irrigation: false }, { equipment: { pump: false } });
    await scenario('Greenhouse ventilates and waters independently of rain', 'greenhouse', { soilA: 19, soilB: 20, temperatureC: 34, humidityPct: 88, rainMmH: 5 }, { irrigation: true, ventilation: true });
    await scenario('Low light starts greenhouse lamps', 'greenhouse', { sunPct: 2 }, { lighting: true });
    const cloudReset = await api('health');
    try {
        await api('cloud', { offline: true });
        await scenario('Cloud outage leaves local irrigation available', 'field-east', { soilA: 18, soilB: 20 }, { irrigation: true }, { cloud: 'simulated-offline' });
    } finally {
        if (cloudReset.cloud !== 'simulated-offline') await api('cloud', { offline: false });
    }
    await delay(5300);
    const expired = (await api('state')).controllers['field-east'];
    assert.equal(expired.decision, null);
    assert.notEqual(expired.status, 'online');
    report.push({ name: 'No sample refresh releases the decision lease', expected: 'no decision', actual: expired.status, result: 'pass' });
    const history = await api('history?controller=field-east&limit=60');
    assert(history.readings.length > 0);
    console.log(`${report.length} real Node-RED/Mosquitto/controller scenarios passed`);
} finally {
    if (process.argv[2]) {
        await mkdir(process.argv[2], { recursive: true });
        await writeFile(`${process.argv[2]}/local-loop.json`, `${JSON.stringify({
            testedAt: new Date().toISOString(), transport: 'HTTP via Node-RED, authenticated MQTT via Mosquitto',
            controller: 'Native execution of the ESP32 firmware decision code. No Wokwi or Unreal assertion.', scenarios: report,
        }, null, 2)}\n`);
    }
}
