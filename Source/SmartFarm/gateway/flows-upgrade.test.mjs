import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareFlowFile } from './flows-upgrade.mjs';

const source = new URL('./flows.json', import.meta.url);
const bundled = JSON.parse(await readFile(source, 'utf8'));
const dashboardPrefix = 'farm-dash-';
const core = bundled.filter(node => !node.id.startsWith(dashboardPrefix));

function previousGateway() {
    // Rebuild the original 12 nodes with different coordinates and object order.
    const tab = {
        id: 'smart-farm', type: 'tab', disabled: false, label: 'Smart Farm Gateway',
        info: 'Local farm HTTP endpoints backed by one MQTT gateway and a rate-limited ThingSpeak queue.',
    };
    const original = [tab];
    for (const action of ['samples', 'health', 'state', 'history', 'cloud']) {
        original.push({
            id: 'in-' + action, type: 'http in', z: tab.id, name: action,
            method: ['samples', 'cloud'].includes(action) ? 'post' : 'get',
            upload: false, swaggerDoc: '', url: '/farm/v1/' + action,
            x: 200, y: 50 * original.length, wires: [['route-' + action]],
        }, {
            id: 'route-' + action, type: 'function', z: tab.id, name: 'Farm ' + action,
            func: `return await global.get('farm').route('${action}', msg);`,
            outputs: 1, x: 455, y: 50 * original.length, wires: [['http-out']],
        });
    }
    original.push({
        id: 'http-out', type: 'http response', z: tab.id, name: 'Local JSON response',
        statusCode: '', headers: {}, x: 760, y: 245, wires: [],
    });
    return original;
}

async function editableFixture(t, flows) {
    const directory = await mkdtemp(join(tmpdir(), 'smartfarm-flow-upgrade-'));
    t.after(async () => {
        for (const file of await readdir(directory)) await unlink(join(directory, file));
        await rmdir(directory);
    });
    const file = join(directory, 'flows.json');
    const original = `${JSON.stringify(flows, null, 2)}\n`;
    await writeFile(file, original);
    return { file, original };
}

test('a moved factory board gets the new editor once, with the old positions backed up', async t => {
    const { file, original } = await editableFixture(t, previousGateway());
    await prepareFlowFile(source, file, true);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), bundled);
    assert.equal(await readFile(file + '.pre-two-tabs', 'utf8'), original);

    const edited = structuredClone(bundled);
    const removed = edited.find(node => node.type === 'debug');
    assert.ok(removed);
    edited.splice(edited.indexOf(removed), 1);
    for (const node of edited) {
        if (node.wires) node.wires = node.wires.map(output => output.filter(id => id !== removed.id));
        if (node.nodes) node.nodes = node.nodes.filter(id => id !== removed.id);
    }
    await writeFile(file, JSON.stringify(edited));
    await prepareFlowFile(source, file, true);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), edited);
    assert.equal(await readFile(file + '.pre-two-tabs', 'utf8'), original);
});

test('custom gateway code keeps its wiring and does not inherit a partial diagnostics tab', async t => {
    const custom = previousGateway();
    custom.find(node => node.id === 'route-cloud').func = 'return msg;';
    const { file } = await editableFixture(t, custom);
    await prepareFlowFile(source, file, true);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(saved.filter(node => !node.id.startsWith(dashboardPrefix) && node.id !== 'farm-lab-broker'), custom);
    assert.ok(saved.some(node => node.type === 'ui-gauge'));
    for (const node of saved.filter(node => node.type === 'mqtt in')) {
        assert.ok(saved.some(config => config.id === node.broker && config.type === 'mqtt-broker'));
    }
});

test('a writable flow without a dashboard receives the complete native dashboard', async t => {
    const custom = { id: 'my-farm-note', type: 'comment', z: 'smart-farm', name: 'Custom note' };
    const { file, original } = await editableFixture(t, [...core, custom]);
    assert.equal(await prepareFlowFile(source, file, true), file);
    const upgraded = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(upgraded, [...core, custom, ...bundled.filter(node => node.id.startsWith(dashboardPrefix))]);
    assert.equal(await readFile(`${file}.pre-dashboard`, 'utf8'), original);
});

