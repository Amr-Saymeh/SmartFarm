import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { controllerIds, isGreenhouse, leaseMs, probeNumber, sampleFrom } from './protocol.mjs';

export const dashboardPath = '/farm-dashboard';
const pointLimit = 60;
const fieldNames = { 'field-east': 'East field', 'field-west': 'West field', 'field-barn': 'Barn field',
    greenhouse: 'Main house', 'greenhouse-nursery': 'Nursery' };
const chartKeys = ['soil', 'temp', 'tank', 'flow', 'rain', 'humidity', 'sun', 'npk'];
const historyTailBytes = 1024 * 1024;
const sourceNames = {
    'wokwi-esp32-browser': 'Wokwi ESP32',
    'esp32-qemu-serial': 'Local ESP32',
    'native-esp32-core': 'Local controller',
};
const nutrientSeries = { Nitrogen: 'nitrogenMgKg', Phosphorus: 'phosphorusMgKg', Potassium: 'potassiumMgKg' };
const metricDetails = {
    soilA: { label: 'Soil probe A', unit: '%', min: 0, max: 100 },
    soilB: { label: 'Soil probe B', unit: '%', min: 0, max: 100 },
    temperatureC: { label: 'Temperature', unit: '°C', min: -15, max: 65 },
    humidityPct: { label: 'Humidity', unit: '%', min: 0, max: 100 },
    sunPct: { label: 'Daylight', unit: '%', min: 0, max: 100 },
    rainMmH: { label: 'Local rainfall', unit: 'mm/h', min: 0, max: 50 },
    tankPct: { label: 'Reservoir', unit: '%', min: 0, max: 100 },
    flowLpm: { label: 'Water flow', unit: 'L/min', min: 0, max: 120 },
};

export function dashboardMetrics(controller) {
    const ambient = isGreenhouse(controller) ? ['humidityPct', 'sunPct'] : ['rainMmH'];
    return ['soilA', 'soilB', 'temperatureC', ...ambient,
        'tankPct', 'flowLpm'];
}

export function dashboardTrends(controller) {
    return [
        { 'Probe A': 'soilA', 'Probe B': 'soilB' },
        { Temperature: 'temperatureC' },
        isGreenhouse(controller) ? { Humidity: 'humidityPct' } : { Rainfall: 'rainMmH' },
        { Reservoir: 'tankPct' },
        { 'Water flow': 'flowLpm' },
        ...(isGreenhouse(controller) ? [{ Daylight: 'sunPct' }] : []),
    ];
}

