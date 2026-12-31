export const controllerIds = ['field-east', 'field-west', 'field-barn', 'greenhouse', 'greenhouse-nursery'];
export const isGreenhouse = controller => controller === 'greenhouse' || controller === 'greenhouse-nursery';
// Keep the Unreal IDs stable in saved readings and controller packets.
export const topicPrefix = 'farm';
const areas = new Map([
    ['field-east', 'east-field'], ['field-west', 'west-field'], ['field-barn', 'barn-field'],
    ['greenhouse', 'main-house'], ['greenhouse-nursery', 'nursery'],
]);
const byArea = new Map([...areas].map(([controller, name]) => [name, controller]));
export const areaId = name => byArea.get(name);
export function topicRoot(controller) {
    if (!areas.has(controller)) throw new Error('Unknown farm area');
    return `farm/${areas.get(controller)}`;
}
export const leaseMs = 5000;

const sensorRanges = {
    soilA: [0, 100], soilB: [0, 100], temperatureC: [-40, 150], humidityPct: [0, 100],
    sunPct: [0, 100], rainMmH: [0, 300], tankPct: [0, 100], flowLpm: [0, 1000],
};
export const nutrients = ['nitrogenMgKg', 'phosphorusMgKg', 'potassiumMgKg'];
const crops = ['none', 'lettuce', 'corn', 'tomato'];
const cropStates = ['empty', 'growing', 'stressed', 'ready', 'dead'];
const probeKeys = ['id', ...nutrients, 'crop', 'growthPct', 'healthPct', 'state'];
// A deliberately miscalibrated soil probe can report outside 0–100. Preserve it for
// diagnostics without including that reading in the moisture average.
const probeSensors = { temperatureC: [-40, 150], moisturePct: [-100, 200], humidityPct: [0, 100] };
export function probeNumber(id) {
    const n = Number(/-probe-(\d+)$/.exec(id)?.[1]);
    return n > 0 && n <= 32 ? n : null;
}
const thresholdRanges = {
    soilOn: [0, 100], soilOff: [0, 100], heatOn: [0, 80], humidityOn: [0, 100],
    fireTempOn: [35, 100], tankMin: [0, 100],
};
const equipmentNames = ['pump', 'irrigation', 'ventilation', 'lighting'];
const actuatorNames = ['irrigation', 'ventilation', 'lighting'];

const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const bounded = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const fields = (value, keys, test) => record(value) && keys.every(key => test(value[key], key));
const strings = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;

function validEnvelope(value) {
    return record(value) && value.v === 1 && controllerIds.includes(value.controller)
        && typeof value.run === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.run)
        && Number.isSafeInteger(value.seq) && value.seq > 0;
}

const nutrientValue = value => value === null || bounded(value, 0, 500);
function validProbes(probes) {
    if (!Array.isArray(probes) || probes.length > 32) return false;
    const ids = new Set();
    const numbers = new Set();
    for (const probe of probes) {
        if (!record(probe)) return false;
        if (Object.hasOwn(probe, 'fault') && !['', 'drift', 'offline', 'fault'].includes(probe.fault)) return false;
        if (!fields(probe, nutrients, nutrientValue)
            || !strings(probe.id, 64) || !/^[a-zA-Z0-9_-]+$/.test(probe.id) || ids.has(probe.id)
            || !crops.includes(probe.crop) || !cropStates.includes(probe.state)
            || !bounded(probe.growthPct, 0, 100) || !bounded(probe.healthPct, 0, 100)) return false;
        const number = probeNumber(probe.id);
        if (number && numbers.has(number)) return false;
        if (number) numbers.add(number);
        for (const [key, range] of Object.entries(probeSensors)) {
            if (Object.hasOwn(probe, key) && probe[key] !== null && !bounded(probe[key], ...range)) return false;
        }
        ids.add(probe.id);
    }
    return true;
}

