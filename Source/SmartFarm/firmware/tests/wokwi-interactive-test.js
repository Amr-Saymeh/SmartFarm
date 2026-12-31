'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');

const base = path.join(__dirname, '..', 'build');
const executable = process.env.FARM_WOKWI_CLI || path.join(base, 'tools', 'wokwi-cli.exe');
const target = path.join(base, 'wokwi-serial', 'greenhouse');
const child = spawn(executable, [target, '--interactive', '--quiet', '--timeout', '25000'], {
  stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
});
const sample = {
  v: 1, controller: 'greenhouse', run: 'interactive-test', seq: 1,
  sensor: { soilA: 18, soilB: 20, temperatureC: 24, humidityPct: 62, sunPct: 75, rainMmH: 0, tankPct: 75, flowLpm: 0 },
  equipment: { pump: true, irrigation: true, ventilation: true, lighting: true },
};

let receivedDecision = false;
let passed = false;
const timer = setTimeout(() => {
  console.error('Wokwi interactive stream did not respond within 45 seconds.');
  child.kill();
}, 45000);

child.stdin.on('error', () => { if (!passed) child.kill(); });
child.on('error', error => console.error(`Wokwi CLI failed to start: ${error.code}`));
child.on('close', () => {
  clearTimeout(timer);
  process.exitCode = passed ? 0 : 1;
});

createInterface({ input: child.stdout }).on('line', (line) => {
  let packet;
  try {
    packet = JSON.parse(line);
  } catch {
    return;
  }
  if (packet.state === 'waiting') child.stdin.write(`${JSON.stringify(sample)}\n`);
  if (packet.run === sample.run && packet.seq === sample.seq && packet.actuators?.irrigation === true) {
    receivedDecision = true;
    child.stdin.write('@disconnect\n');
  }
  if (receivedDecision && packet.state === 'stale') {
    passed = true;
    console.log('PASS real Wokwi CLI interactive stdin delivered telemetry and stdout returned matching irrigation decision and stale status.');
    child.kill();
  }
});
