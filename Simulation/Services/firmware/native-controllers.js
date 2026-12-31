'use strict';

const { createRequire } = require('node:module');
const { readFileSync, existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { performance } = require('node:perf_hooks');
const path = require('node:path');

const controllerTopics = {
  'field-east': 'farm/east-field',
  'field-west': 'farm/west-field',
  'field-barn': 'farm/barn-field',
  greenhouse: 'farm/main-house',
  'greenhouse-nursery': 'farm/nursery',
};
const controllerIds = Object.keys(controllerTopics);
const sampleLeaseMs = 4500;
const bootDeadlineMs = 45000;
const sampleCapacity = 1024;
const retryMaximumMs = 60000;
const maxStartupFailures = 6;

function packetIdentity(packet, controller) {
  if (packet?.v !== 1 || packet.controller !== controller || typeof packet.run !== 'string'
      || !/^[A-Za-z0-9_-]{1,48}$/.test(packet.run) || !Number.isInteger(packet.seq) || packet.seq < 1 || packet.seq > 0xffffffff) {
    return null;
  }
  return `${packet.run}:${packet.seq}`;
}

function decode(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function wokwiOutcome(line) {
  if (/connection timed out after\s+\d+\s+minutes?|(?:session|wall.clock) (?:time(?:out| limit)|expired)/i.test(line)) {
    return 'session-expired';
  }
  if (/(?:quota|simulation (?:time|minutes)|(?:account|simulation) budget)/i.test(line)
      && /(?:exceed|exhaust|reached|insufficient|deplet|out of|not enough|no .{0,45}remaining)/i.test(line)) {
    return 'quota';
  }
  if (/(?:unauthorized|invalid (?:api |ci )?token|authentication failed|token (?:invalid|expired|revoked)|\b401\b)/i.test(line)) return 'auth';
  return null;
}

function availability(controller, state, source) {
  return JSON.stringify({ v: 1, controller, online: state !== 'offline', state,
    ...(state === 'ready' ? { source } : {}) });
}

function superviseController({ controller, useWokwi, client, spawnRuntime,
  now = () => performance.now(), random = Math.random, logger = console,
  timings = { retryBase: 1000, retryMaximum: retryMaximumMs, bootDeadline: bootDeadlineMs, nativeTick: 100 } }) {
  const topic = controllerTopics[controller];
  const source = useWokwi ? 'wokwi-esp32-serial' : 'native-esp32-core';
  let session;
  let retryTimer;
  let nextSample;
  let failures = 0;
  let subscribed = false;
  let connectionGeneration = 0;
  let lastStatus;
  let brokerError;
  let stopped = false;
  let blocked = false;

  function publish(suffix, payload, retain = false) {
    if (subscribed && client.connected && !stopped) {
      client.publish(`${topic}/${suffix}`, payload, { qos: 1, retain });
    }
  }

  function status(state) {
    if (!subscribed || !client.connected || lastStatus === state) return;
    lastStatus = state;
    publish('status', availability(controller, state, source), true);
  }

  function writeLine(runtime, line, control = false) {
    const input = runtime.child.stdin;
    if (!input.writable || (!control && input.writableNeedDrain)) return false;
    input.write(`${line}\n`);
    return true;
  }

  function flushSample(runtime) {
    if (runtime !== session || !subscribed || !runtime.booted || !nextSample) return;
    if (now() - nextSample.receivedAt >= sampleLeaseMs) {
      nextSample = undefined;
    } else if (writeLine(runtime, nextSample.line)) {
      runtime.sent.set(nextSample.key, nextSample.receivedAt);
      while (runtime.sent.size > 12) runtime.sent.delete(runtime.sent.keys().next().value);
      nextSample = undefined;
    }
  }

  function clearSessionTimers(runtime) {
    clearTimeout(runtime.bootTimer);
    clearInterval(runtime.tickTimer);
  }

  function retry(reason, normalEnd = false) {
    if (stopped || blocked) return;
    failures = normalEnd ? 0 : failures + 1;
    if (failures >= maxStartupFailures) {
      blocked = true;
      nextSample = undefined;
      status('offline');
      const recovery = useWokwi ? 'Check the local logs or start -Controllers native.' : 'Check the native executable and local logs.';
      logger.error(`[${controller}] ${source} paused after ${failures} unsuccessful sessions. ${recovery}`);
      return;
    }
    const nominal = timings.retryBase * 2 ** Math.min(Math.max(failures - 1, 0), 10);
    const delay = Math.min(timings.retryMaximum, nominal + Math.floor(timings.retryBase * random()));
    status('waiting');
    logger.warn(`[${controller}] ${source} ${reason}. Retry in ${(delay / 1000).toFixed(1)}s.`);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      boot();
    }, delay);
  }

  function runtimeEnded(runtime, code, signal) {
    clearSessionTimers(runtime);
    if (session !== runtime) return;
    session = undefined;
    if (stopped) return;
    if (runtime.outcome === 'quota' || runtime.outcome === 'auth') {
      blocked = true;
      nextSample = undefined;
      status('offline');
      const reason = runtime.outcome === 'quota' ? 'simulation quota exhausted' : 'CI authentication rejected';
      logger.error(`[${controller}] Wokwi ${reason}. Check the Wokwi CI dashboard or explicitly start -Controllers native.`);
      return;
    }
    if (runtime.outcome === 'session-expired') {
      retry('session expired', true);
    } else {
      retry(runtime.outcome ?? `exited (${code ?? signal ?? 'unknown'})`);
    }
  }

  function receiveLine(runtime, line) {
    if (runtime !== session || stopped) return;
    const packet = decode(line);
    if (packet?.v !== 1 || packet.controller !== controller) {
      readProviderOutcome(runtime, line);
      return;
    }

    if (packet.state === 'waiting' && packet.online === true) {
      runtime.booted = true;
      clearTimeout(runtime.bootTimer);
      flushSample(runtime);
    } else if (packet.state === 'stale' && packet.online === true) {
      runtime.sent.clear();
      status('stale');
    } else if (subscribed && packet.actuators) {
      const key = packetIdentity(packet, controller);
      const receivedAt = key ? runtime.sent.get(key) : undefined;
      if (receivedAt === undefined || now() - receivedAt >= sampleLeaseMs) return;
      runtime.sent.delete(key);
      failures = 0;
      status('ready');
      publish('decision', JSON.stringify(packet));
    }
  }

  function readProviderOutcome(runtime, line) {
    if (useWokwi && runtime.outcome !== 'quota' && runtime.outcome !== 'auth') {
      runtime.outcome = wokwiOutcome(line) ?? runtime.outcome;
    }
  }

  function boot() {
    if (stopped || blocked || !subscribed || session || retryTimer) return;
    let child;
    try { child = spawnRuntime(); } catch { retry('could not start the runtime'); return; }
    const runtime = { child, booted: false, sent: new Map() };
    session = runtime;
    child.stdin.on('error', (error) => {
      if (!stopped && session === runtime && error.code !== 'EPIPE') {
        logger.error(`[${controller}] controller input error: ${error.code ?? 'unknown'}`);
      }
    });
    child.stdin.on('drain', () => flushSample(runtime));
    child.on('error', error => { runtime.outcome ??= `process error (${error.code ?? 'unknown'})`; });
    child.on('close', (code, signal) => runtimeEnded(runtime, code, signal));
    createInterface({ input: child.stdout }).on('line', line => receiveLine(runtime, line));
    createInterface({ input: child.stderr }).on('line', line => readProviderOutcome(runtime, line));
    runtime.bootTimer = setTimeout(() => {
      if (session !== runtime || stopped) return;
      runtime.outcome ??= 'did not boot before its startup deadline';
      child.kill();
    }, timings.bootDeadline);
    if (!useWokwi) runtime.tickTimer = setInterval(() => writeLine(runtime, '@tick'), timings.nativeTick);
  }

  client.on('connect', () => {
    const generation = ++connectionGeneration;
    brokerError = undefined;
    client.subscribe(`${topic}/sample`, { qos: 1 }, (error, granted) => {
      if (stopped || !client.connected || generation !== connectionGeneration) return;
      if (error || !granted?.some(item => item.qos === 1 || item.qos === 0)) {
        logger.error(`[${controller}] broker rejected sample subscription.`);
        client.publish(`${topic}/status`, availability(controller, 'offline'), { qos: 1, retain: true });
        return;
      }
      subscribed = true;
      status(blocked ? 'offline' : 'waiting');
      boot();
    });
  });
  client.on('message', (incoming, bytes, packet) => {
    if (!subscribed || stopped || blocked || incoming !== `${topic}/sample` || packet?.retain || bytes.length > sampleCapacity) return;
    const sample = decode(bytes.toString('utf8'));
    const key = packetIdentity(sample, controller);
    if (!key || (nextSample?.run === sample.run && sample.seq <= nextSample.seq)) return;
    nextSample = { key, run: sample.run, seq: sample.seq, line: JSON.stringify(sample), receivedAt: now() };
    if (session) flushSample(session);
  });
  client.on('close', () => {
    ++connectionGeneration;
    subscribed = false;
    lastStatus = undefined;
    nextSample = undefined;
    if (session) {
      session.sent.clear();
      if (session.booted) writeLine(session, '@disconnect', true);
    }
  });
  client.on('error', (error) => {
    const code = error.code ?? 'MQTT';
    if (!stopped && brokerError !== code) logger.error(`[${controller}] broker connection error: ${code}`);
    brokerError = code;
  });

  return async () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(retryTimer);
    if (session) {
      clearSessionTimers(session);
      if (useWokwi) session.child.kill();
      else session.child.stdin.end();
    }
    if (client.connected) {
      await client.publishAsync(`${topic}/status`, availability(controller, 'offline'), { qos: 1, retain: true });
    }
    await client.endAsync(!client.connected);
  };
}

