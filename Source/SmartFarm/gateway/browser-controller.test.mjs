import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { FarmGateway } from './gateway.mjs';

const east = 'field-east';
const west = 'field-west';
const barn = 'field-barn';
const prefix = 'farm';
const slug = id => ({ 'field-east': 'east-field', 'field-west': 'west-field', 'field-barn': 'barn-field' })[id];
const defaultRun = 'unreal-test';

function scenario() {
    const client = new EventEmitter();
    const published = [];
    let subscriptions;
    let time = 10_000;
    client.subscribe = (topics, _options, callback) => {
        subscriptions = topics;
        callback(null, topics.map(topic => ({ topic, qos: 1 })));
    };
    client.publish = (topic, payload, _options, callback) => {
        published.push([topic, JSON.parse(payload)]);
        callback(null);
    };
    const farm = new FarmGateway(client, '.', { status: 'offline', queue: [] }, () => time);
    client.emit('connect');

    return {
        subscriptions, published,
        advance: ms => { time += ms; },
        sample(seq, controller = east, run = defaultRun) {
            assert.equal(farm.acceptSample({
                v: 1, controller, run, seq,
                sensor: { soilA: 15, soilB: 17, temperatureC: 22, humidityPct: 40, sunPct: 72, rainMmH: 0,
                    tankPct: 63, flowLpm: 0 },
                equipment: { pump: true, irrigation: true, ventilation: true, lighting: true },
                thresholds: { soilOn: 32, soilOff: 42, heatOn: 30, humidityOn: 78, fireTempOn: 55, tankMin: 12 },
            })[0], 202);
        },
        status(state, { controller = east, browser = false, qemu = false, source = 'native-esp32-core' } = {}) {
            const topic = `${prefix}/${slug(controller)}/${browser ? 'browser/' : qemu ? 'qemu/' : ''}status`;
            client.emit('message', topic, JSON.stringify({ v: 1, controller, online: state !== 'offline', state, source }));
        },
        decision(seq, { browser = false, qemu = false, controller = east, run = defaultRun, retain = false } = {}) {
            const topic = `${prefix}/${slug(controller)}/${browser ? 'browser/' : qemu ? 'qemu/' : ''}decision`;
            client.emit('message', topic, JSON.stringify({
                v: 1, controller, run, seq, reason: browser ? 'browser-test' : qemu ? 'qemu-test' : 'native-test', warnings: [],
                actuators: { irrigation: browser || qemu, lighting: false, ventilation: false },
            }), { retain });
        },
        state: controller => farm.health(true).controllers[controller ?? east],
    };
}

test('the browser uses East telemetry and takes over on a fresh unused sequence', () => {
    const s = scenario();
    assert.deepEqual(s.subscriptions, [
        `${prefix}/+/decision`, `${prefix}/+/status`, `${prefix}/east-field/browser/decision`, `${prefix}/east-field/browser/status`,
        `${prefix}/east-field/qemu/decision`, `${prefix}/east-field/qemu/status`,
    ]);
    s.status('ready');
    s.sample(1);
    assert.equal(s.published[0][0], `${prefix}/east-field/sample`);
    s.decision(1);
    assert.equal(s.state().source, 'native-esp32-core');

    s.status('ready', { browser: true, source: 'forged-source' });
    s.decision(1, { browser: true });
    assert.equal(s.state().source, 'native-esp32-core');
    s.sample(2);
    s.decision(2);
    assert.equal(s.state().decision.seq, 1);
    s.decision(2, { browser: true });
    assert.equal(s.state().decision.seq, 2);
    assert.equal(s.state().source, 'wokwi-esp32-browser');
    assert.equal(s.state().decision.actuators.irrigation, true);
});

test('native recovery remains ready and resumes without replaying a sequence', () => {
    const s = scenario();
    s.status('ready');
    s.status('waiting', { browser: true });
    s.sample(1);
    s.decision(1);
    s.decision(1, { browser: true });
    assert.equal(s.state().source, 'wokwi-esp32-browser');

    s.status('offline', { browser: true });
    assert.equal(s.state().status, 'stale');
    assert.equal(s.state().decision, null);
    s.sample(2);
    s.decision(2);
    assert.equal(s.state().source, 'native-esp32-core');

    s.status('ready', { browser: true });
    s.sample(3);
    s.decision(3, { browser: true });
    assert.equal(s.state().source, 'wokwi-esp32-browser');
    s.advance(4_000);
    s.sample(4);
    s.decision(4);
    assert.equal(s.state().decision.seq, 3);
    s.advance(1_000);
    assert.equal(s.state().source, 'native-esp32-core');
    assert.equal(s.state().decision.seq, 4);
});

test('the browser cannot reuse samples from another zone, retired run, or expired lease', () => {
    const s = scenario();
    s.status('ready', { browser: true });
    s.sample(1);
    s.decision(1, { browser: true, retain: true });
    assert.equal(s.state().decision, null);
    s.advance(5_000);
    s.decision(1, { browser: true });
    assert.equal(s.state().decision, null);
    s.sample(1, east, 'new-run');
    s.decision(1, { browser: true });
    assert.equal(s.state().decision, null);
    s.decision(1, { browser: true, run: 'new-run' });
    assert.equal(s.state().source, 'wokwi-esp32-browser');

    s.sample(1, west);
    s.status('ready', { controller: west, browser: true });
    s.decision(1, { controller: west, browser: true });
    assert.equal(s.state(west).decision, null);
    s.status('ready', { controller: west });
    s.decision(1, { controller: west });
    assert.equal(s.state(west).source, 'native-esp32-core');
});

test('Barn telemetry gets its own native decision lane', () => {
    const s = scenario();
    s.sample(1, barn);
    assert.equal(s.published[0][0], `${prefix}/barn-field/sample`);
    assert.equal(s.published[0][1].thresholds.fireTempOn, 55);
    s.status('ready', { controller: barn, qemu: true });
    s.decision(1, { controller: barn, qemu: true });
    assert.equal(s.state(barn).decision, null);
    s.status('ready', { controller: barn });
    s.decision(1, { controller: barn });
    assert.equal(s.state(barn).source, 'native-esp32-core');
    assert.equal(s.state(east).decision, null);
});

test('East QEMU takes authority over native, yields to the browser, and recovers across disconnects', () => {
    const s = scenario();
    s.status('ready');
    s.status('waiting', { qemu: true, source: 'wokwi-esp32-browser' });
    s.sample(1);
    s.decision(1);
    s.decision(1, { qemu: true });
    assert.equal(s.state().source, 'esp32-qemu-serial');

    s.status('waiting', { browser: true });
    s.sample(2);
    s.decision(2);
    s.decision(2, { qemu: true });
    s.decision(2, { browser: true });
    assert.equal(s.state().source, 'wokwi-esp32-browser');

    s.sample(3);
    s.decision(3);
    s.decision(3, { qemu: true });
    assert.equal(s.state().decision.seq, 2);
    s.status('offline', { browser: true });
    assert.equal(s.state().source, 'esp32-qemu-serial');
    assert.equal(s.state().decision.seq, 3);

    s.status('offline', { qemu: true });
    assert.equal(s.state().decision, null);
    s.sample(4);
    s.decision(4);
    s.decision(4, { qemu: true });
    assert.equal(s.state().source, 'native-esp32-core');

    s.sample(1, west);
    s.status('ready', { controller: west, qemu: true });
    s.decision(1, { controller: west, qemu: true });
    assert.equal(s.state(west).decision, null);
});
