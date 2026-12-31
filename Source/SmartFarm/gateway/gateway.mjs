import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ThingSpeakQueue, toFields } from './cloud.mjs';
import { areaId, controllerIds, controllerPayload, decisionFrom, isGreenhouse, leaseMs, nutrients,
    probeNumber, sampleFrom, statusFrom, topicPrefix, topicRoot } from './protocol.mjs';

const historyLimit = 360;
const historyIntervalMs = 2000;
const cloudIntervalMs = 16000;
const externalController = 'field-east';
const externalSources = new Map([
    ['browser', 'wokwi-esp32-browser'],
    ['qemu', 'esp32-qemu-serial'],
]);

function newDecisionLane() {
    return { command: null, device: 'offline', source: null, lastSequence: 0, sampleFloor: 0 };
}

function newController(controller) {
    const lanes = new Map();
    if (controller === externalController) {
        for (const [name, source] of externalSources) lanes.set(name, { ...newDecisionLane(), source });
    }
    lanes.set('native', newDecisionLane());
    return {
        sample: null, samples: new Map(), retired: new Set(), sampleAt: 0, historyAt: 0, history: [],
        lanes, selected: null, lastSelectedSequence: 0,
    };
}

function fresh(command, now) {
    return command && command.lane.device === 'ready' && command.decision.seq > command.lane.sampleFloor
        && now - command.sampleAt < leaseMs;
}

export class FarmGateway {
    constructor(client, directory, cloud = new ThingSpeakQueue(directory), clock = Date.now) {
        this.client = client;
        this.directory = directory;
        this.cloud = cloud;
        this.clock = clock;
        this.broker = false;
        this.lastCloudAt = 0;
        this.nextCloudController = 0;
        this.controllers = new Map(controllerIds.map(controller => [controller, newController(controller)]));
        client.on('connect', () => this.onConnect());
        client.on('close', () => this.onDisconnect());
        client.on('offline', () => this.onDisconnect());
        client.on('error', () => this.onDisconnect());
        client.on('message', (topic, payload, packet) => this.onMessage(topic, payload, packet));
    }

    onConnect() {
        const roots = [`${topicPrefix}/+`, ...[...externalSources.keys()].map(name => `${topicRoot(externalController)}/${name}`)];
        const topics = roots.flatMap(root => [`${root}/decision`, `${root}/status`]);
        this.client.subscribe(topics, { qos: 1 }, (error, grants) => {
            this.broker = !error && grants?.length === topics.length && grants.every(grant => grant.qos < 128);
        });
    }

    onDisconnect() {
        this.broker = false;
        for (const state of this.controllers.values()) {
            for (const lane of state.lanes.values()) {
                Object.assign(lane, { command: null, device: 'offline', sampleFloor: state.sample?.seq ?? 0 });
            }
            state.selected = null;
            state.samples.clear();
            state.pending = null;
        }
    }

    onMessage(topic, payload, packet) {
        const parts = topic.split('/');
        if (parts[0] !== topicPrefix || payload.length > 8192) return;
        const controller = areaId(parts[1]);
        const name = parts.length === 3 ? 'native' : parts.length === 4 && externalSources.has(parts[2]) ? parts[2] : null;
        const category = parts.at(-1);
        const state = this.controllers.get(controller);
        const lane = state?.lanes.get(name);
        if (!lane) return;
        let value;
        try { value = JSON.parse(payload); } catch { return; }

        if (category === 'status') {
            const device = statusFrom(value, controller);
            if (!device) return;
            lane.device = device;
            if (name === 'native') {
                lane.source = ['native-esp32-core', 'wokwi-esp32-serial', 'wokwi-esp32-wifi'].includes(value.source)
                    ? value.source : null;
            }
            if (device !== 'ready') {
                lane.command = null;
                if (state.selected?.lane === lane) state.selected = null;
            }
            if (device === 'stale' || device === 'offline') lane.sampleFloor = state.sample?.seq ?? 0;
            return;
        }

        if (category !== 'decision' || packet?.retain || !this.broker) return;
        const decision = decisionFrom(value);
        const now = this.clock();
        const { sampleAt, water } = (decision && state.samples.get(decision.seq)) || {};
        if (!decision || decision.controller !== controller || decision.run !== state.sample?.run
            || decision.seq <= Math.max(lane.lastSequence, lane.sampleFloor) || sampleAt === undefined
            || now - sampleAt >= leaseMs || lane.device === 'offline') return;
        // A flow may veto a request, but cannot force a sprinkler past the ESP32's interlocks.
        if (decision.actuators.irrigation && water === 'stop') {
            decision.actuators.irrigation = false;
            decision.reason = 'irrigation_blocked';
        } else if (water === 'heat' && decision.actuators.irrigation && decision.reason === 'dry_soil') {
            decision.reason = 'heat_irrigation';
        }
        lane.command = { decision, sampleAt, lane, source: lane.source };
        lane.lastSequence = decision.seq;
        lane.device = 'ready';
    }