function mobileFields(value) {
    const fields = {};
    if (typeof value.fireActive === 'boolean' && Number.isSafeInteger(value.fireSequence) && value.fireSequence >= 0) {
        fields.fireActive = value.fireActive;
        fields.fireSequence = value.fireSequence;
    }
    function state(item) {
        if (!record(item) || typeof item.on !== 'boolean' || !['auto','run','pause'].includes(item.mode)) return null;
        return { on: item.on, mode: item.mode };
    }
    if (record(value.controls)) {
        fields.controls = {};
        for (const target of actuatorNames) {
            const item = state(value.controls[target]);
            if (item) fields.controls[target] = item;
        }
    }
    if (Array.isArray(value.sprinklers)) {
        fields.sprinklers = value.sprinklers.slice(0, 32).flatMap(item => {
            const control = state(item);
            if (!control || !strings(item.id, 96) || !/^[\w-]+$/.test(item.id) || typeof item.fault !== 'boolean') return [];
            return [{ ...control, id: item.id, fault: item.fault }];
        });
    }
    const ack = value.mobileAck;
    if (record(ack) && strings(ack.id, 36) && typeof ack.ok === 'boolean' && strings(ack.message, 160))
        fields.mobileAck = { id: ack.id, ok: ack.ok, message: ack.message };
    return fields;
}

export function sampleFrom(value) {
    const thresholds = record(value?.thresholds) ? { fireTempOn: 55, ...value.thresholds } : null;
    if (!validEnvelope(value)
        || !fields(value.sensor, Object.keys(sensorRanges), (item, key) => item === null || bounded(item, ...sensorRanges[key]))
        || !nutrients.every(key => !Object.hasOwn(value.sensor, key) || nutrientValue(value.sensor[key]))
        || (Object.hasOwn(value, 'probes') && !validProbes(value.probes))
        || !fields(value.equipment, equipmentNames, item => typeof item === 'boolean')
        || !fields(thresholds, Object.keys(thresholdRanges), (item, key) => bounded(item, ...thresholdRanges[key]))
        || thresholds.soilOn >= thresholds.soilOff) return null;
    const keys = [...Object.keys(sensorRanges), ...nutrients.filter(key => Object.hasOwn(value.sensor, key))];
    return {
        v: 1, controller: value.controller, run: value.run, seq: value.seq,
        sensor: Object.fromEntries(keys.map(key => [key, value.sensor[key]])),
        ...(value.probes && { probes: value.probes.map(probe =>
            Object.fromEntries([...probeKeys, ...Object.keys(probeSensors), 'fault'].filter(key => Object.hasOwn(probe, key))
                .map(key => [key, probe[key]]))) }),
        ...mobileFields(value),
        equipment: Object.fromEntries(equipmentNames.map(key => [key, value.equipment[key]])),
        thresholds: Object.fromEntries(Object.keys(thresholdRanges).map(key => [key, thresholds[key]])),
    };
}

// The ESP32 receives zone means. Keep individual plots on the gateway side
// of the 1024-byte firmware packet limit, including when bridging to UART.
export function controllerPayload({ probes, mobileAck, controls, sprinklers, fireActive, fireSequence, ...sample }) {
    return JSON.stringify(sample);
}

export function decisionFrom(value) {
    if (!validEnvelope(value) || !fields(value.actuators, actuatorNames, item => typeof item === 'boolean')
        || !strings(value.reason, 100) || !Array.isArray(value.warnings) || value.warnings.length > 16
        || !value.warnings.every(item => strings(item, 100))) return null;
    return {
        v: 1, controller: value.controller, run: value.run, seq: value.seq,
        actuators: Object.fromEntries(actuatorNames.map(key => [key, value.actuators[key]])),
        reason: value.reason, warnings: value.warnings,
    };
}

export function statusFrom(value, controller) {
    if (!record(value) || value.v !== 1 || value.controller !== controller || typeof value.online !== 'boolean'
        || !['ready', 'waiting', 'stale', 'offline'].includes(value.state)) return null;
    return value.online && value.state !== 'offline' ? value.state : 'offline';
}
