import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer as httpServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as tcpServer } from 'node:net';
import test from 'node:test';
import { createPublicDemo } from './server.mjs';

const requireGateway = createRequire(new URL('../gateway/package.json', import.meta.url));
const { WebSocket } = requireGateway('ws');
const { generate: mqttPacket } = requireGateway('mqtt-packet');
const token = randomBytes(32).toString('base64url');

async function listening(server) {
    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    return server.address().port;
}

function stop(server) {
    return new Promise(resolve => server.close(resolve));
}

test('Public dashboard returns only the named monitoring fields and never proxies privileged routes', async () => {
    const fetchedPaths = [];
    const nutrients = { nitrogenMgKg: 18.7, phosphorusMgKg: 22.8, potassiumMgKg: 54.3 };
    const probe = { id: 'field-east-probe-05', ...nutrients, crop: 'tomato', growthPct: 30, healthPct: 90, state: 'growing' };
    const observer = httpServer((incoming, outgoing) => {
        fetchedPaths.push(incoming.url);
        outgoing.setHeader('content-type', 'application/json');
        outgoing.end(JSON.stringify({
            gateway: 'online', broker: 'online', cloud: 'configured',
            controllers: {
                'field-east': {
                    sample: {
                        v: 1, controller: 'field-east', run: 'internal-run-identifier', seq: 42,
                        sensor: { soilA: 11, soilB: 14, temperatureC: 22, humidityPct: 75, sunPct: 99,
                            rainMmH: 0, smokePct: 4, tankPct: 95, flowLpm: 8.7, ...nutrients },
                        probes: [{ ...probe, private: 'do-not-share' }],
                        equipment: { pump: true, irrigation: true, ventilation: true, lighting: true },
                        thresholds: { soilOn: 20, soilOff: 32, heatOn: 27, humidityOn: 80, tankMin: 12 },
                    },
                    decision: { reason: 'dry_soil', actuators: { irrigation: true }, warnings: ['private-warning'] },
                    status: 'online', source: 'wokwi-esp32-browser', updatedAt: 1900000000000,
                },
                'field-barn': {
                    sample: {
                        v: 1, controller: 'field-barn', run: 'barn-reading', seq: 12,
                        sensor: { soilA: 25, soilB: 28, temperatureC: 57, humidityPct: 40, sunPct: 35,
                            rainMmH: 0, tankPct: 75, flowLpm: 20 },
                        equipment: { pump: true, irrigation: true, ventilation: false, lighting: false },
                        thresholds: { soilOn: 27, soilOff: 42, heatOn: 30, humidityOn: 80, fireTempOn: 55, tankMin: 12 },
                    },
                    decision: { reason: 'fire_emergency_sprinklers', actuators: { irrigation: true } },
                    status: 'online', source: 'native-esp32-core', updatedAt: 1900000000000,
                },
            },
        }));
    });
    const gatewayPort = await listening(observer);
    const demo = await createPublicDemo({ token, gatewayPort, mqttPort: 1, wokwiUrl: 'https://wokwi.com/projects/123456789' });
    const port = await listening(demo.server);
    try {
        const origin = `http://127.0.0.1:${port}`;
        for (const file of ['/', '/dashboard.css', '/dashboard.js']) {
            const response = await fetch(origin + file);
            assert.equal(response.status, 200);
            assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
            assert.ok((await response.text()).length > 200);
        }
        for (const path of ['/farm/setup', '/farm/v1/state', '/farm/v1/cloud', '/flows', '/mqtt', '/api/status?raw=1']) {
            assert.equal((await fetch(origin + path)).status, 404);
        }
        assert.equal((await fetch(`${origin}/api/status`, { method: 'POST' })).status, 405);
        assert.equal(fetchedPaths.length, 0);
        const response = await fetch(`${origin}/api/status`, { headers: { origin: 'https://example.org' } });
        const state = await response.json();
        assert.equal(response.status, 200);
        assert.equal(response.headers.has('access-control-allow-origin'), false);
        assert.equal(state.wokwiUrl, 'https://wokwi.com/projects/123456789');
        assert.equal(state.controllers['field-east'].source, 'wokwi-esp32-browser');
        assert.equal(state.controllers['field-east'].sensor.soilA, 11);
        assert.equal(state.controllers['field-east'].sensor.nitrogenMgKg, nutrients.nitrogenMgKg);
        assert.deepEqual(state.controllers['field-east'].probes, [probe]);
        assert.deepEqual(state.controllers['field-barn'].probes, []);
        assert.equal(state.controllers['field-east'].decision.irrigation, true);
        assert.equal(state.controllers['field-barn'].sensor.temperatureC, 57);
        assert.equal(state.controllers['field-barn'].decision.irrigation, true);
        assert.equal(state.controllers['greenhouse-nursery'].status, 'offline');
        assert.doesNotMatch(JSON.stringify(state), /configured|internal-run-identifier|thresholds|private-warning|smokePct/);
        assert.ok(!JSON.stringify(state).includes(token));
        assert.deepEqual(fetchedPaths, ['/farm/v1/state']);
    } finally {
        await demo.close();
        await stop(observer);
    }
});

