import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import mqtt from 'mqtt';
import RED from 'node-red';
import express from 'express';
import { loadChannel } from './cloud.mjs';
import { FarmGateway } from './gateway.mjs';
import { createFarmDashboard, dashboardPath } from './dashboard.mjs';
import { prepareFlowFile } from './flows-upgrade.mjs';
import { mountMobile } from './mobile.mjs';

const source = fileURLToPath(new URL('.', import.meta.url));
const directory = resolve(process.argv[2] ?? join(source, '../../Saved/SmartFarm/Runtime'));
const config = JSON.parse(await readFile(join(directory, 'broker.local.json'), 'utf8'));
const gatewayPort = config.gatewayPort ?? 18880;
const localhost = `127.0.0.1:${gatewayPort}`;
const origin = `http://${localhost}`;
const editorRoot = process.env.SMARTFARM_LOCAL_EDITOR === '1' ? '/farm-editor' : false;
const brokerUrl = `mqtt://127.0.0.1:${config.brokerPort}`;
const brokerAuth = { username: 'gateway', password: config.passwords.gateway };
process.env.SMARTFARM_LAB_PORT = String(config.brokerPort);
const client = mqtt.connect(brokerUrl, {
    ...brokerAuth, reconnectPeriod: 1200, connectTimeout: 4000,
    clean: true, queueQoSZero: false, resubscribe: false,
});
const farm = new FarmGateway(client, directory);
await farm.prepare();
const dashboard = await createFarmDashboard(farm);
const userDir = join(directory, 'node-red');
await mkdir(userDir, { recursive: true });
const sourceFlowFile = fileURLToPath(new URL('flows.json', import.meta.url));
const editableFlowFile = join(userDir, 'smartfarm-flows.json');
const flowFile = await prepareFlowFile(sourceFlowFile, editableFlowFile, Boolean(editorRoot));
const sharedPage = JSON.parse(await readFile(flowFile, 'utf8')).some(node =>
    node.type === 'ui-page' && node.id === 'farm-dash-page' && node.path === '/overview');
const setup = await readFile(new URL('setup.html', import.meta.url));

function finish(response, status, payload) {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(payload));
}

function allowsLocal(request) {
    return request.headers.host === localhost && (!request.headers.origin || request.headers.origin === origin)
        && request.headers['sec-fetch-site'] !== 'cross-site';
}

async function configure(request, response) {
    if (request.headers.origin !== origin) return finish(response, 403, { error: 'open-setup-locally' });
    let body = '';
    for await (const chunk of request) {
        body += chunk;
        if (body.length > 1024) return finish(response, 413, { error: 'request-too-large' });
    }
    let value;
    try { value = JSON.parse(body); } catch { return finish(response, 400, { error: 'invalid-request' }); }
    try {
        if (typeof value?.wokwiToken === 'string') {
            if (!/^wok_[A-Za-z0-9_-]{40}$/.test(value.wokwiToken)) return finish(response, 400, { error: 'invalid-wokwi-token' });
            await writeFile(join(directory, 'wokwi.local.json'), JSON.stringify({ token: value.wokwiToken }), { mode: 0o600 });
        } else if (!await farm.setChannel(value)) {
            return finish(response, 400, { error: 'check-channel-id-and-keys' });
        }
    } catch {
        return finish(response, 500, { error: 'unable-to-save-local-settings' });
    }
    return finish(response, 200, { saved: true });
}

