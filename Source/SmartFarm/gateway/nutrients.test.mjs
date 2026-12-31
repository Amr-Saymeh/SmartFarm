import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { toFields } from './cloud.mjs';
import { FarmGateway } from './gateway.mjs';
import { controllerPayload, nutrients, sampleFrom } from './protocol.mjs';

const legacy = {
    v: 1, controller: 'field-east', run: 'test', seq: 1,
    sensor: { soilA: 21, soilB: 23, temperatureC: 29, humidityPct: null, sunPct: 50,
        rainMmH: 0.4, tankPct: 80, flowLpm: 0 },
    equipment: { pump: true, irrigation: true, ventilation: false, lighting: false },
    thresholds: { soilOn: 30, soilOff: 42, heatOn: 30, humidityOn: 80, fireTempOn: 55, tankMin: 12 },
};
const means = { nitrogenMgKg: 43.25, phosphorusMgKg: 25, potassiumMgKg: 102.72 };
const growing = { id: 'field-east-probe-01', ...means, crop: 'lettuce', state: 'growing', growthPct: 17.3, healthPct: 97 };
const offline = { id: 'field-east-probe-02', crop: 'none', state: 'empty', growthPct: 0, healthPct: 100,
    nitrogenMgKg: null, phosphorusMgKg: null, potassiumMgKg: null };
const full = { ...legacy, sensor: { ...legacy.sensor, ...means }, probes: [growing, offline] };

test('a map startup packet does not consume the first ThingSpeak slot before beds register', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'farm-startup-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'history'));
    let now = 30000;
    const queued = [];
    const farm = new FarmGateway(new EventEmitter(), dir, { enqueue: x => queued.push(x), flush() {} }, () => now);
    assert.equal(farm.acceptSample(legacy)[0], 202);
    await farm.tick();
    assert.equal(queued.length, 0);
    now += 1800;
    assert.equal(farm.acceptSample({ ...full, seq: 2 })[0], 202);
    await farm.tick();
    assert.deepEqual(queued, [toFields(full, null, now)]);
    now += 17000;
    assert.equal(farm.acceptSample({ ...legacy, run: 'legacy' })[0], 202);
    now += 2600;
    await farm.tick();
    assert.equal(queued.length, 2);
});

test('MQTT probe topics feed the actual area mean without masking a hot spot in the controller packet', () => {
    let now = 1000;
    const farm = new FarmGateway(new EventEmitter(), '.', { queue: [] }, () => now);
    farm.broker = true;
    const east = farm.controllers.get('field-east');
    const sample = { ...full, sensor: { ...full.sensor, temperatureC: 37 }, probes: [
        { ...growing, temperatureC: 18, moisturePct: 31 },
        { ...growing, id: offline.id, temperatureC: 32, moisturePct: 43, nitrogenMgKg: 50.75 },
    ] };
    const [response, packets] = farm.routeIrrigation({ payload: sample, water: 'heat' });
    assert.equal(response.statusCode, 202);
    const controller = JSON.parse(packets[0].payload);
    assert.equal(controller.sensor.temperatureC, 37);
    assert.equal(controller.thresholds.soilOn, 40);
    assert.equal(east.sample.thresholds.soilOn, 30);
    assert.equal(farm.displaySample(east).sensor.temperatureC, null);
    const [a, b] = packets.filter(p => p.topic.endsWith('/temp'));
    assert.equal(a.topic, 'farm/east-field/1/temp');
    assert.equal(b.topic, 'farm/east-field/2/temp');
    assert.equal(farm.collectReading(b.topic, b.payload), undefined);
    assert.equal(farm.collectReading(b.topic, { ...b.payload, value: 80 }), undefined);
    assert.equal(farm.collectReading(a.topic, { ...a.payload, run: 'previous' }), undefined);
    assert.equal(farm.collectReading('farm/west-field/1/temp', a.payload), undefined);
    assert.deepEqual(farm.collectReading(a.topic, a.payload),
        { topic: 'farm/east-field/mean/temp', payload: { temperatureC: 25 } });
    for (const p of packets.slice(1)) farm.collectReading(p.topic, p.payload);
    const { sensor } = farm.displaySample(east);
    assert.deepEqual([sensor.temperatureC, sensor.soilA, sensor.soilB, sensor.nitrogenMgKg], [25, 31, 43, 47]);
    assert.equal(east.sample.sensor.temperatureC, 37);
    now += 6000;
    const [, next] = farm.routeIrrigation({ payload: { ...sample, seq: 2, probes: [sample.probes[0], offline] } });
    assert.equal(farm.collectReading(b.topic, b.payload), undefined);
    assert.equal(farm.displaySample(east).sensor.temperatureC, null);
    for (const p of next.slice(1)) farm.collectReading(p.topic, p.payload);
    assert.equal(farm.displaySample(east).sensor.temperatureC, 18);
    assert.equal(farm.displaySample(east).sensor.soilB, null);
    const [, last] = farm.routeIrrigation({ payload: { ...sample, seq: 3, probes: [{ ...offline, id: growing.id }, offline] } });
    for (const p of last.slice(1)) farm.collectReading(p.topic, p.payload);
    assert.equal(farm.displaySample(east).sensor.temperatureC, null);
    assert.equal(farm.displaySample(east).sensor.nitrogenMgKg, null);
});

