'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const exe = process.env.FARM_NATIVE_TEST_HOST || path.resolve(__dirname, '..', 'build', 'native', 'controller_host.exe');
const base = {
  v: 1, controller: 'greenhouse', run: 'one', seq: 1,
  sensor: { soilA: 18, soilB: 20, temperatureC: 24, humidityPct: 62, sunPct: 75, rainMmH: 0, tankPct: 75, flowLpm: 0 },
  equipment: { pump: true, irrigation: true, ventilation: true, lighting: true },
};
const samples = [
  base,
  { ...base, seq: 1, sensor: { ...base.sensor, soilA: 70, soilB: 70 } },
  { ...base, seq: 2, sensor: { ...base.sensor, soilA: '18' } },
  { ...base, seq: 2, equipment: { ...base.equipment, pump: 1 } },
  { ...base, seq: 2, thresholds: { soilOn: 80, soilOff: 40 } },
  { ...base, seq: 2, controller: 'field-east' },
  { ...base, seq: 2, sensor: { ...base.sensor, soilA: null, soilB: 20 } },
  { ...base, seq: 1, run: 'two', sensor: { ...base.sensor, soilA: 35, soilB: 36 } },
  { ...base, seq: 3 },
];
const input = `${samples.map(sample => JSON.stringify(sample)).join('\n')}\n@disconnect\n`;
const result = spawnSync(exe, ['greenhouse'], { encoding: 'utf8', input, timeout: 10000, windowsHide: true });
assert.equal(result.status, 0, result.stderr || result.error);
const packets = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
const decisions = packets.filter(packet => packet.actuators);
assert.deepEqual(decisions.map(({ run, seq }) => [run, seq]), [['one', 1], ['one', 2], ['two', 1]]);
assert.equal(decisions[0].actuators.irrigation, true);
assert.equal(decisions[1].actuators.irrigation, true);
assert(decisions[1].warnings.includes('soil_probe_a_fault'));
assert.equal(decisions[2].actuators.irrigation, false);
assert.deepEqual(packets.filter(packet => packet.state).map(packet => packet.state), ['waiting', 'ready', 'stale']);
console.log('PASS native wire rejects repeated, retired, malformed, foreign and misconfigured messages and reports link loss');

const nurserySample = { ...base, controller: 'greenhouse-nursery',
  sensor: { ...base.sensor, temperatureC: 33, humidityPct: 90, rainMmH: 12, sunPct: 10 } };
const nursery = spawnSync(exe, ['greenhouse-nursery'], {
  encoding: 'utf8', input: `${JSON.stringify(nurserySample)}\n`, timeout: 10000, windowsHide: true,
});
assert.equal(nursery.status, 0, nursery.stderr || nursery.error);
const nurseryDecision = nursery.stdout.trim().split(/\r?\n/).map(JSON.parse).find(packet => packet.actuators);
assert.equal(nurseryDecision.controller, 'greenhouse-nursery');
assert.deepEqual(nurseryDecision.actuators, { irrigation: true, ventilation: true, lighting: true });
console.log('PASS nursery ID has independent greenhouse controls and ignores outdoor rain');

const humidNursery = { ...nurserySample, sensor: { ...nurserySample.sensor, temperatureC: 24, rainMmH: null } };
const humid = spawnSync(exe, ['greenhouse-nursery'], {
  encoding: 'utf8', input: `${JSON.stringify(humidNursery)}\n`, timeout: 10000, windowsHide: true,
});
assert.equal(humid.status, 0, humid.stderr || humid.error);
const humidityDecision = humid.stdout.trim().split(/\r?\n/).map(JSON.parse).find(packet => packet.actuators);
assert.equal(humidityDecision.actuators.ventilation, true);
console.log('PASS greenhouse humidity alone starts ventilation without an outdoor rainfall reading');

