import { isGreenhouse, nutrients, probeNumber } from './protocol.mjs';

// Early warnings give the player time to fertilize. The last column matches
// the growth limits in FSmartFarmBed::Advance, in simulated mg/kg.
const nutrientLimits = [
    ['nitrogenMgKg', 'nitrogen', 15, 5],
    ['phosphorusMgKg', 'phosphorus', 8, 3],
    ['potassiumMgKg', 'potassium', 20, 6],
];

function probeFault(probe) {
    if (probe.fault) return probe.fault;
    // Earlier game builds omitted the flag and sent nulls when disconnected.
    if (nutrients.every(key => probe[key] === null) && probe.moisturePct == null) return 'offline';
    if (Number.isFinite(probe.moisturePct) && (probe.moisturePct < 0 || probe.moisturePct > 100)) return 'drift';
    return '';
}

function areaAlerts(area, add) {
    const { controller, sensor, probes = [], sprinklers = [], decision, thresholds, equipment } = area;
    const warnings = new Set(decision?.warnings);
    const indoor = isGreenhouse(controller);
    const limit = thresholds?.tankMin ?? 12;
    const tank = sensor.tankPct;
    const heat = sensor.temperatureC;
    // New builds send the incident directly. Keep heat/decision detection for older games.
    const detected = area.fireActive ?? (warnings.has('fire_confirmed') || decision?.reason?.startsWith('fire_') ||
        (Number.isFinite(heat) && heat >= (thresholds?.fireTempOn ?? 55)));
    if (detected) {
        const blocked = decision?.reason === 'fire_water_unavailable' ||
            (Number.isFinite(tank) && tank < limit) || equipment?.pump === false || equipment?.irrigation === false;
        add('fire', area.fireSequence ?? 'fire', 'Fire detected', blocked ? 'Check the water supply and pump.' : 'Check the nearby sprinklers.');
    }
    if (Number.isFinite(tank) && tank <= Math.max(20, limit)) {
        const critical = tank <= limit;
        add('water', critical ? 'critical' : 'low', critical ? 'Reservoir critical' : 'Low water reserve',
            `${Number(tank.toFixed(1))}% remaining. ${critical ? 'Refill the tank.' : 'Plan a refill.'}`);
    }
    if (tank === null || warnings.has('tank_sensor_unavailable')) {
        add('fault', 'tank', 'Tank sensor offline', 'Check the water level sensor.');
    }
    if (!indoor && (sensor.rainMmH === null || warnings.has('rain_sensor_unavailable'))) {
        add('fault', 'rain', 'Rain gauge offline', 'Check the rain gauge connection.');
    }
    if (indoor && (sensor.humidityPct === null || heat === null || warnings.has('greenhouse_sensor_fault'))) {
        add('fault', 'climate', 'Climate sensor fault', 'Check the temperature and humidity sensor.');
    }
    if (indoor && (sensor.sunPct === null || warnings.has('light_sensor_unavailable'))) {
        add('fault', 'daylight', 'Daylight sensor offline', 'Check the light reading.');
    }
    const healthy = [];
    for (const probe of probes) {
        const fault = probeFault(probe);
        if (!fault) {
            healthy.push(probe);
            continue;
        }
        const label = 'Probe ' + (probeNumber(probe.id) ?? probe.id);
        const status = fault === 'offline' ? 'offline' : fault === 'drift' ? 'miscalibrated' : 'faulty';
        const text = fault === 'offline' ? 'Reconnect the sensor.' : fault === 'drift' ?
            'The moisture reading is unreliable.' : 'The moisture reading is stuck.';
        add('fault', `${probe.id}-${fault}`, `${label} ${status}`, text, probe.id);
    }
    if (healthy.length === probes.length && ['soil_probe_a_fault', 'soil_probe_b_fault',
        'soil_probes_unavailable', 'soil_probe_disagreement'].some(key => warnings.has(key))) {
        add('fault', 'soil', 'Check soil probes', 'The controller could not verify soil moisture.');
    }
    if (equipment?.pump === false || equipment?.irrigation === false || warnings.has('irrigation_equipment_fault')) {
        add('equipment', 'irrigation', 'Irrigation fault', 'Check the pump and irrigation supply.');
    }
    if (indoor && (equipment?.ventilation === false || warnings.has('ventilation_equipment_fault'))) {
        add('equipment', 'ventilation', 'Ventilation fault', 'Check the fans.');
    }
    if (area.controls?.lighting && (equipment?.lighting === false || warnings.has('lighting_equipment_fault'))) {
        add('equipment', 'lighting', 'Lighting fault', 'Check the lights.');
    }
    if (warnings.has('flow_sensor_unavailable') || sensor.flowLpm === null) {
        add('fault', 'flow', 'Flow meter offline', 'Check the flow meter connection.');
    } else if (warnings.has('flow_missing_while_watering') && area.controls?.irrigation?.on !== false) {
        add('equipment', 'flow', 'No water flow', 'Irrigation is on. Check the pump and valves.');
    }
    for (const head of sprinklers) {
        if (!head.fault) continue;
        const number = /([0-9]+)$/.exec(head.id);
        add('equipment', head.id, number ? `Sprinkler ${Number(number[1])} fault` : 'Sprinkler fault', 'Check the valve.');
    }
    // Use local values even when a healthy area average masks a depleted bed.
    for (const [key, label, low, depleted] of nutrientLimits) {
        const beds = (probes.length ? healthy : [sensor])
            .filter(bed => Number.isFinite(bed[key]) && bed[key] <= low)
            .sort((a, b) => a[key] - b[key]);
        if (!beds.length) continue;
        const worst = beds[0];
        const location = worst.id ? `Bed ${probeNumber(worst.id) ?? worst.id} has ` : '';
        const count = beds.length > 1 ? `${beds.length} beds are low. ` : '';
        const advice = worst[key] < depleted ? 'Too low for growth. Fertilize.' : 'Consider fertilizing.';
        add('nutrient', label, `Low ${label}`, `${location}${worst[key]} mg/kg. ${count}${advice}`, worst.id);
    }
}

// Only active events are returned. The same condition keeps its ID across
// samples so the notification centre can update the reading without buzzing.
export function mobileAlerts(areas) {
    const alerts = [];
    for (const area of areas) {
        if (!area.sensor) continue;
        const { controller, name } = area;
        areaAlerts(area, (kind, key, title, detail, probe = '') => {
            alerts.push({ id: `${controller}:${kind}:${key}`, controller, probe, kind, title, text: `${name} · ${detail}` });
        });
    }
    return alerts.sort((a, b) => Number(b.kind === 'fire') - Number(a.kind === 'fire'));
}
