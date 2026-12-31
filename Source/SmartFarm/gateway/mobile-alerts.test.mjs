import assert from 'node:assert/strict';
import test from 'node:test';
import { mobileAlerts } from './mobile-alerts.mjs';

const field = {
    controller: 'field-east', name: 'East field',
    sensor: { temperatureC: 22, tankPct: 82, humidityPct: null, rainMmH: 0, flowLpm: 0 },
};
const house = {
    controller: 'greenhouse', name: 'Main house',
    sensor: { ...field.sensor, rainMmH: null, humidityPct: 65 },
};
const bed = { id: 'field-east-probe-01', nitrogenMgKg: 58, phosphorusMgKg: 32, potassiumMgKg: 84 };
const read = sensor => mobileAlerts([{ ...field, sensor: { ...field.sensor, ...sensor } }]);

test('unavailable areas and inapplicable sensors produce no alarms', () => {
    assert.deepEqual(mobileAlerts([field, house, { ...field, sensor: null }]), []);
    assert.deepEqual(read({ nitrogenMgKg: null, phosphorusMgKg: null, potassiumMgKg: null }), []);
    assert.equal(read({ rainMmH: null })[0].title, 'Rain gauge offline');
    assert.equal(read({ tankPct: null })[0].kind, 'fault');
});

test('reservoir warnings escalate once at the controller minimum and clear on refill', () => {
    const low = read({ tankPct: 20 })[0];
    const critical = read({ tankPct: 12 })[0];
    assert.equal(low.id, read({ tankPct: 15 })[0].id);
    assert.notEqual(critical.id, low.id);
    assert.equal(critical.id, read({ tankPct: 0 })[0].id);
    assert.match(critical.text, /12%/);
    assert.deepEqual(read({ tankPct: 21 }), []);
});

test('a depleted bed cannot hide behind the average, and each nutrient gets one alert per area', () => {
    const probes = [{ ...bed, potassiumMgKg: 19 }, { ...bed, id: 'field-east-probe-02', potassiumMgKg: 5.5 }];
    const [alert, ...others] = mobileAlerts([{ ...field, sensor: { ...field.sensor, potassiumMgKg: 42 }, probes }]);
    assert.deepEqual(others, []);
    assert.equal(alert.probe, probes[1].id);
    assert.equal(alert.title, 'Low potassium');
    assert.match(alert.text, /Bed 2 has 5.5 mg\/kg. 2 beds are low. Too low for growth/);
    assert.equal(read({ potassiumMgKg: 20 })[0].id, alert.id);
    assert.deepEqual(read({ nitrogenMgKg: 15, phosphorusMgKg: 8, potassiumMgKg: 20.1 }).map(a => a.title),
        ['Low nitrogen', 'Low phosphorus']);
    assert.deepEqual(mobileAlerts([{ ...field, probes: [bed] }]), []);
});

test('in-range simulated drift, stuck probes, missing readings and legacy disconnects remain identifiable', () => {
    for (const problem of [{ fault: 'drift', moisturePct: 40 }, { fault: 'offline' }, { fault: 'fault' },
        { moisturePct: 105 }, { nitrogenMgKg: null, phosphorusMgKg: null, potassiumMgKg: null }]) {
        const probe = { ...bed, potassiumMgKg: 0, ...problem };
        const alerts = mobileAlerts([{ ...field, probes: [probe], decision: { warnings: ['soil_probe_disagreement'] } }]);
        assert.equal(alerts.length, 1);
        assert.equal(alerts[0].kind, 'fault');
        assert.equal(alerts[0].probe, bed.id);
        assert.match(alerts[0].title, /Probe 1/);
    }
});

test('fire is first, and separate valve and climate faults retain the affected area', () => {
    const alarms = mobileAlerts([
        { ...field, sprinklers: [{ id: 'field-east-sprinkler-03', fault: true }] },
        { ...house, decision: { reason: 'fire_water_unavailable', warnings: ['fire_confirmed', 'greenhouse_sensor_fault'] } },
    ]);
    assert.deepEqual(alarms.map(a => a.kind), ['fire', 'equipment', 'fault']);
    assert.equal(alarms[0].controller, 'greenhouse');
    assert.match(alarms[1].title, /Sprinkler 3/);
    assert.match(alarms[2].text, /Main house/);
    assert.equal(read({ temperatureC: 55 })[0].kind, 'fire');
    assert.deepEqual(read({ temperatureC: 54 }), []);
});
