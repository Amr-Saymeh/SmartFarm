import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { controllerIds } from './protocol.mjs';

const directory = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
const source = process.argv[4] ?? 'wokwi-esp32-serial';
const config = JSON.parse(await readFile(join(directory, 'broker.local.json'), 'utf8'));
const origin = `http://127.0.0.1:${config.gatewayPort}/farm/v1/`;

async function api(path, value) {
    const response = await fetch(`${origin}${path}`, {
        signal: AbortSignal.timeout(3000),
        ...(value === undefined ? {} : {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
        }),
    });
    assert(response.ok, `${path} returned HTTP ${response.status}`);
    return response.json();
}

async function waitFor(label, observe, timeoutMs) {
    const end = Date.now() + timeoutMs;
    do {
        const observation = await observe();
        if (observation) return observation;
        await delay(600);
    } while (Date.now() < end);
    assert.fail(`Timed out awaiting ${label}`);
}

function allControllersLive(state) {
    return controllerIds.every(id => state.controllers[id]?.status === 'online'
        && state.controllers[id].source === source && state.controllers[id]?.decision?.run === state.controllers[id]?.sample?.run);
}

if ((await api('health')).cloud === 'simulated-offline') await api('cloud', { offline: false });
const baseline = await api('health');
const first = await waitFor('a real farm sample and cloud write', async () => {
    const state = await api('state');
    return state.broker === 'online' && allControllersLive(state) && state.cloud === 'online'
        && state.cloudLastAcceptedAt > (baseline.cloudLastAcceptedAt ?? 0) ? state : null;
}, 130000);
console.log(`Realtime decisions confirmed from ${source} and ThingSpeak accepted its first reading this run.`);

const outageStartedAt = Date.now();
const healthyStart = Object.fromEntries(controllerIds.map(id => [id, first.controllers[id].decision.seq]));
await api('cloud', { offline: true });
let paused;
try {
    paused = await waitFor('an uninterrupted local cycle and an offline cloud backlog', async () => {
        const state = await api('state');
        const newer = controllerIds.every(id => state.controllers[id]?.decision?.seq > healthyStart[id]);
        return state.cloud === 'simulated-offline' && state.cloudQueueLength > first.cloudQueueLength
            && state.cloudLastAcceptedAt === first.cloudLastAcceptedAt && newer && allControllersLive(state) ? state : null;
    }, 23000);
} finally {
    await api('cloud', { offline: false });
}
const outageEndedAt = Date.now();
const recovered = await waitFor('ThingSpeak acceptance of a sample collected during the outage', async () => {
    const state = await api('state');
    if (state.cloud !== 'online' || state.cloudLastAcceptedAt <= first.cloudLastAcceptedAt || !allControllersLive(state)) return null;
    const lines = (await readFile(join(directory, 'cloud-accepted.ndjson'), 'utf8')).trim().split('\n');
    const measurement = lines.map(line => JSON.parse(line)).find(item => {
        const sampledAt = Date.parse(item.fields.created_at);
        return sampledAt >= outageStartedAt && sampledAt <= outageEndedAt && item.acceptedAt >= outageEndedAt;
    });
    return measurement ? { measurement, state } : null;
}, 45000);

const evidence = {
    testedAt: new Date().toISOString(),
    brains: source,
    outageSeconds: (outageEndedAt - outageStartedAt) / 1000,
    controllers: Object.fromEntries(controllerIds.map(id => [id, {
        onlineDuringOutage: paused.controllers[id].status === 'online',
        decisionSequenceBefore: healthyStart[id], decisionSequenceDuring: paused.controllers[id].decision.seq,
    }])),
    waitingDuringOutage: paused.cloudQueueLength,
    waitingAfterRecovery: recovered.state.cloudQueueLength,
    recoveredReading: { entryId: recovered.measurement.entryId, ...recovered.measurement.fields },
};
await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(`Cloud replay confirmed for ThingSpeak entry ${evidence.recoveredReading.entryId}.`);
