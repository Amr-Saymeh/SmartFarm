import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ThingSpeakQueue, toFields } from './cloud.mjs';
import { sampleFrom } from './protocol.mjs';

test('a Windows channel applies only to its own gateway and yields to per-copy setup', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'farm-profile-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const profile = { channelId: '3611600', directory: dir, writeKey: 'testWriteKey1234', readKey: 'testReadKey12345' };
    process.env.SMARTFARM_CHANNEL_JSON = JSON.stringify(profile);
    const scoped = await import('./cloud.mjs?profile-test');
    assert.equal(process.env.SMARTFARM_CHANNEL_JSON, undefined);
    assert.equal(scoped.loadChannel(dir).channelId, profile.channelId);
    assert.equal(new scoped.ThingSpeakQueue(dir).status, 'pending');
    assert.equal(scoped.loadChannel(join(dir, 'isolated')), null);
    const path = join(dir, 'thingspeak.local.json');
    await writeFile(path, JSON.stringify({ ...profile, channelId: '11' }));
    assert.equal(scoped.loadChannel(dir).channelId, '11');
    await writeFile(path, '{}');
    assert.equal(scoped.loadChannel(dir), null);
    assert.equal(new scoped.ThingSpeakQueue(dir).status, 'disabled');
});

test('cloud failure preserves a measurement and only a positive entry acknowledges it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'farm-cloud-test-'));
    try {
        await writeFile(join(dir, 'thingspeak.local.json'), JSON.stringify({
            channelId: '1', writeKey: 'testWriteKey1234', readKey: 'testReadKey12345',
        }));
        let now = 40000;
        const attempts = [];
        const fake = async (url, options) => {
            attempts.push({ url, body: JSON.parse(options.body) });
            if (attempts.length === 1) return new Response(null, { status: 503 });
            if (attempts.length === 2) return Response.json(0);
            return Response.json({ entry_id: 63 });
        };
        const queue = new ThingSpeakQueue(dir, fake, () => now);
        queue.offline = true;
        const sample = { created_at: new Date(now).toISOString(), field1: 34.4, status: 'field-east · monitoring' };
        queue.enqueue(sample);
        await queue.flush();
        assert.equal(queue.status, 'simulated-offline');
        assert.equal(attempts.length, 0);
        assert.equal(queue.queue.length, 1);
        queue.offline = false;
        queue.resume();
        await queue.flush();
        assert.equal(queue.status, 'retrying');
        assert.equal(queue.queue.length, 1);
        now = queue.nextAttemptAt;
        await queue.flush();
        assert.equal(queue.status, 'retrying');
        assert.equal(queue.queue.length, 1);
        now = queue.nextAttemptAt;
        await queue.flush();
        assert.equal(queue.status, 'online');
        assert.equal(queue.queue.length, 0);
        assert.deepEqual(attempts.map(attempt => attempt.body), [sample, sample, sample]);
        const receipt = JSON.parse((await readFile(join(dir, 'cloud-accepted.ndjson'), 'utf8')).trim());
        assert.equal(receipt.entryId, 63);
        assert.deepEqual(receipt.fields, sample);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('Barn field uploads and previously queued entries keep the field numbers for reservoir and flow', async () => {
    const at = 40000;
    const fields = toFields({
        controller: 'field-barn',
        sensor: { soilA: 20, soilB: 24, temperatureC: 57, humidityPct: 80, sunPct: 60,
            rainMmH: 4, tankPct: 72, flowLpm: 18 },
    }, { reason: 'fire_emergency_sprinklers', warnings: ['fire_confirmed', 'low_reservoir'] }, at);
    assert.deepEqual(fields, {
        created_at: new Date(at).toISOString(),
        status: 'field-barn · fire_emergency_sprinklers · warnings fire_confirmed, low_reservoir',
        field1: 22, field2: 57, field5: 4, field7: 72, field8: 18,
    });

    const dir = await mkdtemp(join(tmpdir(), 'farm-cloud-test-'));
    try {
        await writeFile(join(dir, 'thingspeak.local.json'), JSON.stringify({
            channelId: '1', writeKey: 'testWriteKey1234', readKey: 'testReadKey12345',
        }));
        await writeFile(join(dir, 'cloud-queue.json'), JSON.stringify([{
            channelId: '1', fields: { ...fields, field3: 80, field4: 60, field6: 99 },
        }]));
        const uploaded = [];
        const queue = new ThingSpeakQueue(dir, async (_url, options) => {
            uploaded.push(JSON.parse(options.body));
            return Response.json({ entry_id: 64 });
        }, () => at);
        await queue.flush();
        assert.deepEqual(uploaded, [fields]);
        assert.equal(queue.queue.length, 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('outdoor null humidity and legacy numeric humidity keep one localized rainfall reading', () => {
    const sample = {
        v: 1, controller: 'field-west', run: 'test', seq: 1,
        sensor: { soilA: 21, soilB: 23, temperatureC: 29, humidityPct: null, sunPct: 50,
            rainMmH: 0.4, tankPct: 80, flowLpm: 0 },
        equipment: { pump: true, irrigation: true, ventilation: false, lighting: false },
        thresholds: { soilOn: 30, soilOff: 42, heatOn: 30, humidityOn: 80, fireTempOn: 55, tankMin: 12 },
    };
    assert.equal(sampleFrom(sample).sensor.humidityPct, null);
    const started = toFields(sampleFrom(sample), { reason: 'rain_pause' }, 0);
    assert.equal(started.field5, 0.4);
    assert.equal(started.status, 'field-west · rain_pause');
    assert.equal('field3' in started, false);
    assert.equal('field4' in started, false);

    sample.sensor.humidityPct = 79;
    sample.sensor.rainMmH = 0;
    const dry = toFields(sampleFrom(sample), null, 0);
    assert.equal(dry.field5, 0);
    assert.equal('field3' in dry, false);

    sample.controller = 'greenhouse-nursery';
    sample.sensor.rainMmH = 32;
    const greenhouse = toFields(sampleFrom(sample), null, 0);
    assert.equal(greenhouse.field3, 79);
    assert.equal(greenhouse.field4, 50);
    assert.equal('field5' in greenhouse, false);
});

test('ThingSpeak status keeps complete warnings within the UTF-8 byte limit', () => {
    const decision = { reason: 'fire_water_unavailable', warnings: ['fire_confirmed', 'é'.repeat(100), 'low_reservoir'] };
    const { status } = toFields({ controller: 'field-barn', sensor: {} }, decision, 0);
    assert.equal(status, 'field-barn · fire_water_unavailable · warnings fire_confirmed, low_reservoir');
    assert.ok(Buffer.byteLength(status) <= 255);
});