    acceptSample(value, send, water) {
        const sample = sampleFrom(value);
        if (!sample) return [400, { error: 'invalid-sample' }];
        const state = this.controllers.get(sample.controller);
        const now = this.clock();
        if (state.sample && sample.run !== state.sample.run) {
            if (state.retired.has(sample.run)) return [409, { error: 'retired-run' }];
            if (sample.seq !== 1 && now - state.sampleAt < leaseMs) return [409, { error: 'active-run' }];
            state.retired.add(state.sample.run);
            if (state.retired.size > 32) state.retired.delete(state.retired.values().next().value);
            state.selected = null;
            state.lastSelectedSequence = 0;
            for (const lane of state.lanes.values()) {
                Object.assign(lane, { command: null, lastSequence: 0, sampleFloor: 0 });
            }
            state.samples.clear();
        } else if (state.sample && sample.seq <= state.sample.seq) {
            return [409, { error: 'sample-out-of-order' }];
        }

        state.sample = sample;
        state.sampleAt = now;
        // Observe every accepted packet once, independent of open dashboard tabs.
        this.observeProbes?.(sample, now);
        this.mobile?.observe(sample, now);
        if (this.broker) {
            state.samples.set(sample.seq, { sampleAt: now, water });
            while (state.samples.size > 12) state.samples.delete(state.samples.keys().next().value);
            const root = topicRoot(sample.controller);
            // A hot bed starts a few points earlier. The ESP32 still enforces its
            // stop threshold, rain, equipment, fault and reservoir protections.
            const t = sample.thresholds;
            const payload = controllerPayload(water === 'heat' ? {
                ...sample, thresholds: { ...t, soilOn: Math.max(t.soilOn, t.soilOff - 2) },
            } : sample);
            if (send) {
                send({ topic: root + '/sample', payload, qos: 1 });
                state.pending = new Map();
                if (state.means?.run !== sample.run) state.means = { run: sample.run, byMetric: new Map() };
                for (const probe of sample.probes ?? []) {
                    const point = probeNumber(probe.id);
                    if (!point) continue;
                    const emit = (type, value) => send({ topic: `${root}/${point}/${type}`,
                        payload: { run: sample.run, seq: sample.seq, value: value ?? null }, qos: 0 });
                    emit('temp', probe.temperatureC);
                    emit('moisture', probe.moisturePct);
                    if (isGreenhouse(sample.controller)) emit('humidity', probe.humidityPct);
                    emit('npk', nutrients.map(key => probe[key]));
                }
            } else {
                // Earlier saved, user-edited gateway flows still call route('samples') directly.
                this.client.publish(root + '/sample', payload, { qos: 1 }, error => {
                    if (error && state.sample?.run === sample.run) state.samples.delete(sample.seq);
                });
            }
        }
        return [202, { accepted: true, broker: this.broker ? 'online' : 'offline' }];
    }

    // The HTTP response and MQTT packets leave through different Node-RED ports.
    routeIrrigation(msg) {
        const packets = [];
        const [status, body] = this.acceptSample(msg.payload, packet => packets.push(packet), msg.water);
        msg.statusCode = status;
        msg.payload = body;
        msg.headers = { 'cache-control': 'no-store', 'content-type': 'application/json' };
        return [msg, packets];
    }

