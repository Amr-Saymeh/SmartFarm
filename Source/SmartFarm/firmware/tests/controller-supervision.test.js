'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { superviseController, wokwiOutcome } = require('../native-controllers.js');

const timings = { retryBase: 3, retryMaximum: 10, bootDeadline: 200, nativeTick: 20 };
const expectedTopics = {
  'field-east': 'farm/east-field',
  'field-west': 'farm/west-field',
  'field-barn': 'farm/barn-field',
  greenhouse: 'farm/main-house',
  'greenhouse-nursery': 'farm/nursery',
};

class Broker extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.topic = expectedTopics[id];
    this.published = [];
  }

  open() { this.connected = true; this.emit('connect'); }
  close() { this.connected = false; this.emit('close'); }
  subscribe(topic, _options, callback) {
    assert.equal(topic, `${this.topic}/sample`);
    callback(null, [{ topic, qos: 1 }]);
  }
  publish(topic, payload, options) { this.published.push({ topic, data: JSON.parse(payload), options }); }
  async publishAsync(topic, payload, options) { this.publish(topic, payload, options); }
  async endAsync() { this.ended = true; this.close(); }

  sample(seq, retain = false) {
    const sample = { v: 1, controller: this.id, run: 'test-instance', seq, sensor: {}, equipment: {}, thresholds: {} };
    this.emit('message', `${this.topic}/sample`, Buffer.from(JSON.stringify(sample)), { retain });
  }
  get status() { return this.published.filter(item => item.topic.endsWith('/status')).at(-1); }
  get decisions() { return this.published.filter(item => item.topic.endsWith('/decision')); }
}

class Runtime extends EventEmitter {
  constructor(controller) {
    super();
    this.controller = controller;
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.inputs = [];
    this.stdin.on('data', buffer => this.inputs.push(buffer.toString().trim()));
  }
  boot() { this.stdout.write(`${JSON.stringify({ v: 1, controller: this.controller, state: 'waiting', online: true })}\n`); }
  decide(seq) {
    this.stdout.write(`${JSON.stringify({ v: 1, controller: this.controller, run: 'test-instance', seq,
      actuators: { irrigation: true, ventilation: false, lighting: false }, reason: 'dry_soil', warnings: [] })}\n`);
  }
  finish(stderr) { if (stderr) this.stderr.write(`${stderr}\n`); this.emit('close', 1, null); }
  kill() { this.killed = true; this.finish(); }
  get sampleSeqs() { return this.inputs.filter(line => line.startsWith('{')).map(line => JSON.parse(line).seq); }
}

function setup(t, id, useWokwi = true) {
  const broker = new Broker(id);
  const runtimes = [];
  const messages = [];
  let clock = 0;
  const stop = superviseController({ controller: id, useWokwi, client: broker, now: () => clock, random: () => 0,
    timings, logger: { warn: value => messages.push(value), error: value => messages.push(value) },
    spawnRuntime: () => {
      const runtime = new Runtime(id);
      runtimes.push(runtime);
      return runtime;
    } });
  t.after(stop);
  broker.open();
  return { broker, runtimes, messages, stop, advance: ms => { clock += ms; } };
}

test('all zones use readable topics while retaining controller IDs in payloads', async t => {
  for (const [id, topic] of Object.entries(expectedTopics)) {
    const { broker, runtimes, stop } = setup(t, id, false);
    runtimes[0].boot();
    broker.sample(1);
    runtimes[0].decide(1);
    assert.equal(broker.decisions[0].topic, `${topic}/decision`);
    assert.equal(broker.decisions[0].data.controller, id);
    assert.equal(broker.status.topic, `${topic}/status`);
    assert.equal(broker.status.data.controller, id);
    await stop();
    assert.equal(broker.status.topic, `${topic}/status`);
    assert.equal(broker.status.data.state, 'offline');
  }
});

