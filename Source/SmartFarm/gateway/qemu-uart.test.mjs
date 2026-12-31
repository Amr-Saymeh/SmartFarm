import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { bridgeQemuUart } from './qemu-uart.mjs';

const controller = 'field-east';
const topic = 'farm/east-field';
const run = 'unreal-attempt';
const source = 'esp32-qemu-serial';

function sample(seq) {
    return {
        v: 1, controller, run, seq,
        sensor: { soilA: 15, soilB: 17, temperatureC: 22, humidityPct: 40, sunPct: 72, rainMmH: 0,
            tankPct: 63, flowLpm: 0 },
        equipment: { pump: true, irrigation: true, ventilation: true, lighting: true },
        thresholds: { soilOn: 32, soilOff: 42, heatOn: 30, humidityOn: 78, fireTempOn: 55, tankMin: 12 },
    };
}

function decision(seq, fields = {}) {
    return JSON.stringify({
        v: 1, controller, run, seq, reason: 'dry_soil', warnings: [],
        actuators: { irrigation: true, ventilation: false, lighting: false }, ...fields,
    });
}

test('the QEMU adapter forwards only fresh East samples and matching UART decisions', async t => {
    const server = createServer();
    const peers = new Set();
    server.on('connection', socket => {
        peers.add(socket);
        socket.on('close', () => peers.delete(socket));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const client = new EventEmitter();
    const published = [];
    client.connected = true;
    client.subscribe = (name, options, callback) => {
        assert.equal(name, `${topic}/sample`);
        callback(null, [{ topic: name, qos: options.qos }]);
    };
    client.publish = (name, value, options) => {
        published.push({ name, packet: JSON.parse(value), options });
        client.emit('publish');
    };
    let now = 10_000;
    const pendingPeer = once(server, 'connection', { signal: AbortSignal.timeout(3000) });
    const stop = bridgeQemuUart(client, { port: server.address().port, retryMs: 30, clock: () => now, log: { info() {}, warn() {} } });
    t.after(async () => {
        stop();
        for (const socket of peers) socket.destroy();
        await new Promise(resolve => server.close(resolve));
    });
    const [board] = await pendingPeer;
    board.setEncoding('utf8');
    let boardData = '';
    board.on('data', chunk => { boardData += chunk; });
    async function waitFor(label, check, emitter, event) {
        const signal = AbortSignal.timeout(3000);
        for (let found = check(); !found; found = check()) {
            try { await once(emitter, event, { signal }); }
            catch (error) { throw new Error(`Waiting for ${label}: ${JSON.stringify(published)}`, { cause: error }); }
        }
    }
    const hasState = state => published.some(event => event.name === `${topic}/qemu/status`
        && event.packet.state === state && event.packet.source === source && event.options.retain);
    const decisions = () => published.filter(event => event.name === `${topic}/qemu/decision`);
    const send = (seq, packet) => client.emit('message', `${topic}/sample`, JSON.stringify(sample(seq)), packet);

    await waitFor('initial QEMU status', () => hasState('waiting'), client, 'publish');
    send(1, { retain: true });
    const nutrientSample = sample(2);
    const nutrients = { nitrogenMgKg: 30, phosphorusMgKg: 12.5, potassiumMgKg: 97 };
    Object.assign(nutrientSample.sensor, nutrients);
    client.emit('message', `${topic}/sample`, JSON.stringify({ ...nutrientSample, probes: [
        { id: 'east-probe-01', ...nutrients, crop: 'corn', state: 'ready', growthPct: 100, healthPct: 94 },
    ] }));
    await waitFor('sample 2', () => boardData.includes('\n'), board, 'data');
    assert.deepEqual(JSON.parse(boardData), nutrientSample);
    boardData = '';
    board.write(`boot message\r\n${'x'.repeat(2300)}${decision(2)}\r\n${decision(1)}\n`);
    board.write(`${decision(2, { controller: 'field-west' })}\n${decision(2, { run: 'old-run' })}\n`);
    const correct = decision(2);
    board.write(correct.slice(0, 35));
    board.write(`${correct.slice(35)}\r\n${correct}\n`);
    await waitFor('decision 2', () => decisions().length, client, 'publish');
    assert.equal(hasState('ready'), true);

    send(3);
    await waitFor('sample 3', () => boardData.includes('\n'), board, 'data');
    now += 5000;
    board.write(`${decision(3)}\n`);
    boardData = '';
    send(4);
    await waitFor('sample 4', () => boardData.includes('\n'), board, 'data');
    board.write(`${decision(4)}\n`);
    await waitFor('decision 4', () => decisions().length >= 2, client, 'publish');
    assert.deepEqual(decisions().map(({ packet, options }) => [packet.seq, options.retain]), [[2, undefined], [4, undefined]]);

    const replacement = once(server, 'connection', { signal: AbortSignal.timeout(3000) });
    board.destroy();
    await waitFor('disconnect status', () => published.at(-1)?.packet.state === 'offline', client, 'publish');
    await replacement;
    await waitFor('reconnect status', () => published.at(-1)?.packet.state === 'waiting', client, 'publish');
});