    // Called by the MQTT In wildcard nodes. Only assemble readings for one
    // accepted sample. A duplicate cannot count twice or revive a prior run.
    collectReading(topic, packet) {
        const [prefix, area, point, metric, extra] = topic.split('/');
        const state = this.controllers.get(areaId(area));
        const sample = state?.sample;
        if (prefix !== 'farm' || extra !== undefined || !state?.pending || !packet ||
            sample.run !== packet.run || sample.seq !== packet.seq || this.clock() - state.sampleAt >= leaseMs ||
            !['temp', 'moisture', 'humidity', 'npk'].includes(metric)) return;
        const expected = sample.probes?.map(p => probeNumber(p.id)).filter(Boolean);
        if (!expected?.includes(Number(point))) return;
        const readings = state.pending.get(metric) ?? new Map();
        if (readings.has(Number(point))) return;
        const value = packet.value;
        if (metric === 'npk' ? !Array.isArray(value) || value.length !== 3 ||
            value.some(v => v !== null && (!Number.isFinite(v) || v < 0 || v > 500)) :
            value !== null && !Number.isFinite(value)) return;
        readings.set(Number(point), value);
        state.pending.set(metric, readings);
        if (readings.size !== expected.length) return;

        const mean = values => {
            const valid = values.filter(Number.isFinite);
            return valid.length ? Math.round(valid.reduce((a, b) => a + b, 0) * 10 / valid.length) / 10 : null;
        };
        const values = [...readings.values()];
        let result;
        if (metric === 'npk') {
            result = Object.fromEntries(nutrients.map((key, i) => [key, mean(values.map(v => v[i]))]));
        } else if (metric === 'moisture') {
            // Keep raw values on the per-probe topics for diagnosis. A flagged
            // sensor can send a plausible percentage, especially when stuck.
            const excluded = new Set(sample.probes.filter(p => p.fault).map(p => probeNumber(p.id)));
            const group = parity => mean([...readings].filter(([n, v]) =>
                n % 2 === parity && !excluded.has(n) && v >= 0 && v <= 100).map(([, v]) => v));
            result = { soilA: group(1), soilB: group(0) };
        } else {
            result = { [metric === 'temp' ? 'temperatureC' : 'humidityPct']: mean(values) };
        }
        state.means.byMetric.set(metric, { at: state.sampleAt, result });
        return { topic: `farm/${area}/mean/${metric}`, payload: result };
    }

    displaySample(state) {
        const { sample, means } = state;
        if (!sample || !means || !sample.probes?.length || means.run !== sample.run) return sample;
        // Do not show a controller's peak temperature as a probe average while the
        // first batch is in transit, or after a subscription stops delivering.
        const sensor = { ...sample.sensor, temperatureC: null, soilA: null, soilB: null,
            humidityPct: null, nitrogenMgKg: null, phosphorusMgKg: null, potassiumMgKg: null };
        for (const { at, result } of means.byMetric.values()) {
            if (state.sampleAt - at < leaseMs) Object.assign(sensor, result);
        }
        return { ...sample, sensor };
    }

    selectCommand(state, now) {
        if (!this.broker) return null;
        const preferred = [...state.lanes.values()].find(lane => fresh(lane.command, now))?.command;
        // Unreal applies a sequence only once. Hold the last valid command until the preferred lane can advance it.
        if (preferred && preferred.decision.seq > state.lastSelectedSequence) {
            state.selected = preferred;
            state.lastSelectedSequence = preferred.decision.seq;
        }
        if (!fresh(state.selected, now)) state.selected = null;
        return state.selected;
    }

    health(controllers = false) {
        const result = {
            gateway: 'online', broker: this.broker ? 'online' : 'offline', cloud: this.cloud.status,
            cloudQueueLength: this.cloud.queue.length, cloudLastAcceptedAt: this.cloud.lastAcceptedAt,
        };
        if (controllers) {
            const now = this.clock();
            const command = this.mobile?.currentCommand();
            if (command) result.mobileCommand = command;
            result.controllers = Object.fromEntries([...this.controllers].map(([id, state]) => {
                const command = this.selectCommand(state, now);
                const offline = !this.broker || [...state.lanes.values()].every(lane => lane.device === 'offline');
                return [id, { sample: state.sample, decision: command?.decision ?? null,
                    status: command ? 'online' : (offline ? 'offline' : 'stale'),
                    source: command?.source ?? null, updatedAt: state.sampleAt }];
            }));
        }
        return result;
    }

