import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { FarmGateway } from './gateway.mjs';
import { PhoneBridge, PhoneHub, snapshot } from './mobile.mjs';
import { sampleFrom } from './protocol.mjs';

const command = {
    id: '6b607235-02be-4d8b-b167-fd6bb8ad5968', controller: 'field-east', run: 'demo',
    action: 'actuator', target: 'irrigation', mode: 'run', probe: 'field-east-sprinkler-01',
};
const ack = { id: command.id, ok: true, message: 'Sprinkler running.' };
const otherId = '7f08920f-78cb-4258-8fe9-b7e54fc2d834';
const sample = {
    v: 1, controller: command.controller, run: command.run, seq: 1,
    sensor: { soilA: 30, soilB: 35, temperatureC: 24, humidityPct: null, sunPct: 40,
        rainMmH: 0, tankPct: 82, flowLpm: 0 },
    thresholds: { soilOn: 32, soilOff: 42, heatOn: 30, humidityOn: 78, fireTempOn: 55, tankMin: 12 },
    equipment: { pump: true, irrigation: true, ventilation: false, lighting: true },
    probes: [{ id: 'field-east-probe-01', crop: 'lettuce', state: 'growing', growthPct: 20,
        healthPct: 90, moisturePct: 44, temperatureC: 21, nitrogenMgKg: 44, phosphorusMgKg: 28,
        potassiumMgKg: 52, fault: 'drift' }],
    controls: { irrigation: { mode: 'auto', on: true } },
    sprinklers: [{ id: command.probe, on: true, mode: 'run', fault: false }],
};