const controllerStatus = {
    offline: 'Controller offline',
    stale: 'Controller awaiting a fresh decision',
    online: 'Controller online',
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' });

async function readHistoryTail(path) {
    const handle = await open(path, 'r');
    try {
        const size = (await handle.stat()).size;
        const bytes = Buffer.alloc(Math.min(size, historyTailBytes));
        const start = size - bytes.length;
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
        const lines = bytes.toString('utf8', 0, bytesRead).split('\n');
        if (start > 0) lines.shift();
        return lines;
    } finally {
        await handle.close();
    }
}

async function loadHistory(directory, now) {
    const history = new Map(controllerIds.map(id => [id, []]));
    const folder = join(directory, 'history');
    const days = (await readdir(folder)).filter(name => /^\d{4}-\d{2}-\d{2}\.ndjson$/.test(name))
        .sort().slice(-2);
    for (const day of days) {
        for (const line of await readHistoryTail(join(folder, day))) {
            if (!line.trim()) continue;
            let entry;
            try { entry = JSON.parse(line); } catch { continue; }
            if (!Number.isSafeInteger(entry?.at) || entry.at <= 0 || entry.at > now) continue;
            const sample = sampleFrom(entry.sample);
            if (!sample) continue;
            const rows = history.get(sample.controller);
            rows.push({ at: entry.at, sample });
            if (rows.length > pointLimit) rows.shift();
        }
    }
    return history;
}

function humanize(value) {
    if (typeof value !== 'string') return '—';
    const words = value.replaceAll('_', ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
}

function trend(rows, series) {
    return rows.flatMap(({ at, sample }) => Object.entries(series).map(([name, key]) => ({
        at, name, value: Number.isFinite(sample.sensor[key]) ? sample.sensor[key] : null,
    })));
}

function gauge(key, value) {
    const { label, unit, min, max } = metricDetails[key];
    const fraction = value === null ? 0 : Math.min(1, Math.max(0, (value - min) / (max - min)));
    return { key, value, label, unit, fraction };
}

const displayNutrient = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : '—';
const percent = value => Number.isFinite(value) ? displayNutrient(value) + '%' : '—';
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium', hourCycle: 'h23' });
const number = probe => String(probeNumber(probe.id) ?? probe.id).padStart(2, '0');

// A flagged or out-of-range value is excluded immediately. Confirmation here
// describes persistence, never a reason to delay a controller interlock.
function probeIssue(probe) {
    if (probe.fault === 'drift') return 'Drift';
    if (probe.fault === 'fault') return 'Stuck';
    if (probe.fault === 'offline' || probe.moisturePct === null) return 'Offline';
    if (probe.moisturePct < 0 || probe.moisturePct > 100) return 'Range';
    return '';
}

function recordChecks(checks, sample, at) {
    let state = checks.get(sample.controller);
    if (state?.run !== sample.run) {
        state = { run: sample.run, cases: new Map(), events: [], points: [] };
        checks.set(sample.controller, state);
    }
    if (sample.seq <= state.seq) return state;
    const adjacent = sample.seq === state.seq + 1 && at - state.at < leaseMs;
    state.at = at;
    state.seq = sample.seq;
    const probes = (sample.probes ?? []).filter(p => p.fault || Object.hasOwn(p, 'moisturePct'));
    const mean = values => values.length ? Math.round(values.reduce((sum, v) => sum + v, 0) * 10 / values.length) / 10 : null;
    const raw = mean(probes.map(p => p.moisturePct).filter(Number.isFinite));
    const accepted = mean(probes.filter(p => !probeIssue(p)).map(p => p.moisturePct).filter(Number.isFinite));
    const lastPoint = state.points.at(-1);
    state.points.push({ at, raw, accepted });
    if (state.points.length > pointLimit) state.points.shift();
    const active = new Map();
    for (const probe of probes) {
        const previous = state.cases.get(probe.id);
        const fault = probeIssue(probe);
        if (!fault && !previous) continue;
        const phase = !fault ? 'Recovered' : adjacent && previous?.fault === fault ? 'Confirmed' : 'Suspect';
        // Keep the last unflagged sample alongside detection. A plausible
        // error may already have biased this value, so don't label it healthy.
        const before = state.lastReadings?.get(probe.id);
        if (fault && !previous && adjacent && Number.isFinite(before)) {
            state.events.unshift({ time: clock.format(lastPoint.at), probe: number(probe),
                phase: 'Before', fault: '', reading: percent(before),
                raw: percent(lastPoint.raw), accepted: percent(lastPoint.accepted) });
        }
        const event = { time: clock.format(at), probe: number(probe), phase,
            fault: fault || previous.fault, reading: percent(probe.moisturePct), raw: percent(raw), accepted: percent(accepted) };
        if (fault) active.set(probe.id, event);
        if (previous?.fault !== fault || previous?.phase !== phase) state.events.unshift(event);
    }
    state.events.length = Math.min(state.events.length, 12);
    state.lastReadings = new Map(probes.map(p => [p.id, p.moisturePct]));
    state.cases = active;
    const focus = [...active.values()].find(event => event.phase === 'Suspect') ?? active.values().next().value;
    const summary = focus
        ? `Probe ${focus.probe} · ${focus.reading} · ${focus.fault} · ${focus.phase}${active.size > 1 ? ' (+' + (active.size - 1) + ')' : ''}`
        : probes.length ? `${probes.length} probes reporting` : 'Waiting for probe readings';
    state.summary = probes.length ? summary + `    |    Raw mean ${percent(raw)}   ·   Accepted ${percent(accepted)}` : summary;
    return state;
}

function probeRow(probe, checks) {
    const planted = probe.crop !== 'none';
    return {
        id: probe.id,
        point: number(probe),
        quality: checks?.cases.get(probe.id)?.phase ?? (probeIssue(probe) || (Number.isFinite(probe.moisturePct) ? 'OK' : '—')),
        temperature: displayNutrient(probe.temperatureC),
        moisture: displayNutrient(probe.moisturePct),
        humidity: displayNutrient(probe.humidityPct),
        crop: planted ? humanize(probe.crop) : '—',
        state: humanize(probe.state),
        growth: planted ? Math.round(probe.growthPct) + '%' : '—',
        health: planted ? Math.round(probe.healthPct) + '%' : '—',
        nitrogen: displayNutrient(probe.nitrogenMgKg),
        phosphorus: displayNutrient(probe.phosphorusMgKg),
        potassium: displayNutrient(probe.potassiumMgKg),
    };
}

export async function createFarmDashboard(farm) {
    const savedHistory = await loadHistory(farm.directory, farm.clock());
    const checks = new Map();
    farm.observeProbes = (sample, at) => recordChecks(checks, sample, at);
    return {
        snapshot(areas = controllerIds) {
            const health = farm.health(true);
            const now = farm.clock();
            return Object.fromEntries(areas.map(controller => {
                const zone = health.controllers[controller];
                const recorded = farm.controllers.get(controller).history;
                const rows = [...savedHistory.get(controller), ...recorded.slice(-pointLimit)].slice(-pointLimit);
                const latest = zone.sample ? {
                    sample: farm.displaySample?.(farm.controllers.get(controller)) ?? zone.sample, at: zone.updatedAt,
                } : rows.at(-1);
                const fresh = zone.sample && health.broker === 'online' && now - zone.updatedAt < leaseMs;
                const reading = latest ? (fresh ? 'Live reading' : 'Last recorded reading') : 'Waiting for farm telemetry';
                const source = zone.source ? sourceNames[zone.source] ?? 'Connected controller' : null;
                const decision = zone.decision;
                const check = zone.sample && recordChecks(checks, zone.sample, zone.updatedAt);
                const actuatorNames = isGreenhouse(controller)
                    ? { irrigation: 'Irrigation', ventilation: 'Ventilation', lighting: 'Grow lights' }
                    : { irrigation: 'Irrigation', lighting: 'Field lights' };
                return [controller, {
                    controller, reading, at: latest?.at ?? null, broker: health.broker, status: zone.status, source,
                    reason: decision ? humanize(decision.reason) : null,
                    warnings: decision ? decision.warnings.map(humanize) : [],
                    actuators: Object.entries(actuatorNames).map(([key, label]) => ({
                        label, active: decision?.actuators[key] ?? null,
                    })),
                    metrics: dashboardMetrics(controller).map(key => gauge(key, latest?.sample.sensor[key] ?? null)),
                    series: dashboardTrends(controller).map(series => trend(rows, series)),
                    nutrients: Object.entries(nutrientSeries).map(([label, key]) => ({
                        label, key, value: latest?.sample.sensor[key] ?? null,
                    })),
                    nutrientTrend: trend(rows, nutrientSeries),
                    probes: (latest?.sample.probes ?? []).map(probe => probeRow(probe, check)),
                    check: {
                        summary: check ? (fresh ? '' : 'Last sample · ') + check.summary : 'Waiting for live sensor checks',
                        events: check?.events ?? [],
                        series: (check?.points ?? []).flatMap(({ at, raw, accepted }) => [
                            { at, name: 'Raw', value: raw }, { at, name: 'Accepted', value: accepted },
                        ]),
                        seq: check?.seq, run: check?.run,
                    },
                    historyVersion: rows.at(-1)?.at ?? 0,
                }];
            }));
        },
        // The node's context keeps just the selection and refresh markers for each
        // connection. Observing a different area must never change another screen.
        view(msg, viewers, diagnostics = false) {
            const socket = msg._client?.socketId;
            const page = msg.topic === '$pageview';
            const area = page ? msg.payload?.query?.area : msg.payload;
            if (socket) {
                if (area === 'lost' || msg.topic === '$pageleave') {
                    delete viewers[socket];
                    return;
                }
                if (area !== 'connect' && !page && !controllerIds.includes(area)) return;
                viewers[socket] = { id: controllerIds.includes(area) ? area : 'field-east' };
            } else if (!Number.isFinite(msg.payload)) return;
            const sockets = socket ? [socket] : Object.keys(viewers);
            if (!sockets.length) return;
            const zones = this.snapshot([...new Set(sockets.map(key => viewers[key].id))]);
            const ports = Array.from({ length: diagnostics ? 9 : 7 }, () => []);
            for (const key of sockets) {
                const target = viewers[key];
                const zone = zones[target.id];
                const send = (index, payload) => ports[index].push({ _client: { socketId: key }, payload });
                const first = target.version === undefined;
                if (first) send(0, target.id);
                const values = Object.fromEntries([...zone.metrics, ...zone.nutrients].map(({ key, value }) =>
                    [key, Number.isFinite(value) ? Math.round(value * 100) / 100 : null]));
                send(1, values);
                send(2, { ...values, probes: zone.probes });
                // Chart positions stay fixed. Inapplicable series must be cleared
                // when a viewer goes between an outdoor field and a greenhouse.
                const [soil, temp, weather, tank, flow, sun] = zone.series;
                const indoor = isGreenhouse(target.id);
                const series = [soil, temp, tank, flow, indoor ? null : weather,
                    indoor ? weather : null, sun, zone.nutrientTrend];
                if (target.version !== zone.historyVersion) {
                    send(3, series.map(points => points ?? []));
                    target.version = zone.historyVersion;
                }
                const [time, source, actuators, reason, warnings, missing] =
                    this.nativeMessages(zone, zone.historyVersion).map(item => item?.payload);
                const alerts = zone.warnings.length ? warnings.replace(/Soil probe ([ab])\b/gi,
                    (_, id) => 'Soil probe ' + id.toUpperCase()) : '';
                const unavailable = missing === 'All readings available' ? [] :
                    missing.split(', ').filter(label => !alerts.includes(label + ' fault'));
                send(4, {
                    status: diagnostics ? [time, source.replace('Controller online · ', '')].join(' · ')
                        : [fieldNames[target.id], time, source].join(' · '),
                    activity: actuators,
                    issues: zone.at === null ? 'Choose Enter farm in the simulation to start receiving readings.'
                        : [reason, alerts, unavailable.length ? 'Missing ' + unavailable.join(', ') : ''].filter(Boolean).join(' · '),
                    noReading: 'Unavailable',
                    checks: zone.check.summary,
                });
                const widgets = { show: [], hide: [] };
                function visible(id, enabled) { widgets[enabled ? 'show' : 'hide'].push('farm-dash-' + id); }
                for (const metric of [...Object.keys(metricDetails), ...Object.values(nutrientSeries)]) {
                    visible('value-' + metric, Number.isFinite(values[metric]));
                }
                chartKeys.forEach((id, i) => visible('line-' + id, Boolean(series[i])));
                if (diagnostics) {
                    // Keep the two soil slots fixed even if a whole group loses signal.
                    visible('no-soilA', !Number.isFinite(values.soilA));
                    visible('no-soilB', !Number.isFinite(values.soilB));
                    const incidents = !!zone.check.events.length;
                    visible('events', incidents);
                    visible('comparison', incidents);
                    if (first || target.seq !== zone.check.seq || target.run !== zone.check.run) {
                        send(7, incidents ? zone.check.series : []);
                        send(8, zone.check.events.map(event => ({
                            ...event, signal: event.fault ? event.probe + ' · ' + event.fault : event.probe,
                            means: event.raw + ' → ' + event.accepted,
                        })));
                        target.seq = zone.check.seq;
                        target.run = zone.check.run;
                    }
                }
                const waiting = zone.at === null;
                const mask = waiting + ':' + widgets.hide.join(',');
                if (target.mask !== mask) {
                    const visibility = { widgets };
                    if (diagnostics) {
                        // Avoid empty panels while a new area waits for its first sample.
                        visibility.groups = { [waiting ? 'hide' : 'show']:
                            ['meters', 'climate', 'checks', 'beds', 'history'].map(id => 'farm-dash-section-' + id) };
                    }
                    send(5, visibility);
                    target.mask = mask;
                }
                send(6, { area: target.id, readings: values, actuators: zone.actuators, crops: zone.probes });
            }
            return ports;
        },
        messages(zone, previousHistoryVersion) {
            const { metrics, series, ...state } = zone;
            return [
                { payload: { ...state, metrics } },
                ...series.map(points => state.historyVersion === previousHistoryVersion ? null : ({
                    action: 'replace', payload: points,
                })),
            ];
        },
        nativeMessages(zone, previousHistoryVersion) {
            const timestamp = zone.at === null ? zone.reading : `${zone.reading} · ${dateFormat.format(zone.at)}`;
            const missing = [...zone.metrics, ...zone.nutrients].filter(metric => !Number.isFinite(metric.value)).map(metric => metric.label);
            const equipment = zone.actuators.map(({ label, active }) => `${label} ${active === null ? '—' : active ? 'On' : 'Off'}`);
            const status = [
                timestamp,
                [controllerStatus[zone.status], zone.source, zone.broker === 'offline' ? 'MQTT offline' : null].filter(Boolean).join(' · '),
                equipment.join(' · '),
                zone.reason ?? 'Awaiting controller decision',
                zone.warnings.join(' · ') || (zone.reason ? 'No active warnings' : '—'),
                missing.length ? missing.join(', ') : 'All readings available',
            ];
            return [
                ...status.map(payload => ({ payload })),
                ...zone.metrics.map(({ key, value }) => ({
                    topic: key, payload: Number.isFinite(value) ? Math.round(value * 100) / 100 : null,
                })),
                ...zone.series.map(points => zone.historyVersion === previousHistoryVersion ? null : ({
                    action: 'replace', payload: points,
                })),
            ];
        },
        // A separate branch keeps the output ports of existing zone flows stable.
        nutrientMessages(zone, previousHistoryVersion) {
            return [
                ...zone.nutrients.map(({ key, value }) => ({
                    topic: key, payload: Number.isFinite(value) ? displayNutrient(value) : null,
                })),
                { action: 'replace', payload: zone.probes },
                zone.historyVersion === previousHistoryVersion ? null : {
                    action: 'replace', payload: zone.nutrientTrend,
                },
            ];
        },
    };
}