    async tick() {
        const now = this.clock();
        const lines = [];
        for (const state of this.controllers.values()) {
            const command = this.selectCommand(state, now);
            if (!state.sample || state.sampleAt <= state.historyAt || now - state.historyAt < historyIntervalMs) continue;
            if (state.pending && state.sample.probes?.length && now - state.sampleAt < 200 &&
                [...state.means.byMetric.values()].filter(m => m.at === state.sampleAt).length <
                    (isGreenhouse(state.sample.controller) ? 4 : 3)) continue;
            state.historyAt = now;
            const reading = { at: state.sampleAt, sample: this.displaySample(state), decision: command?.decision ?? null };
            state.history.push(reading);
            if (state.history.length > historyLimit) state.history.shift();
            lines.push(JSON.stringify(reading));
        }
        if (lines.length) {
            const day = new Date(now).toISOString().slice(0, 10);
            await appendFile(join(this.directory, 'history', `${day}.ndjson`), `${lines.join('\n')}\n`);
        }

        if (now - this.lastCloudAt >= cloudIntervalMs) {
            for (let n = 0; n < controllerIds.length; n += 1) {
                const id = controllerIds[this.nextCloudController];
                this.nextCloudController = (this.nextCloudController + 1) % controllerIds.length;
                const state = this.controllers.get(id);
                if (!state.sample || now - state.sampleAt >= leaseMs) continue;
                // Unreal registers the beds after its first map sample. Give the
                // next sample a chance to supply NPK without delaying control.
                if (state.sample.seq === 1 && !state.sample.probes?.length &&
                    !nutrients.some(key => Number.isFinite(state.sample.sensor[key])) &&
                    now - state.sampleAt < 2500) continue;
                this.cloud.enqueue(toFields(state.sample, this.selectCommand(state, now)?.decision ?? null, state.sampleAt));
                this.lastCloudAt = now;
                break;
            }
        }
        void this.cloud.flush();
    }

    async route(action, msg) {
        const query = msg.req.query;
        let result;
        switch (action) {
        case 'samples': result = this.acceptSample(msg.payload); break;
        case 'health': result = [200, this.health()]; break;
        case 'state': result = [200, this.health(true)]; break;
        case 'history': {
            const state = this.controllers.get(query.controller);
            const limit = Number(query.limit ?? 60);
            result = state && Number.isInteger(limit) && limit >= 1 && limit <= historyLimit
                ? [200, { controller: query.controller, readings: state.history.slice(-limit) }]
                : [400, { error: 'invalid-controller-or-limit' }];
            break;
        }
        case 'cloud': {
            if (typeof msg.payload?.offline !== 'boolean') {
                result = [400, { error: 'invalid-outage-state' }];
                break;
            }
            this.cloud.offline = msg.payload.offline;
            if (!this.cloud.offline) this.cloud.resume();
            result = [200, this.health()];
            break;
        }
        default: result = [404, { error: 'unknown-route' }];
        }
        [msg.statusCode, msg.payload] = result;
        msg.headers = { 'cache-control': 'no-store', 'content-type': 'application/json' };
        return msg;
    }

    async prepare() {
        await mkdir(join(this.directory, 'history'), { recursive: true });
    }

    async setChannel(value) {
        const { channelId, writeKey, readKey } = value ?? {};
        if (typeof channelId !== 'string' || !/^\d{1,14}$/.test(channelId)
            || typeof writeKey !== 'string' || !/^[a-z0-9]{16}$/i.test(writeKey)
            || typeof readKey !== 'string' || !/^[a-z0-9]{16}$/i.test(readKey)) return false;
        await writeFile(join(this.directory, 'thingspeak.local.json'), JSON.stringify({ channelId, writeKey, readKey }), { mode: 0o600 });
        this.cloud.resume();
        this.lastCloudAt = 0;
        return true;
    }
}
