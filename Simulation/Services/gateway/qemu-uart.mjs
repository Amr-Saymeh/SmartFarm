import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mqtt from 'mqtt';
import { controllerPayload, decisionFrom, leaseMs, sampleFrom, statusFrom, topicRoot } from './protocol.mjs';

const controller = 'field-east';
const root = topicRoot(controller);
const sampleTopic = `${root}/sample`;
const statusTopic = `${root}/qemu/status`;
const decisionTopic = `${root}/qemu/decision`;
const source = 'esp32-qemu-serial';
const lineLimit = 2048;
const localAddress = '127.0.0.1';
const maxPending = 12;

function statusPayload(state) {
    return JSON.stringify({ v: 1, controller, online: state !== 'offline', state, source });
}

function identity({ run, seq }) {
    return `${run}:${seq}`;
}

function serialLines(onLine) {
    let line = '';
    let dropping = false;
    return chunk => {
        const lines = chunk.split('\n');
        const tail = lines.pop();
        for (const part of lines) {
            if (!dropping && line.length + part.length <= lineLimit) onLine(line + part);
            line = '';
            dropping = false;
        }
        if (!dropping && line.length + tail.length <= lineLimit) line += tail;
        else { line = ''; dropping = true; }
    };
}

export function bridgeQemuUart(client, { port = 18885, retryMs = 1000, clock = Date.now, log = console } = {}) {
    const pending = new Map();
    let socket;
    let retry;
    let ready = false;
    let state;
    let subscribed = false;
    let generation = 0;
    let stopped = false;
    let seenFirmware = false;

    function report(next) {
        if (!subscribed || next === state) return;
        state = next;
        client.publish(statusTopic, statusPayload(next), { qos: 1, retain: true });
    }

    function onUartLine(line) {
        let packet;
        try { packet = JSON.parse(line); } catch { return; }
        const status = statusFrom(packet, controller);
        if (!seenFirmware && (status || decisionFrom(packet)?.controller === controller)) {
            seenFirmware = true;
            log.info('ESP32 firmware reached the UART.');
        }
        if (!subscribed) return;
        if (status === 'stale' || status === 'waiting' || status === 'offline') {
            pending.clear();
            report(status);
            return;
        }
        const decision = decisionFrom(packet);
        if (!decision || decision.controller !== controller) return;
        const id = identity(decision);
        const sent = pending.get(id);
        pending.delete(id);
        if (sent === undefined || clock() - sent >= leaseMs) return;
        report('ready');
        client.publish(decisionTopic, JSON.stringify(decision), { qos: 1 });
    }

    function connectUart() {
        if (stopped) return;
        socket = createConnection({ host: localAddress, port });
        socket.setEncoding('utf8');
        socket.setNoDelay(true);
        socket.on('data', serialLines(onUartLine));
        socket.once('connect', () => {
            ready = true;
            report('waiting');
            log.info(`ESP32 QEMU UART connected on ${localAddress}:${port}.`);
        });
        socket.on('error', error => {
            if (ready || !['ECONNREFUSED', 'ECONNRESET'].includes(error.code)) log.warn(`ESP32 QEMU UART: ${error.code ?? error.message}`);
        });
        socket.once('close', () => {
            ready = false;
            seenFirmware = false;
            pending.clear();
            report('offline');
            if (!stopped) retry = setTimeout(connectUart, retryMs);
        });
    }

    function onConnect() {
        const session = ++generation;
        client.subscribe(sampleTopic, { qos: 1 }, (error, grants) => {
            if (stopped || session !== generation) return;
            if (error || !grants?.some(grant => grant.topic === sampleTopic && grant.qos < 128)) {
                log.warn('Mosquitto refused the QEMU controller sample subscription.');
                return;
            }
            subscribed = true;
            report(ready ? 'waiting' : 'offline');
        });
    }

    function onClose() {
        ++generation;
        subscribed = false;
        state = undefined;
        pending.clear();
        if (ready) socket.write('@disconnect\n');
    }

    function onSample(topic, payload, packet) {
        if (topic !== sampleTopic || packet?.retain || !subscribed || !ready || socket.writableNeedDrain
            || socket.destroyed || payload.length > lineLimit) return;
        let sample;
        try { sample = sampleFrom(JSON.parse(payload)); } catch { return; }
        if (!sample || sample.controller !== controller) return;
        const id = identity(sample);
        if (pending.has(id)) return;
        const line = controllerPayload(sample);
        socket.write(`${line}\n`);
        pending.set(id, clock());
        while (pending.size > maxPending) pending.delete(pending.keys().next().value);
    }

    client.on('connect', onConnect);
    client.on('close', onClose);
    client.on('message', onSample);
    connectUart();
    if (client.connected) onConnect();

    return () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(retry);
        client.off('connect', onConnect);
        client.off('close', onClose);
        client.off('message', onSample);
        report('offline');
        subscribed = false;
        if (ready) socket.end('@disconnect\n', () => socket.destroy());
        else socket.destroy();
    };
}

async function main() {
    const runtime = resolve(process.argv[2] ?? fileURLToPath(new URL('../../Saved/SmartFarm/Runtime', import.meta.url)));
    const config = JSON.parse(await readFile(resolve(runtime, 'broker.local.json'), 'utf8'));
    const port = Number(process.argv[3] ?? 18885);
    const password = config.passwords?.['qemu-east'];
    if (![port, config.brokerPort].every(number => Number.isInteger(number) && number > 0 && number <= 65535)) {
        throw new Error('The TCP UART port and Mosquitto port must be valid TCP ports.');
    }
    if (!password) throw new Error('The local qemu-east Mosquitto account has not been provisioned.');
    const client = mqtt.connect(`mqtt://${localAddress}:${config.brokerPort}`, {
        username: 'qemu-east', password, clientId: 'smartfarm-qemu-east', keepalive: 5, clean: true, resubscribe: false,
        will: { topic: statusTopic, payload: statusPayload('offline'), qos: 1, retain: true },
    });
    client.on('error', error => console.warn(`ESP32 QEMU MQTT: ${error.code ?? error.message}`));
    const stop = bridgeQemuUart(client, { port });
    async function shutdown() {
        stop();
        await client.endAsync(!client.connected);
    }
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    try { await main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