const outdoor = { ...base, controller: 'field-east', sensor: { ...base.sensor, humidityPct: null, sunPct: 12 } };
const outdoorSamples = [
  outdoor,
  { ...outdoor, seq: 2, sensor: { ...outdoor.sensor, soilA: null } },
  { ...outdoor, seq: 3, sensor: { ...outdoor.sensor, soilB: null } },
  { ...outdoor, seq: 4, sensor: { ...outdoor.sensor, soilB: 78 } },
  { ...outdoor, seq: 5, sensor: { ...outdoor.sensor, rainMmH: 5, sunPct: 77 } },
];
const field = spawnSync(exe, ['field-east'], {
  encoding: 'utf8', input: `${outdoorSamples.map(sample => JSON.stringify(sample)).join('\n')}\n`, timeout: 10000, windowsHide: true,
});
assert.equal(field.status, 0, field.stderr || field.error);
const fieldDecisions = field.stdout.trim().split(/\r?\n/).map(JSON.parse).filter(packet => packet.actuators);
assert.deepEqual(fieldDecisions.map(packet => packet.seq), [1, 2, 3, 4, 5]);
assert.deepEqual(fieldDecisions.map(({ actuators }) => actuators), [
  { irrigation: true, ventilation: false, lighting: true },
  { irrigation: true, ventilation: false, lighting: true },
  { irrigation: true, ventilation: false, lighting: true },
  { irrigation: false, ventilation: false, lighting: true },
  { irrigation: false, ventilation: false, lighting: false },
]);
assert(fieldDecisions[1].warnings.includes('soil_probe_a_fault'));
assert(fieldDecisions[2].warnings.includes('soil_probe_b_fault'));
assert(fieldDecisions[3].warnings.includes('soil_probe_disagreement'));
assert.equal(fieldDecisions[4].reason, 'rain_pause');
console.log('PASS outdoor null humidity, both probe faults, disagreement, rain pause and daylight lighting');

const nutrients = [
  { nitrogenMgKg: 58.25, phosphorusMgKg: 32, potassiumMgKg: 84 },
  { nitrogenMgKg: null, phosphorusMgKg: null, potassiumMgKg: null },
  { nitrogenMgKg: 0, phosphorusMgKg: 0, potassiumMgKg: 500 },
];
const npkSamples = nutrients.map((reading, i) => ({
  ...outdoor, seq: i + 1,
  sensor: { ...outdoor.sensor, ...reading, soilA: i === 1 ? 65 : 20, soilB: i === 1 ? 63 : 18 },
}));
const npk = spawnSync(exe, ['field-east'], {
  encoding: 'utf8', input: `${npkSamples.map(sample => JSON.stringify(sample)).join('\n')}\n`, timeout: 10000, windowsHide: true,
});
assert.equal(npk.status, 0, npk.stderr || npk.error);
const npkDecisions = npk.stdout.trim().split(/\r?\n/).map(JSON.parse).filter(packet => packet.actuators);
assert.deepEqual(npkDecisions.map(packet => [packet.seq, packet.actuators.irrigation]), [[1, true], [2, false], [3, true]]);
console.log('PASS normal, missing and boundary NPK readings leave moisture-based irrigation intact');

const barnSample = { ...base, controller: 'field-barn', sensor: { ...base.sensor, temperatureC: 54.9, rainMmH: 5 } };
const barnSamples = [
  barnSample,
  { ...barnSample, seq: 2, sensor: { ...barnSample.sensor, temperatureC: 55 } },
  { ...barnSample, seq: 3, thresholds: { fireTempOn: 34 } },
  { ...barnSample, seq: 3, thresholds: { fireTempOn: 60 }, sensor: { ...barnSample.sensor, temperatureC: 58 } },
  { ...barnSample, seq: 4, thresholds: { fireTempOn: 60 }, sensor: { ...barnSample.sensor, temperatureC: 60 } },
];
const barn = spawnSync(exe, ['field-barn'], {
  encoding: 'utf8', input: `${barnSamples.map(sample => JSON.stringify(sample)).join('\n')}\n`, timeout: 10000, windowsHide: true,
});
assert.equal(barn.status, 0, barn.stderr || barn.error);
const barnDecisions = barn.stdout.trim().split(/\r?\n/).map(JSON.parse).filter(packet => packet.actuators);
assert.deepEqual(barnDecisions.map(({ controller, seq, reason, actuators }) => [controller, seq, reason, actuators.irrigation]), [
  ['field-barn', 1, 'rain_pause', false],
  ['field-barn', 2, 'fire_emergency_sprinklers', true],
  ['field-barn', 3, 'rain_pause', false],
  ['field-barn', 4, 'fire_emergency_sprinklers', true],
]);
console.log('PASS Barn field is outdoor and uses the default or configured fire temperature');
