import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { controllerIds, sampleFrom } from '../gateway/protocol.mjs';

// These transport dependencies are pinned by the gateway's MQTT dependency tree.
const requireGateway = createRequire(new URL('../gateway/package.json', import.meta.url));
const { WebSocket, WebSocketServer } = requireGateway('ws');
const { parser: createMqttParser } = requireGateway('mqtt-packet');
const screens = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/dashboard.css', ['dashboard.css', 'text/css; charset=utf-8']],
    ['/dashboard.js', ['dashboard.js', 'text/javascript; charset=utf-8']],
]);
const headers = {
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
};
const maxMqttFrameBytes = 16 * 1024;
const maxConnectBytes = 4096;
const maxConnections = 2;
// Five 8 KiB samples, gateway metadata and the corresponding controller decisions.
const maxStateBytes = 64 * 1024;

const recognizedSources = new Set(['native-esp32-core', 'wokwi-esp32-serial', 'wokwi-esp32-wifi', 'wokwi-esp32-browser', 'esp32-qemu-serial']);
const recognizedStatuses = new Set(['online', 'offline', 'stale']);
const digest = text => createHash('sha256').update(text).digest();

function publicState(state, wokwiUrl) {
    const controllers = Object.fromEntries(controllerIds.map(id => {
        const current = state?.controllers?.[id];
        const sample = sampleFrom(current?.sample);
        const status = recognizedStatuses.has(current?.status) ? current.status : 'offline';
        const decision = status === 'online' ? current?.decision : null;
        return [id, {
            status,
            source: recognizedSources.has(current?.source) ? current.source : null,
            updatedAt: Number.isSafeInteger(current?.updatedAt) ? current.updatedAt : null,
            sensor: sample?.sensor ?? null,
            probes: sample?.probes ?? [],
            decision: decision ? {
                reason: typeof decision.reason === 'string' && /^[a-z0-9_]{1,100}$/.test(decision.reason)
                    ? decision.reason : null,
                irrigation: decision.actuators?.irrigation === true,
                ventilation: decision.actuators?.ventilation === true,
                lighting: decision.actuators?.lighting === true,
            } : null,
        }];
    }));
    return {
        gateway: state?.gateway === 'online',
        broker: state?.broker === 'online',
        wokwiUrl,
        controllers,
    };
}

