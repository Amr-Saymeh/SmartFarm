import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { copyFile, readFile, rename, writeFile } from 'node:fs/promises';

// Each digest represents a complete shipped flow. A renamed node, an extra
// wire or a deleted widget belongs to the user and must survive every launch.
const previousFlowHashes = new Set([
    'a13f81f7252f5c7114913a73e0d760ab3a233d110f71c5e4dc5088f312769b96', // initial gateway
    'ddfb567ea645b599a3225203175896781da14b47e190a7608360cc338ee31547', // named endpoints
    '4a8ab067c3a599ac751e5450a6365c0dbfaae7b7948b1dc6ed3cfdbba2f1a571', // template dashboard
    '367f83c8d70f1814f3a1299e74dc511d83f96c4898ab459f87f3be8cc31237f7', // zone meters
    '352848ece76ce58d05600d732075964c4e11f1590a54420f612b957c6843fe92', // crop tables
    '53d681f57160fee3eacbd5d9c48ac2f59c6b95e5db48625c536cca748504101a', // six-tab MQTT board
]);

function isPreviousFlow(saved) {
    // Upgrade the first two-tab release only if it matches in full, including
    // positions. A locally rearranged board keeps its own layout and widgets.
    if (createHash('sha256').update(JSON.stringify(saved)).digest('hex') ===
        'ba5ac356c88ed3b5d6b9d0b1781b5fd2f85645c9ca91e6830900314d067fdd5f') return true;
    // The editor reorders nodes/keys and recalculates group bounds on deploy.
    // Back up even layout-only edits before replacing a recognized board.
    const nodes = saved.toSorted((a, b) => a.id < b.id ? -1 : 1).map(({ x, y, w, h, ...node }) =>
        Object.fromEntries(Object.entries(node).sort(([a], [b]) => a < b ? -1 : 1)));
    return previousFlowHashes.has(createHash('sha256').update(JSON.stringify(nodes)).digest('hex'));
}

const dashboardNode = node => node.id.startsWith('farm-dash-');
const routePath = path => typeof path === 'string' ? path.trim().replace(/^\/+|\/+$/g, '').toLowerCase() : undefined;

function missingDashboard(saved, bundled) {
    // Allow a gateway with no dashboard to opt into its first native page.
    // Never merge parts of the new shared page into an existing dashboard.
    const base = bundled.find(node => node.id === 'farm-dash-base');
    if (!base || !saved.some(node => node.id === 'smart-farm') ||
        saved.some(node => dashboardNode(node) || (node.type === 'ui-base' && routePath(node.path) === routePath(base.path)))) {
        return [];
    }
    const dashboard = bundled.filter(dashboardNode);
    const broker = bundled.find(node => node.id === 'farm-lab-broker');
    if (broker && dashboard.some(node => node.broker === broker.id) && !saved.some(node => node.id === broker.id)) {
        dashboard.push(broker);
    }
    return dashboard;
}

async function backup(file, suffix) {
    // Restoring a previous version and editing it again must not overwrite its first backup.
    for (let index = 0; ; index++) {
        const target = file + suffix + (index ? '.' + index : '');
        try { return await copyFile(file, target, constants.COPYFILE_EXCL); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
}

export async function prepareFlowFile(source, editable, seedEditor) {
    if (seedEditor) {
        try {
            await copyFile(source, editable, constants.COPYFILE_EXCL);
            return editable;
        } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }

    let current;
    try { current = await readFile(editable, 'utf8'); }
    catch (error) {
        if (error.code === 'ENOENT') return source;
        throw error;
    }
    const packaged = await readFile(source, 'utf8');
    if (current === packaged) return editable;
    const saved = JSON.parse(current);
    const bundled = JSON.parse(packaged);
    if (!Array.isArray(saved) || !Array.isArray(bundled)) throw new Error('Expected Node-RED flow arrays');
    const replaceBoard = bundled.some(node => node.id === 'gateway-request') && isPreviousFlow(saved);
    const missing = replaceBoard ? [] : missingDashboard(saved, bundled);
    if (!replaceBoard && !missing.length) return editable;

    await backup(editable, replaceBoard ? '.pre-two-tabs' : '.pre-dashboard');
    const upgraded = replaceBoard ? bundled : [...saved, ...missing];
    await writeFile(`${editable}.tmp`, `${JSON.stringify(upgraded, null, 2)}\n`, { mode: 0o600 });
    await rename(`${editable}.tmp`, editable);
    return editable;
}