test('optional plot telemetry keeps old recordings readable and rejects invalid sensor data', () => {
    assert.deepEqual(sampleFrom(legacy), legacy);
    assert.deepEqual(sampleFrom(full), full);
    for (const key of nutrients) {
        for (const invalid of [NaN, Infinity, -1, 500.1, '1']) {
            assert.equal(sampleFrom({ ...full, sensor: { ...full.sensor, [key]: invalid } }), null);
            assert.equal(sampleFrom({ ...full, probes: [{ ...growing, [key]: invalid }] }), null);
        }
    }
    for (const probes of [null, {}, [growing, growing], [null], Array(33).fill(growing)]) {
        assert.equal(sampleFrom({ ...full, probes }), null);
    }
    for (const invalid of [{ crop: 'bad' }, { state: 'bad' }, { id: '<bad>' }, { growthPct: 101 }, { healthPct: -1 }]) {
        assert.equal(sampleFrom({ ...full, probes: [{ ...growing, ...invalid }] }), null);
    }
});

test('ThingSpeak retains the existing fields and fits NPK after complete warnings', () => {
    const fields = toFields(full, { reason: 'rain_pause', warnings: ['low_tank', 'é'.repeat(100), 'probe_fault'] }, 0);
    assert.deepEqual(fields, { ...toFields(legacy, null, 0),
        status: 'field-east · rain_pause · warnings low_tank, probe_fault · NPK mg/kg 43.3/25.0/102.7' });
    const partial = { ...full, sensor: { ...full.sensor, nitrogenMgKg: 0, phosphorusMgKg: null } };
    const { status } = toFields(partial, { reason: '🌱'.repeat(100) }, 0);
    assert.ok(Buffer.byteLength(status) <= 255);
    assert.ok(status.endsWith(' · NPK mg/kg 0.0/?/102.7'));
    assert.doesNotMatch(status, /�/);
    assert.equal(toFields({ ...full, sensor: offline }, null, 0).status, 'field-east · monitoring');
});

test('gateway stores plots on disk and serves them locally while the controller packet only carries NPK means', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'farm-npk-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(join(directory, 'history'));
    const client = new EventEmitter();
    client.subscribe = (topics, _options, callback) => callback(null, topics.map(topic => ({ topic, qos: 1 })));
    const messages = [];
    client.publish = (topic, payload, _options, callback) => {
        messages.push({ topic, payload });
        callback(null);
    };
    const queue = [];
    const farm = new FarmGateway(client, directory, { queue, enqueue: item => queue.push(item), flush() {} }, () => 30_000);
    client.emit('connect');
    const probes = Array.from({ length: 12 }, (_, i) => ({ ...growing, id: 'field-east-probe-' + i }));
    const sample = { ...full, probes };
    assert.ok(Buffer.byteLength(JSON.stringify(sample)) > 1024);
    assert.equal(farm.acceptSample(sample)[0], 202);
    assert.deepEqual(farm.health(true).controllers['field-east'].sample, sample);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].topic, 'farm/east-field/sample');
    assert.deepEqual(JSON.parse(messages[0].payload), { ...legacy, sensor: full.sensor });
    await farm.tick();
    const history = await farm.route('history', { req: { query: { controller: 'field-east' } } });
    assert.deepEqual(history.payload.readings[0].sample, sample);
    const line = await readFile(join(directory, 'history', '1970-01-01.ndjson'), 'utf8');
    assert.deepEqual(JSON.parse(line).sample, sample);
    assert.deepEqual(queue, [toFields(sample, null, 30_000)]);
});

test('the ESP32 packet budget holds with long numeric encodings and maximum identifiers', () => {
    const tiny = 1.2345678901234567e-300;
    const sensor = Object.fromEntries(Object.keys(full.sensor).map(key => [key, tiny]));
    const thresholds = { soilOn: tiny, soilOff: tiny * 2, heatOn: tiny, humidityOn: tiny, tankMin: tiny, fireTempOn: 55.12345678901234 };
    const sample = sampleFrom({ ...full, sensor, thresholds, controller: 'greenhouse-nursery',
        seq: Number.MAX_SAFE_INTEGER, run: 'a'.repeat(64) });
    assert.ok(Buffer.byteLength(controllerPayload(sample)) <= 1024);
});
