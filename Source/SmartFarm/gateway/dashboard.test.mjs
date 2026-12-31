import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFarmDashboard } from './dashboard.mjs';
import { FarmGateway } from './gateway.mjs';
import { controllerIds } from './protocol.mjs';

const flows = JSON.parse(await readFile(new URL('./flows.json', import.meta.url), 'utf8'));
const get = id => flows.find(node => node.id === id);
const now = Date.parse('2026-01-01T12:00:00Z');
const levels = { nitrogenMgKg: 58.31, phosphorusMgKg: 32, potassiumMgKg: 84 };
const plot = { id: 'probe-01', crop: 'lettuce', state: 'growing', growthPct: 37.2, healthPct: 96, ...levels };

function sample(controller) {
    return {
        v: 1, run: 'dashboard-test', controller, seq: 1,
        sensor: { soilA: 52, soilB: 53, temperatureC: 21, humidityPct: 64, rainMmH: 0, sunPct: 70, tankPct: 80, flowLpm: 0, ...levels },
        equipment: { pump: true, irrigation: true, ventilation: true, lighting: true },
        thresholds: { soilOn: 30, soilOff: 45, heatOn: 30, humidityOn: 75, fireTempOn: 55, tankMin: 12 },
        probes: [{ ...plot, id: controller + '-probe-01' }],
    };
}