function rejectedStatus(port, path, authorization, protocol = 'mqtt') {
    return new Promise((resolve, reject) => {
        const message = request({
            hostname: '127.0.0.1', port, path,
            headers: {
                connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
                'sec-websocket-key': randomBytes(16).toString('base64'),
                'sec-websocket-protocol': protocol, authorization,
            },
        }, response => {
            response.resume();
            resolve(response.statusCode);
        });
        message.once('upgrade', (_response, socket) => {
            socket.destroy();
            reject(new Error('The WebSocket was unexpectedly accepted'));
        });
        message.once('error', reject);
        message.end();
    });
}

test('Local read-only monitor serves status and rejects the MQTT upgrade', async () => {
    const observer = httpServer((_request, response) => {
        response.end(JSON.stringify({ gateway: 'online', broker: 'online' }));
    });
    const gatewayPort = await listening(observer);
    const demo = await createPublicDemo({ gatewayPort, relayEnabled: false });
    const port = await listening(demo.server);
    try {
        const response = await fetch(`http://127.0.0.1:${port}/api/status`);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).broker, true);
        assert.equal(await rejectedStatus(port, '/mqtt', `Bearer ${token}`), 404);
    } finally {
        await demo.close();
        await stop(observer);
    }
});

test('MQTT WebSockets gate the upgrade and only forward the authorized browser controller identity', async () => {
    let brokerConnections = 0;
    const broker = tcpServer(socket => {
        brokerConnections += 1;
        socket.pipe(socket);
    });
    const mqttPort = await listening(broker);
    const demo = await createPublicDemo({ token, gatewayPort: 1, mqttPort });
    const port = await listening(demo.server);
    try {
        assert.equal(await rejectedStatus(port, '/mqtt', 'Bearer invalid'), 401);
        assert.equal(await rejectedStatus(port, '/mqtt', `Bearer ${token}`, 'irrelevant'), 400);
        assert.equal(await rejectedStatus(port, '/farm/setup', `Bearer ${token}`), 404);
        assert.equal(brokerConnections, 0);

        const dial = () => new WebSocket(`ws://127.0.0.1:${port}/mqtt`, 'mqtt', { headers: { authorization: `Bearer ${token}` } });
        const connectPacket = (username, clientId) => mqttPacket({
            cmd: 'connect', username, clientId, password: Buffer.from(token), protocolVersion: 4, clean: true, keepalive: 30,
        });
        for (const [username, id] of [['gateway', 'smartfarm-browser-east-test'], ['browser-east', 'field-east-local']]) {
            const denied = dial();
            await once(denied, 'open');
            const closed = once(denied, 'close');
            denied.send(connectPacket(username, id));
            assert.equal((await closed)[0], 1008);
            assert.equal(brokerConnections, 0);
        }

        const ws = dial();
        await once(ws, 'open');
        assert.equal(ws.protocol, 'mqtt');
        const first = connectPacket('browser-east', 'smartfarm-browser-east-test');
        const opened = once(ws, 'message');
        ws.send(first.subarray(0, 3));
        ws.send(first.subarray(3));
        assert.deepEqual(await opened, [first, true]);
        const data = Buffer.from([0x10, 0x04, 0x02, 0x00, 0x7f, 0xff]);
        const binaryMessage = once(ws, 'message');
        ws.send(data);
        assert.deepEqual(await binaryMessage, [data, true]);
        assert.equal(brokerConnections, 1);
        const closed = once(ws, 'close');
        ws.send('text MQTT is invalid');
        assert.equal((await closed)[0], 1003);
    } finally {
        await demo.close();
        await stop(broker);
    }
});
