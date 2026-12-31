// Read-only regression check for a running local editor. The editor's HTML
// shell can return 200 even when a full web page breaks palette registration.
import assert from 'node:assert/strict';

const port = Number(process.argv[2] ?? 18880);
assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Expected the local gateway port');
const get = async (path, accept = 'text/html') => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { accept }, redirect: 'error', signal: AbortSignal.timeout(30000),
    });
    assert.equal(res.status, 200, `${path} returned HTTP ${res.status}`);
    return res.text();
};

const nodes = await get('/farm-editor/nodes');
const modules = [...nodes.matchAll(/<!-- --- \[red-module:(\S+)\] --- -->/g)].map(match => match[1]);
assert(!modules.includes('node-red/mobile'), 'The pairing page was registered as a palette node');
for (const id of ['node-red/mqtt', '@flowfuse/node-red-dashboard/ui-gauge', '@flowfuse/node-red-dashboard/ui-chart']) {
    assert(modules.includes(id), `Missing palette module ${id}`);
}
assert.match(await get('/farm/phone'), /Pair your phone/);
console.log(`Editor catalog passed (${modules.length} modules). MQTT, Dashboard 2 and the separate phone page are available.`);