async function setup(t) {
    let now = 1700000000000;
    t.mock.method(Date, 'now', () => now);
    const dir = await mkdtemp(join(tmpdir(), 'smartfarm-phone-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const farm = new FarmGateway(new EventEmitter(), dir, { queue: [], status: 'disabled' });
    farm.broker = true;
    const calls = [];
    const reply = { paired: false, command: null };
    const bridge = new PhoneBridge(farm, join(dir, 'phone.local.json'), async (route, { data, ack }) => {
        calls.push({ route, data, ack });
        return { ...reply };
    });
    farm.mobile = bridge;
    function send(changes = {}) {
        const packets = [];
        const [status] = farm.acceptSample({ ...sample, ...changes }, packet => packets.push(packet));
        assert.equal(status, 202);
        return packets;
    }
    async function pair() {
        await bridge.open();
        reply.paired = true;
        await bridge.tick();
    }
    return { farm, bridge, calls, reply, send, pair, advance(ms) { now += ms; } };
}

test('the relay sees no readings before pairing, one offline update when idle and nothing after close', async t => {
    const { bridge, calls, send, reply, advance } = await setup(t);
    await bridge.load();
    send();
    await bridge.tick();
    assert.equal(calls.length, 0);
    await bridge.open();
    await bridge.tick();
    reply.paired = true;
    await bridge.tick();
    assert.deepEqual(calls.map(c => c.route), ['open', 'sync', 'sync']);
    assert.ok(calls.slice(1).every(c => c.data === null));
    await bridge.tick();
    const { areas, alerts, run } = calls.at(-1).data;
    assert.equal(run, 'demo');
    assert.equal(areas[0].name, 'East field');
    assert.deepEqual(areas[0].sprinklers, sample.sprinklers);
    assert.deepEqual(areas[0].controls, sample.controls);
    assert.ok(alerts.some(a => a.kind === 'fault' && a.probe === sample.probes[0].id));
    advance(4500);
    await bridge.tick();
    assert.equal(calls.at(-1).data, null);
    await bridge.tick();
    assert.equal(calls.length, 5);
    send({ seq: 2 });
    await bridge.tick();
    assert.equal(calls.at(-1).data.run, 'demo');
    await bridge.close();
    await bridge.tick();
    assert.equal(calls.at(-1).route, 'close');
});

test('only the current Unreal run sees the command and a matching acknowledgement stops repeats immediately', async t => {
    const { farm, bridge, calls, send, reply, pair } = await setup(t);
    const topics = [];
    farm.client.connected = true;
    farm.client.publish = (topic, body, options) => topics.push([topic, JSON.parse(body), options]);
    send();
    await pair();
    reply.command = { ...command, run: 'old' };
    await bridge.tick();
    assert.equal(farm.health(true).mobileCommand, undefined);
    reply.command = command;
    await bridge.tick();
    assert.deepEqual(farm.health(true).mobileCommand, command);
    assert.equal(farm.health().mobileCommand, undefined);
    send({ seq: 2, mobileAck: { ...ack, id: otherId } });
    await bridge.tick();
    assert.equal(calls.at(-1).ack, null);
    assert.deepEqual(bridge.currentCommand(), command);
    send({ seq: 3, mobileAck: ack });
    assert.equal(farm.health(true).mobileCommand, undefined);
    reply.command = null;
    await bridge.tick();
    assert.deepEqual(calls.at(-1).ack, ack);
    assert.ok(!('mobileAck' in calls.at(-1).data.areas[0]));
    await bridge.tick();
    assert.equal(calls.at(-1).ack, null);
    assert.deepEqual(topics, [
        ['farm/east-field/mobile/request', command, { qos: 0, retain: false }],
        ['farm/east-field/mobile/result', ack, { qos: 0, retain: false }],
    ]);
});

test('the phone uses MQTT probe means while a hot spot still triggers the fire alert', async t => {
    const { farm, send } = await setup(t);
    const probes = [sample.probes[0], { ...sample.probes[0], id:'field-east-probe-02', temperatureC:59 }];
    const [, ...packets] = send({ sensor:{ ...sample.sensor, temperatureC:59 }, probes });
    for (const packet of packets) farm.collectReading(packet.topic, packet.payload);
    const { areas, alerts } = snapshot(farm, Date.now(), null);
    assert.equal(areas[0].sensor.temperatureC, 40);
    assert.ok(alerts.some(a => a.kind === 'fire'));
    assert.equal(areas[0].sensor.potassiumMgKg, 52);
});

test('stale samples and session changes block execution, duplicate syncs cannot extend a command', async t => {
    const { bridge, send, reply, pair, advance } = await setup(t);
    send();
    await pair();
    reply.command = command;
    await bridge.tick();
    advance(4500);
    assert.equal(bridge.currentCommand(), undefined);
    send({ seq: 2 });
    await bridge.tick();
    assert.deepEqual(bridge.currentCommand(), command);
    advance(1500);
    assert.equal(bridge.currentCommand(), undefined);
    reply.command = { ...command, id: otherId };
    await bridge.tick();
    assert.deepEqual(bridge.currentCommand(), reply.command);
    send({ run: 'new-session' });
    assert.equal(bridge.currentCommand(), undefined);
});

test('a revoked pairing immediately clears pending commands and stays disconnected after restart', async t => {
    const { farm, bridge, send, reply, pair } = await setup(t);
    send();
    await pair();
    reply.command = command;
    await bridge.tick();
    assert.deepEqual(bridge.currentCommand(), command);
    bridge.call = async () => { throw Object.assign(new Error('Pairing expired'), { status: 401 }); };
    await bridge.tick();
    assert.equal(bridge.currentCommand(), undefined);
    assert.equal(bridge.paired, false);
    const restored = new PhoneBridge(farm, bridge.file, bridge.call);
    await restored.load();
    assert.equal(restored.identity, undefined);
});

test('the phone sees fresh controls from one run and the ESP32 gets just the original sensor packet', async t => {
    const { farm, send, advance } = await setup(t);
    send({ controller: 'field-west', run: 'old', probes: [], sprinklers: [] });
    send({ controller: 'field-barn', controls: undefined, probes: [], sprinklers: [] });
    assert.equal(snapshot(farm, Date.now(), null).run, 'old');
    advance(1);
    const [packet, ...points] = send({ mobileAck: ack });
    const { probes, controls, sprinklers, ...esp32 } = sample;
    assert.equal(packet.topic, 'farm/east-field/sample');
    assert.deepEqual(JSON.parse(packet.payload), esp32);
    assert.equal(points.length, 3);
    for (const point of points) assert.deepEqual(Object.keys(point.payload).sort(), ['run', 'seq', 'value']);
    const { areas } = snapshot(farm, Date.now(), null);
    assert.deepEqual(areas.map(area => area.controller), [sample.controller]);
    assert.deepEqual(areas[0].probes, probes);
    for (const field of ['thresholds', 'equipment', 'mobileAck']) assert.ok(!(field in areas[0]));
});

test('samples whitelist phone states and reject unknown probe faults', () => {
    const head = sample.sprinklers[0];
    const clean = sampleFrom({
        ...sample,
        controls: { ...sample.controls, extra: head, lighting: { ...head, on: 1 },
            ventilation: { ...head, mode: 'force' } },
        sprinklers: [null, { ...head, fault: 1 }, { ...head, id: '../bad' }, { ...head, extra: true }],
        mobileAck: { ...ack, ok: false, extra: true },
    });
    assert.deepEqual(clean.controls, sample.controls);
    assert.deepEqual(clean.sprinklers, sample.sprinklers);
    assert.deepEqual(clean.mobileAck, { ...ack, ok: false });
    for (const invalid of [{ ok: 1 }, { id: '' }, { id: 'x'.repeat(37) }, { message: 'x'.repeat(161) }]) {
        assert.equal(sampleFrom({ ...sample, mobileAck: { ...ack, ...invalid } }).mobileAck, undefined);
    }
    assert.equal(sampleFrom({ ...sample, probes: [{ ...sample.probes[0], fault: 'unknown' }] }), null);
    assert.equal(sampleFrom({ ...sample, probes: [null] }), null);
});

test('a four digit invite retries collisions and requires the same pending number', async t => {
    const {bridge} = await setup(t);
    let tries=0;
    bridge.call=async (route, body)=>{
        if (route==='open') {
            assert.match(body.code,/^[0-9]{4}$/);
            if (!tries++) throw Object.assign(new Error(), {status:409});
        }
        if (route==='sync') return {paired:false,confirm:'035'};
        if (route==='approve') assert.equal(body.confirm,'035');
        return {ok:true};
    };
    await bridge.open();
    assert.equal(tries,2);
    assert.equal(bridge.expires-Date.now(),120000);
    await bridge.tick();
    assert.equal(bridge.paired,false);
    await assert.rejects(bridge.approve('0350'));
    await bridge.approve('035');
    assert.equal(bridge.paired,true);
    assert.equal(bridge.code,null);
    await assert.rejects(bridge.approve('035'));
});

test('short fires survive polls, repeat incidents bypass cooldown and each gets one push', async t => {
    const {bridge,send,reply,pair,calls,advance}=await setup(t);
    const pushes=[];
    bridge.deliver=async (_,sub,batch)=>pushes.push(batch);
    reply.subscription={endpoint:'mock'};
    bridge.wake=()=>{};
    await pair();
    const ignite=(seq,fireSequence,fireActive)=>send({seq,fireActive,fireSequence,probes:[]});
    const [packet]=ignite(1,0,false);
    assert.equal('fireActive' in JSON.parse(packet.payload),false);
    assert.equal('fireSequence' in JSON.parse(packet.payload),false);
    await bridge.tick();
    ignite(2,1,true);
    ignite(3,1,false);
    await bridge.tick();
    assert.equal(calls.at(-1).data.fires[0].active,false);
    assert.equal(calls.at(-1).data.alerts.some(a=>a.kind==='fire'),false);
    assert.match(pushes[0][0].text,/already out/);
    advance(1000);
    ignite(4,2,true);
    await bridge.tick();
    assert.equal(calls.at(-1).data.alerts[0].kind,'fire');
    assert.equal(calls.at(-1).data.fires.length,2);
    await bridge.tick();
    ignite(5,2,false);
    await bridge.tick();
    assert.equal(pushes.length,2);
    assert.notEqual(pushes[0][0].id,pushes[1][0].id);
    ignite(6,3,false);
    await bridge.tick();
    assert.equal(pushes.length,3);
});

test('transient failures retry even if a fire went out, without re-alerting after success', async t=>{
    const {bridge,send,reply,pair,advance}=await setup(t);
    t.mock.method(console,'warn',()=>{});
    reply.subscription={endpoint:'mock'};
    bridge.wake=()=>{};
    let tries=0;
    bridge.deliver=async ()=>{if(!tries++)throw Error('offline')};
    await pair();
    send({seq:1,fireActive:true,fireSequence:1,probes:[]});
    await bridge.tick();
    assert.equal(bridge.pushIssue,true);
    advance(2400);
    send({seq:2,fireActive:false,fireSequence:1,probes:[]});
    await bridge.tick();
    assert.equal(bridge.pushIssue,false);
    await bridge.tick();
    assert.equal(tries,2);
});

// Begin with the original single-phone file so upgrades exercise the same path as restarts.
async function twoPhones(t) {
    const { farm, bridge, pair, send } = await setup(t);
    await pair();
    const first = { paired: true, endpoint: 'first', replies: [] };
    const second = { paired: false, endpoint: 'second', replies: [] };
    const channels = new Map([[bridge.identity.farm, first]]);
    const pushes = [];
    const deliver = async (_, sub, alerts) => pushes.push({ endpoint: sub.endpoint, alerts });
    async function relay(route, body) {
        if (route === 'open') {
            channels.set(body.farm, second);
            return {};
        }
        const device = channels.get(body.farm);
        if (!device) throw Object.assign(new Error('Expired'), { status: 401 });
        if (route === 'close') return channels.delete(body.farm);
        if (route === 'approve') {
            device.paired = body.confirm === '047';
            return {};
        }
        if (body.data) device.data = body.data;
        if (!device.paired) return { paired: false, confirm: '047' };
        if (body.ack) {
            device.replies.push(body.ack);
            if (body.ack.id === device.command?.id) device.command = null;
        }
        return { paired: true, command: device.command, subscription: { endpoint: device.endpoint } };
    }
    async function restore() {
        const hub = new PhoneHub(farm, dirname(bridge.file), relay, deliver);
        farm.mobile = hub;
        await hub.load();
        await hub.tick();
        await hub.tick();
        return hub;
    }
    send({ probes: [], fireSequence: 0 });
    const hub = await restore();
    const [original] = (await hub.action('status')).phones;
    assert.ok(original.paired);
    const { invite } = await hub.action('open');
    await new Promise(setImmediate);
    await hub.tick();
    assert.equal(channels.size, 2);
    assert.equal(first.data.run, sample.run);
    assert.equal(second.data, undefined);
    await assert.rejects(hub.action('approve', { id: original.id, confirm: '047' }));
    await hub.action('approve', { id: invite.id, confirm: '047' });
    await new Promise(setImmediate);
    await hub.tick();
    assert.equal(second.data.run, sample.run);
    return { hub, first, second, send, restore, pushes, original };
}

test('both phones restore and receive fire alerts, then only the selected phone disconnects', async t => {
    const { restore, send, pushes, original } = await twoPhones(t);
    const hub = await restore();
    const { phones } = await hub.action('status');
    assert.equal(phones.length, 2);
    assert.ok(phones.every(p => p.paired && p.subscribed));
    send({ seq: 2, probes: [], fireActive: true, fireSequence: 1 });
    await hub.tick();
    const fires = pushes.filter(p => p.alerts.some(a => a.kind === 'fire'));
    assert.deepEqual(fires.map(p => p.endpoint).sort(), ['first', 'second']);
    await assert.rejects(hub.action('close', {}));
    const added = phones.find(p => p.name !== original.name);
    await hub.action('close', { id: added.id });
    const remaining = await restore();
    const state = await remaining.action('status');
    assert.equal(state.phones.length, 1);
    await remaining.action('test', { id: state.phones[0].id });
    assert.equal(pushes.at(-1).endpoint, 'first');
});

test('simultaneous commands to one field return results only to the requesting phone', async t => {
    const { hub, first, second, send } = await twoPhones(t);
    first.command = command;
    second.command = { ...command, id: otherId, mode: 'pause' };
    await hub.tick();
    const ids = new Set();
    for (const seq of [2, 3]) {
        const next = hub.currentCommand();
        assert.ok(next);
        ids.add(next.id);
        send({ seq, mobileAck: { ...ack, id: next.id } });
        await hub.tick();
    }
    assert.equal(ids.size, 2);
    assert.deepEqual(first.replies, [ack]);
    assert.deepEqual(second.replies, [{ ...ack, id: otherId }]);
    assert.equal(hub.currentCommand(), undefined);
});

test('notification settings survive a gateway restart before the game starts', async t => {
    const { farm, bridge, reply, pair } = await setup(t);
    await pair();
    reply.subscription = { endpoint: 'subscribed' };
    const hub = new PhoneHub(farm, dirname(bridge.file), bridge.call);
    await hub.load();
    await hub.tick();
    const state = await hub.action('status');
    assert.equal(state.live, false);
    assert.equal(state.phones[0].subscribed, true);
    const { invite } = await hub.action('open');
    await assert.rejects(hub.action('open'));
    await hub.action('close', { id: invite.id });
    const original = await hub.action('status');
    assert.equal(original.phones[0].id, state.phones[0].id);
    assert.equal(original.invite, null);
});