function main() {
  const requireGateway = createRequire(path.join(__dirname, '..', 'gateway', 'package.json'));
  const { connect } = requireGateway('mqtt');
  const build = path.join(__dirname, 'build');
  const runtime = process.env.FARM_RUNTIME_DIRECTORY ?? path.join(__dirname, '..', '..', 'Saved', 'SmartFarm', 'Runtime');
  const isWindows = process.platform === 'win32';
  const hostName = isWindows ? 'controller_host.exe' : 'controller_host';
  const builtHost = path.join(build, isWindows ? 'native' : 'native-linux', hostName);
  const packagedHost = path.join(__dirname, isWindows ? 'portable' : 'portable-linux', hostName);
  const hostPath = existsSync(builtHost) ? builtHost : packagedHost;
  const useWokwi = process.argv.includes('--wokwi-serial');
  const withoutEast = process.argv.includes('--without-east');
  const wokwiCli = process.env.FARM_WOKWI_CLI ?? path.join(build, 'tools', 'wokwi-cli.exe');
  const wokwiProject = id => path.join(build, 'wokwi-serial', id);
  const childEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^THINGSPEAK_|^WOKWI_CLI_TOKEN$/i.test(name)));
  const credentials = JSON.parse(readFileSync(path.join(runtime, 'broker.local.json'), 'utf8'));
  const port = credentials.brokerPort;
  const hasPassword = id => typeof credentials.passwords?.[id] === 'string' && credentials.passwords[id];
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !controllerIds.slice(0, 3).every(hasPassword)) {
    throw new Error('Run the SmartFarm launcher to prepare the local controller accounts.');
  }
  const provisionedControllers = controllerIds.filter(hasPassword);
  if (provisionedControllers.length < controllerIds.length) {
    console.warn('The nursery greenhouse account is pending. Restart the SmartFarm launcher to finish setup.');
  }

  if (useWokwi) {
    if (!process.env.WOKWI_CLI_TOKEN) throw new Error('Configure Wokwi CI locally and start the farm in Wokwi mode.');
    childEnv.WOKWI_CLI_TOKEN = process.env.WOKWI_CLI_TOKEN;
    if (!existsSync(wokwiCli)) throw new Error('Install Wokwi CLI locally or set FARM_WOKWI_CLI to its executable path.');
    const missing = provisionedControllers.filter(id => !existsSync(path.join(wokwiProject(id), 'build', 'FarmController.ino.elf')));
    if (missing.length) throw new Error(`Run firmware/Build-Esp32.ps1 -Mode Serial for: ${missing.join(', ')}.`);
  } else if (!existsSync(hostPath)) {
    throw new Error(isWindows ? 'Restore the bundled Windows controller_host.exe or rebuild it with Build-Native.ps1.'
      : 'Restore the bundled Linux controller or rebuild it with Build-Native-Linux.sh.');
  }
  const enabledControllers = provisionedControllers.filter(id => !withoutEast || id !== 'field-east');
  const stops = enabledControllers.map(controller => {
    const client = connect(`mqtt://127.0.0.1:${port}`, {
      clientId: controller,
      username: controller,
      password: credentials.passwords[controller],
      clean: true,
      keepalive: 4,
      reconnectPeriod: 1800,
      resubscribe: false,
      queueQoSZero: false,
      will: { topic: `${controllerTopics[controller]}/status`, payload: availability(controller, 'offline'), qos: 1, retain: true },
    });
    const spawnRuntime = () => spawn(useWokwi ? wokwiCli : hostPath,
      useWokwi ? [wokwiProject(controller), '--quiet', '--interactive', '--timeout', '0'] : [controller],
      { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    return superviseController({ controller, useWokwi, client, spawnRuntime });
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const timeout = setTimeout(() => process.exit(0), 2000);
    await Promise.allSettled(stops.map(stop => stop()));
    clearTimeout(timeout);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  console.log(`Starting ${enabledControllers.length} ${useWokwi ? 'wokwi-esp32-serial' : 'native-esp32-core'} controller supervisors.`);
}

if (require.main === module) main();
module.exports = { superviseController, wokwiOutcome };