test('five-minute Wokwi expiry restarts only that controller and sends its newest fresh sample', async t => {
  const east = setup(t, 'field-east');
  const west = setup(t, 'field-west');
  for (const controller of [east, west]) {
    controller.runtimes[0].boot();
    controller.broker.sample(1);
    controller.runtimes[0].decide(1);
    assert.equal(controller.broker.status.data.source, 'wokwi-esp32-serial');
  }
  east.runtimes[0].finish('API Error: Connection timed out after 5 minutes. Upgrade your plan for a longer timeout.');
  assert.equal(east.broker.status.data.state, 'waiting');
  assert(!('source' in east.broker.status.data));
  assert(east.broker.status.options.retain);
  east.broker.sample(2);
  east.broker.sample(3);
  east.broker.sample(2);
  east.broker.sample(99, true);
  west.broker.sample(2);
  west.runtimes[0].decide(2);
  east.runtimes[0].decide(2);
  await delay(25);
  assert.equal(east.runtimes.length, 2);
  assert.equal(west.runtimes.length, 1);
  east.runtimes[1].boot();
  assert.deepEqual(east.runtimes[1].sampleSeqs, [3]);
  east.runtimes[1].decide(3);
  assert.deepEqual(east.broker.decisions.map(item => item.data.seq), [1, 3]);
  assert.deepEqual(west.broker.decisions.map(item => item.data.seq), [1, 2]);
});

test('a dead broker invalidates pending telemetry and late decisions, then resumes fresh samples', t => {
  const { broker, runtimes } = setup(t, 'greenhouse-nursery');
  runtimes[0].boot();
  broker.sample(1);
  broker.close();
  assert.equal(runtimes[0].inputs.at(-1), '@disconnect');
  broker.open();
  assert.equal(broker.status.data.state, 'waiting');
  runtimes[0].decide(1);
  assert.equal(broker.decisions.length, 0);
  broker.sample(2);
  runtimes[0].decide(2);
  assert.equal(broker.decisions[0].data.seq, 2);
  assert.equal(runtimes.length, 1);
});

test('boot discards expired samples and labels native decisions accurately', t => {
  const { broker, runtimes, advance } = setup(t, 'greenhouse-nursery', false);
  broker.sample(1);
  advance(4501);
  runtimes[0].boot();
  assert.deepEqual(runtimes[0].sampleSeqs, []);
  broker.sample(2);
  runtimes[0].decide(2);
  assert.equal(broker.status.data.source, 'native-esp32-core');
});

test('provider quota is distinct from session expiry and pauses retries without claiming Wokwi', async t => {
  const { broker, runtimes, messages } = setup(t, 'field-east');
  assert.equal(wokwiOutcome('The connection timed out after 5 minutes.'), 'session-expired');
  assert.equal(wokwiOutcome('API Error: You have exceeded the simulation time limit.'), 'quota');
  assert.equal(wokwiOutcome('API Error: You reached your monthly simulator quota.'), 'quota');
  assert.equal(wokwiOutcome('Connection timed out after 1000 milliseconds'), null);
  assert.equal(wokwiOutcome('You have 8 simulation minutes remaining'), null);
  assert.equal(wokwiOutcome('API Error: Invalid CI token'), 'auth');
  runtimes[0].finish('API Error: Account simulation quota exhausted.');
  broker.close();
  broker.open();
  await delay(24);
  assert.equal(runtimes.length, 1);
  assert.deepEqual(broker.status.data, { v: 1, controller: 'field-east', online: false, state: 'offline' });
  assert(messages.some(value => /quota exhausted.*-Controllers native/.test(value)));
});

test('unhealthy retries are bounded and deliberate stop cancels an already scheduled retry', async t => {
  const failing = setup(t, 'greenhouse');
  for (let attempts = 1; attempts <= 6; attempts += 1) {
    failing.runtimes.at(-1).finish('unexpected error');
    await delay(20);
  }
  assert.equal(failing.runtimes.length, 6);
  assert.equal(failing.broker.status.data.state, 'offline');
  assert(failing.messages.some(value => /paused after 6 unsuccessful/.test(value)));

  const stopping = setup(t, 'field-west');
  stopping.runtimes[0].finish('unexpected error');
  await stopping.stop();
  stopping.broker.open();
  await delay(24);
  assert.equal(stopping.runtimes.length, 1);
  assert.equal(stopping.broker.ended, true);
});