async function fixture(t, rows = []) {
    const directory = await mkdtemp(join(tmpdir(), 'smartfarm-dashboard-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(join(directory, 'history'));
    await writeFile(join(directory, 'history', '2026-01-01.ndjson'), rows.map(row => JSON.stringify(row)).join('\n'));
    const live = Object.fromEntries(controllerIds.map(id => [id, { status: 'online', updatedAt: now }]));
    const dashboard = await createFarmDashboard({
        directory, clock: () => now, health: () => ({ broker: 'online', controllers: live }),
        controllers: new Map(controllerIds.map(id => [id, { history: [] }])),
    });
    return { dashboard, live };
}

test('only two editor tabs and one native dashboard serve every area', () => {
    assert.deepEqual(flows.filter(n => n.type === 'tab').map(n => n.label), ['Farm Automation', 'Dashboard']);
    assert.equal(flows.filter(n => n.type === 'ui-page').length, 1);
    assert.deepEqual(flows.filter(n => n.type === 'ui-table').map(n => n.id),
        ['farm-dash-table', 'farm-dash-events']);
    assert.deepEqual(flows.filter(n => n.type === 'ui-template').map(n => n.templateScope), ['page:style']);
    assert.deepEqual(get('farm-dash-area').options.map(item => item.value), controllerIds);
    assert.equal(new Set(flows.map(n => n.id)).size, flows.length);
    for (const n of flows) {
        for (const id of [...(n.wires ?? []).flat(), ...(n.nodes ?? [])]) assert.ok(get(id), id);
        if (n.g) assert.ok(get(n.g).nodes.includes(n.id));
        if (n.group) assert.equal(get(n.group).page, 'farm-dash-page');
    }
    for (const topic of ['temp','moisture','npk','humidity']) {
        assert.equal(get('farm-dash-read-' + topic).topic, 'farm/+/+/' + topic);
    }
});

function runView(dashboard) {
    const view = get('farm-dash-view');
    const local = new Map();
    const globals = new Map([['dashboard', dashboard]]);
    const render = new Function('msg', 'context', 'global', view.func);
    const update = (payload, socketId, topic) => {
        const result = render({ payload, _client: socketId ? { socketId } : undefined, topic }, local, globals);
        const outputs = new Map();
        const send = (node, values) => values?.forEach((packets, i) => {
            if (!packets) return;
            for (const id of node.wires[i]) {
                const target = get(id);
                for (const message of [packets].flat()) {
                    if (target.type === 'function') send(target, new Function('msg', target.func)(message));
                    else outputs.set(message._client.socketId + '/' + id.slice('farm-dash-'.length), message);
                }
            }
        });
        send(view, result);
        return outputs;
    };
    return update;
}

test('dropdown switches all meters, charts and crop rows without sharing selections across browsers', async t => {
    const rows = controllerIds.map((id, i) => {
        const reading = sample(id);
        reading.sensor.temperatureC = 20 + i;
        reading.sensor.nitrogenMgKg += i;
        return { at: now - 5000, sample: reading };
    });
    const { dashboard, live } = await fixture(t, rows);
    const update = runView(dashboard);
    assert.equal(update('connect','first').get('first/area').payload, 'field-east');
    assert.equal(update({query:{area:'greenhouse'}}, 'second','$pageview').get('second/area').payload, 'greenhouse');
    for (const [i, id] of controllerIds.entries()) {
        const out = update(id,'first','area');
        assert.equal(out.get('first/value-temperatureC').payload, 20 + i);
        assert.equal(out.get('first/line-temp').payload[0].value, 20 + i);
        assert.deepEqual(out.get('first/line-npk').payload.map(p => p.value), [58.31 + i, 32, 84]);
        assert.equal(out.get('first/value-nitrogenMgKg').payload, 58.31 + i);
        assert.equal(out.get('first/table').payload[0].id, id+'-probe-01');
        assert.equal(out.get('first/line-sun').payload.length, i >= 3 ? 1 : 0);
        assert.equal(out.get('first/line-rain').payload.length, i >= 3 ? 0 : 1);
        assert.ok(out.get('first/visible').payload.widgets.hide.includes('farm-dash-value-' + (i >= 3 ? 'rainMmH' : 'humidityPct')));
        assert.ok(!out.has('second/table'));
    }
    const tick=update(now);
    assert.equal(tick.get('first/value-temperatureC').payload, 24);
    assert.equal(tick.get('second/value-temperatureC').payload, 23);
    assert.ok(!tick.has('first/line-temp'));
    assert.equal(update('lost','first').size, 0);
    assert.equal(update(now).has('first/table'), false);
    assert.equal(update('bogus','second').size, 0);
    live.greenhouse.sample=sample('greenhouse');
    assert.equal(update(now).get('second/value-temperatureC').payload, 21);
});

test('legacy, disconnected, and empty plots distinguish missing data from actual zeros', async t => {
    const { dashboard, live } = await fixture(t);
    const east = live['field-east'];
    east.sample = sample('field-east');
    delete east.sample.probes;
    for (const key of Object.keys(levels)) delete east.sample.sensor[key];
    const zone = () => dashboard.snapshot()['field-east'];
    const legacy = dashboard.nutrientMessages(zone());
    assert.deepEqual(legacy.slice(0, 4).map(item => item.payload), [null, null, null, []]);
    assert.match(dashboard.nativeMessages(zone())[5].payload, /Nitrogen, Phosphorus, Potassium/);
    east.sample.sensor.nitrogenMgKg = 0;
    east.sample.probes = [
        { ...plot, state: 'dead', healthPct: 0, nitrogenMgKg: 0 },
        { ...plot, id: 'probe-02', crop: 'none', state: 'empty', nitrogenMgKg: null },
    ];
    const output = dashboard.nutrientMessages(zone());
    assert.equal(output[0].payload, 0);
    assert.deepEqual(output[3].payload.map(row => [row.nitrogen, row.health, row.state]), [[0, '0%', 'Dead'], ['—', '—', 'Empty']]);
    assert.equal(dashboard.snapshot()['field-west'].probes.length, 0);
});

test('the shipped flow hides unavailable gauges, restores valid zeros, and does not repeat chart history', async t => {
    const { dashboard, live } = await fixture(t);
    const update = runView(dashboard);
    const waiting = update('connect', 'first');
    const nitrogen = 'farm-dash-value-nitrogenMgKg';
    assert.ok(waiting.get('first/visible').payload.widgets.show.includes('farm-dash-no-soilA'));
    assert.ok(waiting.get('first/visible').payload.widgets.hide.includes(nitrogen));
    assert.ok(waiting.get('first/visible').payload.groups.hide.includes('farm-dash-section-meters'));
    live['field-east'].sample = sample('field-east');
    live['field-east'].sample.sensor.nitrogenMgKg = 0;
    live['field-east'].sample.sensor.potassiumMgKg = null;
    const changed = update(now);
    assert.equal(changed.get('first/value-nitrogenMgKg').payload, 0);
    assert.ok(changed.get('first/visible').payload.widgets.show.includes(nitrogen));
    assert.ok(changed.get('first/visible').payload.groups.show.includes('farm-dash-section-meters'));
    assert.ok(changed.get('first/visible').payload.widgets.hide.includes('farm-dash-value-potassiumMgKg'));
    assert.ok(!update(now).has('first/line-npk'));
});

test('real sample intake preserves raw drift, excludes flagged probes and records each transition only once', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'smartfarm-probes-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    let at = now;
    const gateway = new FarmGateway(new EventEmitter(), directory, { queue: [] }, () => at);
    gateway.broker = true;
    await gateway.prepare();
    const dashboard = await createFarmDashboard(gateway);
    const update = runView(dashboard);
    const east = sample('field-east');
    function push(seq, moisturePct, fault, run = 'test') {
        at += 1000;
        const probes = [moisturePct, 38, 40].map((value, index) => ({
            ...plot, id: 'field-east-probe-0' + (index + 1), moisturePct: value, fault: index ? '' : fault,
        }));
        const payload = { ...east, run, seq, probes };
        const [reply, sent] = gateway.routeIrrigation({ payload });
        assert.equal(reply.statusCode, 202);
        assert.equal(JSON.parse(sent[0].payload).sensor.soilA, east.sensor.soilA);
        assert.equal(sent.find(p => p.topic === 'farm/east-field/1/moisture').payload.value, moisturePct);
        for (const packet of sent.slice(1)) gateway.collectReading(packet.topic, packet.payload);
    }
    push(1, 39, '');
    const first = update('connect', 'east');
    assert.deepEqual(first.get('east/events').payload, []);
    push(2, 145, 'drift');
    const suspect = update(at);
    assert.deepEqual(suspect.get('east/comparison').payload.map(x => x.value), [39, 39, 74.3, 39]);
    assert.match(suspect.get('east/checks').payload.checks, /Probe 01.*145%.*Drift.*Suspect/);
    assert.equal(suspect.get('east/value-soilA').payload, 40);
    assert.equal(suspect.get('east/table').payload[0].moisture, 145);
    assert.ok(!update(at).has('east/events'));
    assert.equal(update('connect', 'second').get('second/events').payload[0].phase, 'Suspect');
    push(3, 145, 'drift');
    push(4, 145, 'drift');
    push(5, 35, '');
    const recovered = update(at).get('east/events').payload;
    assert.deepEqual(recovered.map(e => e.phase), ['Recovered', 'Confirmed', 'Suspect', 'Before']);
    assert.equal(recovered[3].reading, '39%');
    assert.equal(recovered[3].means, '39% → 39%');
    assert.equal(recovered[1].reading, '145%');
    assert.equal(recovered[1].raw, '74.3%');
    assert.equal(recovered[1].accepted, '39%');
    assert.equal(recovered[1].means, '74.3% → 39%');
    assert.equal(recovered[1].signal, '01 · Drift');
    assert.deepEqual(update('field-west', 'second', 'area').get('second/events').payload, []);
    push(6, 15, 'fault');
    const stuck = update(at);
    assert.equal(stuck.get('east/value-soilA').payload, 40);
    assert.equal(stuck.get('east/events').payload[0].fault, 'Stuck');
    push(7, null, 'offline');
    assert.equal(update(at).get('east/events').payload[0].reading, '—');
    push(9, null, 'offline');
    const gap = update(at).get('east/events').payload;
    assert.equal(gap[0].phase, 'Suspect');
    assert.notEqual(gap[1].phase, 'Before');
    push(1, 0, '', 'restart');
    const reset = update(at);
    assert.deepEqual(reset.get('east/events').payload, []);
    assert.ok(reset.get('east/visible').payload.widgets.hide.includes('farm-dash-comparison'));
});