const app = express();
app.disable('x-powered-by');
app.use((request, response, next) => {
    if (!allowsLocal(request)) return finish(response, 403, { error: 'local-access-only' });
    // Node-RED validates and bounds its own editor requests, including flow deployments.
    if (editorRoot && (request.path === editorRoot || request.path.startsWith(`${editorRoot}/`))) return next();
    if (request.method === 'GET' && request.url === '/farm/setup/status') {
        const channel = loadChannel(directory);
        return finish(response, 200, {
            channelId: channel ? String(channel.channelId) : null,
            uploadStatus: channel ? farm.health().cloud : 'disabled',
        });
    }
    if (request.method === 'GET' && request.url === '/farm/setup') {
        response.writeHead(200, {
            'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
            'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'",
        });
        return response.end(setup);
    }
    if (request.method === 'POST' && request.headers['content-type']?.split(';')[0] !== 'application/json') {
        return finish(response, 415, { error: 'json-required' });
    }
    if (request.method === 'POST' && Number(request.headers['content-length']) > (request.path === '/farm/v1/samples' ? 24576 : 8192)) {
        return finish(response, 413, { error: 'request-too-large' });
    }
    if (request.method === 'POST' && request.url === '/farm/setup') {
        void configure(request, response).catch(() => finish(response, 400, { error: 'request-interrupted' }));
        return;
    }
    next();
});
farm.mobile = await mountMobile(app, farm, directory, origin);
// Preserve bookmarks from the five-page dashboard. Custom boards own their paths.
if (sharedPage) {
    for (const [slug, area] of Object.entries({ east: 'field-east', west: 'field-west', barn: 'field-barn',
        'main-house': 'greenhouse', nursery: 'greenhouse-nursery' })) {
        app.get(dashboardPath + '/' + slug, (_request, response) =>
            response.redirect(302, dashboardPath + '/overview?area=' + area));
    }
}
const server = createServer(app);
server.requestTimeout = 10000;
server.prependListener('upgrade', (request, socket) => {
    const path = request.url?.split('?')[0];
    const editorUpgrade = editorRoot && path === `${editorRoot}/comms`;
    const dashboardUpgrade = path === `${dashboardPath}/socket.io/` || path === `${dashboardPath}/socket.io`;
    if ((editorUpgrade || dashboardUpgrade) && (!allowsLocal(request) || request.headers.origin !== origin)) socket.destroy();
});

RED.init(server, {
    // Use Node-RED's installed-module discovery for Dashboard 2. Scanning the
    // gateway directory as loose nodes misidentifies mobile.mjs + mobile.html
    // as a palette entry and executes the pairing page inside the editor.
    userDir, flowFile, flowFilePretty: true, httpAdminRoot: editorRoot,
    disableEditor: !editorRoot, httpNodeRoot: '/', functionGlobalContext: { farm, dashboard },
    dashboard: {
        ioMiddleware: (socket, next) => next(allowsLocal(socket.request) ? undefined : new Error('local-access-only')),
        maxHttpBufferSize: 256 * 1024,
    },
    apiMaxLength: '1mb', editorTheme: { projects: { enabled: false } },
});

// The lab's MQTT config node waits for the local gateway on every deploy.
// Check its resolved destination before supplying credentials. MQTT.js copies
// the options at connect time, including for reconnects. Keep them out of the
// editor, credential store and any later user-selected broker.
RED.events.on('flows:started', () => {
    const lab = RED.nodes.getNode('farm-lab-broker');
    if (lab?.type !== 'mqtt-broker' || lab.autoConnect || lab.broker !== '127.0.0.1' ||
        lab.brokerurl !== brokerUrl || lab.url || !lab.canConnect() || !Object.keys(lab.users).length) return;

    const options = lab.options;
    if (options.username || options.password) return;
    lab.options = { ...options, ...brokerAuth };
    try { lab.connect(); }
    finally { lab.options = options; }
});
await RED.start();
if (editorRoot) app.use(editorRoot, RED.httpAdmin);
app.use('/', RED.httpNode);
app.use((_request, response) => finish(response, 404, { error: 'not-found' }));
await new Promise((ready, failure) => {
    server.once('error', failure);
    server.listen(gatewayPort, '127.0.0.1', ready);
});
console.log(`Smart Farm gateway listening on ${origin}`);
console.log(`Local farm dashboard at ${origin}${dashboardPath}/`);
if (editorRoot) console.log(`Local Node-RED editor at ${origin}${editorRoot}/`);

let tickRunning = false;
const timer = setInterval(async () => {
    if (tickRunning) return;
    tickRunning = true;
    try { await farm.tick(); } catch (error) { console.error('Gateway tick failed', error.code ?? error.name); }
    finally { tickRunning = false; }
}, 250);

async function shutdown() {
    clearInterval(timer);
    await client.endAsync(true);
    await RED.stop();
    server.close();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