test('a native dashboard retains user edits and deliberate widget removals on restart', async t => {
    const flows = structuredClone(bundled);
    const [edited, removed] = flows.filter(node => node.type === 'ui-gauge');
    assert.ok(edited && removed);
    edited.title = 'My soil display';
    for (const node of flows) {
        if (node.wires) node.wires = node.wires.map(output => output.filter(id => id !== removed.id));
    }
    const { file, original } = await editableFixture(t, flows.filter(node => node.id !== removed.id));
    assert.equal(await prepareFlowFile(source, file, true), file);
    assert.equal(await readFile(file, 'utf8'), original);
    await assert.rejects(readFile(`${file}.pre-two-tabs`, 'utf8'), { code: 'ENOENT' });
});

test('restoring and moving a previous board preserves both backups', async t => {
    const flows = previousGateway();
    const { file, original } = await editableFixture(t, flows);
    await prepareFlowFile(source, file, true);
    flows[1].x = 370;
    const moved = JSON.stringify(flows.reverse());
    await writeFile(file, moved);
    await prepareFlowFile(source, file, true);
    assert.equal(await readFile(file + '.pre-two-tabs', 'utf8'), original);
    assert.equal(await readFile(file + '.pre-two-tabs.1', 'utf8'), moved);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), bundled);
});

test('a fresh editable copy is seeded once, and headless launches use the bundled file when no copy exists', async t => {
    const { file } = await editableFixture(t, []);
    await unlink(file);
    assert.equal(await prepareFlowFile(source, file, false), source);
    assert.equal(await prepareFlowFile(source, file, true), file);
    assert.equal(await prepareFlowFile(source, file, false), file);
    assert.equal(await readFile(file, 'utf8'), await readFile(source, 'utf8'));
    await assert.rejects(readFile(file + '.pre-two-tabs', 'utf8'), { code: 'ENOENT' });
});

test('a custom six-tab workspace keeps its own routes, diagnostics and dashboard', async t => {
    const tabs = ['smart-farm', 'farm-irrigation', 'farm-averages', 'farm-lab', 'farm-dash-monitor', 'farm-dash-npk-monitor'];
    const custom = [
        ...tabs.map(id => ({ id, type: 'tab' })),
        { id: 'gateway-request', type: 'function', z: 'smart-farm', func: 'return msg;', wires: [['local-debug']] },
        { id: 'local-debug', type: 'debug', z: 'smart-farm' },
        { id: 'farm-dash-base', type: 'ui-base', path: '/farm-dashboard' },
        { id: 'farm-dash-east-page', type: 'ui-page', ui: 'farm-dash-base' },
        { id: 'farm-dash-east-gauge-soilA', type: 'ui-gauge', z: 'farm-dash-monitor', max: 83 },
    ];
    for (const old of [custom, custom.filter(node => node.id !== 'farm-dash-east-page')]) {
        const { file, original } = await editableFixture(t, old);
        await prepareFlowFile(source, file, true);
        assert.equal(await readFile(file, 'utf8'), original);
    }
});

test('an existing customized legacy dashboard is left intact', async t => {
    const flows = [...core,
        { id: 'farm-dash-monitor', type: 'tab' },
        { id: 'farm-dash-base', type: 'ui-base', path: '/farm-dashboard' },
        { id: 'farm-dash-east-summary', z: 'farm-dash-monitor', type: 'ui-template', format: '<template>Custom</template>' },
    ];
    const { file, original } = await editableFixture(t, flows);
    assert.equal(await prepareFlowFile(source, file, true), file);
    assert.equal(await readFile(file, 'utf8'), original);
});

test('a separate dashboard at the shipped route prevents conflicting native widgets', async t => {
    const flows = [...core, { id: 'my-farm-dashboard', type: 'ui-base', path: '/Farm-Dashboard/' }];
    const { file, original } = await editableFixture(t, flows);
    assert.equal(await prepareFlowFile(source, file, true), file);
    assert.equal(await readFile(file, 'utf8'), original);
});