function rejectUpgrade(socket, status, message) {
    socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function boundMqttPipe(websocket, mqttPort, firstFrame) {
    const broker = connect({ host: '127.0.0.1', port: mqttPort });
    broker.setTimeout(5000);
    broker.once('connect', () => broker.setTimeout(0));
    broker.once('timeout', () => broker.destroy());
    broker.once('error', () => {
        if (websocket.readyState === WebSocket.OPEN) websocket.close(1011);
    });
    broker.once('close', () => {
        if (websocket.readyState === WebSocket.OPEN) websocket.close(1001);
    });
    broker.on('drain', () => websocket.resume());
    if (!broker.write(firstFrame)) websocket.pause();
    broker.on('data', bytes => {
        if (websocket.readyState !== WebSocket.OPEN) return;
        broker.pause();
        websocket.send(bytes, { binary: true }, error => {
            if (error) broker.destroy();
            else broker.resume();
        });
    });
    websocket.on('message', (bytes, binary) => {
        if (!binary) return websocket.close(1003);
        if (!broker.destroyed && !broker.write(bytes)) websocket.pause();
    });
    websocket.once('close', () => broker.destroy());
    websocket.once('error', () => broker.destroy());

    let awaitingPong = false;
    const ping = setInterval(() => {
        if (awaitingPong) websocket.terminate();
        else if (websocket.readyState === WebSocket.OPEN) {
            awaitingPong = true;
            websocket.ping();
        }
    }, 20_000);
    ping.unref();
    websocket.on('pong', () => { awaitingPong = false; });
    websocket.once('close', () => clearInterval(ping));
}

function verifyMqttConnect(websocket, mqttPort) {
    const parser = createMqttParser();
    const chunks = [];
    let size = 0;
    let first;
    let invalid = false;
    const timeout = setTimeout(() => websocket.terminate(), 8000);
    timeout.unref();
    websocket.once('close', () => clearTimeout(timeout));
    websocket.on('error', () => websocket.terminate());
    parser.on('packet', packet => { first ??= packet; });
    parser.on('error', () => { invalid = true; });

    function connectFrame(bytes, binary) {
        if (!binary) return websocket.close(1003);
        size += bytes.length;
        if (size > maxConnectBytes) return websocket.close(1009);
        chunks.push(bytes);
        parser.parse(bytes);
        if (invalid) return websocket.close(1002);
        if (!first) return;
        if (first.cmd !== 'connect' || first.protocolVersion !== 4 || first.clean !== true ||
            first.username !== 'browser-east' || !/^smartfarm-browser-east-[a-zA-Z0-9]{1,32}$/.test(first.clientId)) {
            return websocket.close(1008);
        }
        clearTimeout(timeout);
        websocket.off('message', connectFrame);
        boundMqttPipe(websocket, mqttPort, Buffer.concat(chunks, size));
    }
    websocket.on('message', connectFrame);
}

export async function createPublicDemo({ token, gatewayPort, mqttPort, wokwiUrl = '', relayEnabled = true }) {
    if (relayEnabled && (typeof token !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(token))) {
        throw new Error('Supply a URL-safe SMARTFARM_BROWSER_TOKEN with 24 to 128 characters.');
    }
    if (wokwiUrl && !/^https:\/\/wokwi\.com\/projects\/[0-9]{8,32}$/.test(wokwiUrl)) {
        throw new Error('Supply a saved Wokwi project URL in SMARTFARM_WOKWI_URL.');
    }
    const expectedAuthorization = relayEnabled ? digest(`Bearer ${token}`) : null;
    const files = new Map(await Promise.all([...screens].map(async ([path, [file, type]]) => [path, {
        type, body: await readFile(new URL(file, import.meta.url)),
    }])));
    let readingInFlight;
    let recent;
    let validUntil = 0;

    async function readGateway() {
        const stateUrl = `http://127.0.0.1:${gatewayPort}/farm/v1/state`;
        const response = await fetch(stateUrl, { redirect: 'error', signal: AbortSignal.timeout(1750) });
        if (!response.ok) throw new Error('Node-RED status unavailable');
        const chunks = [];
        let total = 0;
        for await (const chunk of response.body) {
            total += chunk.length;
            if (total > maxStateBytes) throw new Error('Node-RED status is too large');
            chunks.push(chunk);
        }
        return publicState(JSON.parse(Buffer.concat(chunks).toString('utf8')), wokwiUrl);
    }

    function getStatus() {
        if (Date.now() < validUntil) return Promise.resolve(recent);
        readingInFlight ??= readGateway().catch(() => publicState(null, wokwiUrl)).then(state => {
            recent = state;
            validUntil = Date.now() + 750;
            readingInFlight = undefined;
            return state;
        });
        return readingInFlight;
    }

    const server = createServer({ maxHeaderSize: 8192 }, async (request, response) => {
        const file = files.get(request.url);
        const isStatus = request.url === '/api/status';
        if (!file && !isStatus) {
            response.writeHead(404, headers).end();
        } else if (request.method !== 'GET' && request.method !== 'HEAD') {
            response.writeHead(405, { ...headers, allow: 'GET, HEAD' }).end();
        } else if (file) {
            response.writeHead(200, { ...headers, 'content-type': file.type }).end(file.body);
        } else {
            const state = await getStatus();
            response.writeHead(state.gateway ? 200 : 503, { ...headers, 'content-type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify(state));
        }
    });
    server.headersTimeout = 5000;
    server.requestTimeout = 8500;
    const websocketServer = new WebSocketServer({
        noServer: true,
        maxPayload: maxMqttFrameBytes,
        perMessageDeflate: false,
        handleProtocols: protocols => protocols.has('mqtt') ? 'mqtt' : false,
    });

    server.on('upgrade', (request, socket, head) => {
        socket.on('error', () => socket.destroy());
        if (!relayEnabled || request.url !== '/mqtt') return rejectUpgrade(socket, 404, 'Not Found');
        const authorization = request.headers.authorization ?? '';
        if (!timingSafeEqual(digest(authorization), expectedAuthorization)) {
            return rejectUpgrade(socket, 401, 'Unauthorized');
        }
        if (!request.headers['sec-websocket-protocol']?.split(',').map(part => part.trim()).includes('mqtt')) {
            return rejectUpgrade(socket, 400, 'MQTT Subprotocol Required');
        }
        if (websocketServer.clients.size >= maxConnections) return rejectUpgrade(socket, 503, 'Busy');
        websocketServer.handleUpgrade(request, socket, head, client => verifyMqttConnect(client, mqttPort));
    });

    return {
        server,
        close() {
            for (const socket of websocketServer.clients) socket.terminate();
            websocketServer.close();
            return new Promise((done, failed) => server.close(error => error ? failed(error) : done()));
        },
    };
}

function port(value, fallback) {
    const number = Number(value ?? fallback);
    if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('Invalid SmartFarm demo port.');
    return number;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const publicPort = port(process.env.SMARTFARM_PUBLIC_PORT, 18881);
    const demo = await createPublicDemo({
        token: process.env.SMARTFARM_BROWSER_TOKEN,
        gatewayPort: port(process.env.SMARTFARM_GATEWAY_PORT, 18880),
        mqttPort: port(process.env.SMARTFARM_MQTT_PORT, 18883),
        wokwiUrl: process.env.SMARTFARM_WOKWI_URL,
        relayEnabled: !process.argv.includes('--read-only'),
    });
    demo.server.listen(publicPort, '127.0.0.1', () => console.log(`SmartFarm public view is ready on 127.0.0.1:${publicPort}`));
    process.once('SIGTERM', () => void demo.close());
    process.once('SIGINT', () => void demo.close());
}
