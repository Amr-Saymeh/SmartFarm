import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { controllerIds, isGreenhouse, nutrients } from './protocol.mjs';

const writeUrl = 'https://api.thingspeak.com/update.json';
const writeIntervalMs = 16000;
const statusByteLimit = 255;
const measurementKeys = new Set(['field1', 'field2', 'field3', 'field4', 'field5', 'field7', 'field8']);

function currentFields(fields) {
    const controller = typeof fields?.status === 'string' ? fields.status.split(' · ', 1)[0] : null;
    const knownZone = controllerIds.includes(controller);
    return Object.fromEntries(Object.entries(fields ?? {}).filter(([key]) => {
        if (knownZone && isGreenhouse(controller) && key === 'field5') return false;
        if (knownZone && !isGreenhouse(controller) && (key === 'field3' || key === 'field4')) return false;
        return key === 'created_at' || key === 'status' || measurementKeys.has(key);
    }));
}

function readJson(file, fallback) {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

function saveJson(file, value) {
    writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
}

// The launcher passes the current user's channel only to this gateway.
// Do not propagate its credentials to subprocesses or isolated test farms.
function takeLauncherChannel() {
    const raw = process.env.SMARTFARM_CHANNEL_JSON;
    delete process.env.SMARTFARM_CHANNEL_JSON;
    if (!raw) return null;
    try {
        const profile = JSON.parse(raw);
        return profile?.channelId === '3611600' ? profile : null;
    } catch { return null; }
}
const launcherChannel = takeLauncherChannel();

export function loadChannel(directory) {
    const path = join(directory, 'thingspeak.local.json');
    const config = existsSync(path) ? readJson(path, null)
        : launcherChannel?.directory === directory ? launcherChannel : null;
    if (!config || !/^\d+$/.test(String(config.channelId)) || !/^[a-z0-9]{16}$/i.test(config.writeKey)
        || !/^[a-z0-9]{16}$/i.test(config.readKey)) return null;
    return config;
}

function uploadStatus({ controller, sensor }, decision) {
    // Preserve existing field IDs and reserve space for an intact nutrient triplet.
    const values = nutrients.map(key => sensor[key]);
    const suffix = values.some(Number.isFinite)
        ? ' · NPK mg/kg ' + values.map(value => Number.isFinite(value) ? value.toFixed(1) : '?').join('/')
        : '';
    const budget = statusByteLimit - Buffer.byteLength(suffix);
    const prefix = `${controller} · ${decision?.reason ?? 'monitoring'}`;
    let status = '';
    for (const character of prefix) {
        if (Buffer.byteLength(status + character) > budget) return status + suffix;
        status += character;
    }
    let separator = ' · warnings ';
    for (const warning of decision?.warnings ?? []) {
        const next = status + separator + warning;
        if (Buffer.byteLength(next) > budget) continue;
        status = next;
        separator = ', ';
    }
    return status + suffix;
}

export function toFields(sample, decision, at) {
    const { sensor } = sample;
    const covered = isGreenhouse(sample.controller);
    const healthy = [sensor.soilA, sensor.soilB].filter(Number.isFinite);
    const soil = healthy.length ? healthy.reduce((sum, value) => sum + value, 0) / healthy.length : null;
    const measurements = {
        field1: soil, field2: sensor.temperatureC, field3: covered ? sensor.humidityPct : null,
        field4: covered ? sensor.sunPct : null,
        field5: covered ? null : sensor.rainMmH, field7: sensor.tankPct, field8: sensor.flowLpm,
    };
    return {
        created_at: new Date(at).toISOString(),
        status: uploadStatus(sample, decision),
        ...Object.fromEntries(Object.entries(measurements).filter(([, value]) => Number.isFinite(value))),
    };
}

export class ThingSpeakQueue {
    constructor(directory, request = fetch, clock = Date.now) {
        this.directory = directory;
        this.request = request;
        this.clock = clock;
        this.queueFile = join(directory, 'cloud-queue.json');
        this.receiptFile = join(directory, 'cloud-accepted.ndjson');
        const queued = readJson(this.queueFile, []);
        this.queue = Array.isArray(queued)
            ? queued.map(item => ({ ...item, fields: currentFields(item?.fields) }))
            : [];
        this.offline = false;
        this.sending = false;
        this.result = 'pending';
        const receipts = existsSync(this.receiptFile) ? readFileSync(this.receiptFile, 'utf8').trim().split('\n') : [];
        try { this.lastAcceptedAt = JSON.parse(receipts.at(-1)).acceptedAt; } catch { this.lastAcceptedAt = null; }
        this.nextAttemptAt = this.lastAcceptedAt ? this.lastAcceptedAt + writeIntervalMs : 0;
        this.failures = 0;
        this.channelId = null;
    }

    resume() {
        this.nextAttemptAt = Math.max(this.clock(), (this.lastAcceptedAt ?? 0) + writeIntervalMs);
    }

    get status() {
        if (this.offline) return 'simulated-offline';
        if (!loadChannel(this.directory)) return 'disabled';
        return this.result;
    }

    enqueue(fields) {
        const config = loadChannel(this.directory);
        if (!config) return;
        this.queue.push({ channelId: String(config.channelId), fields: currentFields(fields) });
        if (this.queue.length > 300) this.queue.shift();
        saveJson(this.queueFile, this.queue);
    }

    async flush() {
        if (this.sending || this.offline || this.clock() < this.nextAttemptAt) return;
        const config = loadChannel(this.directory);
        if (!config) return;
        this.channelId = String(config.channelId);
        const item = this.queue[0];
        if (!item) return;
        if (item.channelId !== this.channelId) {
            this.queue.shift();
            saveJson(this.queueFile, this.queue);
            return;
        }
        this.sending = true;
        try {
            const response = await this.request(writeUrl, {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
                headers: { 'content-type': 'application/json', THINGSPEAKAPIKEY: config.writeKey },
                body: JSON.stringify(item.fields),
            });
            if (!response.ok) throw new Error('HTTP reject');
            const entry = await response.json();
            if (!Number.isSafeInteger(entry?.entry_id) || entry.entry_id <= 0) throw new Error('Write rejected');
            this.lastAcceptedAt = this.clock();
            appendFileSync(this.receiptFile, `${JSON.stringify({ channelId: this.channelId, entryId: entry.entry_id,
                acceptedAt: this.lastAcceptedAt, fields: item.fields })}\n`);
            this.queue = this.queue.filter(queued => queued !== item);
            saveJson(this.queueFile, this.queue);
            this.failures = 0;
            this.result = 'online';
        } catch {
            this.failures += 1;
            this.result = 'retrying';
        } finally {
            this.nextAttemptAt = this.clock() + writeIntervalMs * 2 ** Math.min(this.failures, 4);
            this.sending = false;
        }
    }
}
