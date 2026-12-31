import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../functions/api/[route].js';

const farm = '1'.repeat(64), phone = '2'.repeat(64), other = '3'.repeat(64);
const code = 'A1B2C3D4E5F6';
const data = { run: 'unreal-4', at: 50, areas: [{ controller: 'field-east', potassium: 40 }], alerts: [] };
const command = { id: crypto.randomUUID(), run: data.run, controller: 'field-east', action: 'plant', crop: 'corn', probe: '' };
const origin = 'https://smartfarm.example';
const empty = { paired: true, command: null, subscription: null };

// Exercise the production SQL in an in-memory SQLite database. The adapter
// only maps D1's bind, first and batch calls to node:sqlite equivalents.
function fixture(t) {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    t.after(() => db.close());
    const DB = {
        prepare(sql) {
            const stmt = db.prepare(sql);
            return { bind(...args) {
                const params = sql.includes('?1') ? [Object.fromEntries(args.map((v, i) => [i + 1, v]))] : args;
                return {
                    first: () => stmt.get(...params) ?? null,
                    run: () => ({ meta: stmt.run(...params) }),
                };
            } };
        },
        batch(queries) {
            db.exec('BEGIN');
            try {
                const results = queries.map(q => q.run());
                db.exec('COMMIT');
                return results;
            } catch (error) { db.exec('ROLLBACK'); throw error; }
        },
    };
    async function post(route, value, status = 200, options = {}) {
        const request = new Request(origin + '/api/' + route, {
            method: 'POST', body: JSON.stringify(value),
            headers: { 'Content-Type': 'application/json;charset=UTF-8', origin }, ...options,
        });
        const res = await onRequest({ request, env: { DB }, params: { route } });
        const body = await res.json();
        assert.equal(res.headers.get('Cache-Control'), 'no-store');
        assert.equal(res.status, status, route + ' responded ' + res.status + ' ' + (body.error ?? ''));
        return body;
    }
    async function pair() {
        await post('open', { farm, code });
        await post('pair', { code, phone });
        assert.deepEqual(await post('sync', { farm, data }), empty);
    }
    return { db, post, pair };
}

test('a code is one-use, secret digests stay private and an unpaired farm holds no readings', async t => {
    const { db, post } = fixture(t);
    await post('open', { farm, code });
    assert.deepEqual(await post('sync', { farm, data }), { ...empty, paired: false });
    const stored = db.prepare('SELECT * FROM pairings').get();
    assert.notEqual(stored.code, code);
    assert.notEqual(stored.farm, farm);
    assert.equal(stored.data, null);
    await post('view', { phone }, 401);
    await post('open', { farm: other, code }, 409);
    await post('pair', { code, phone });
    await post('pair', { code, phone: other }, 401);
    assert.notEqual(db.prepare('SELECT phone FROM pairings').get().phone, phone);
    assert.deepEqual(await post('view', { phone }), { data: null, online: false, ack: null, subscribed: false });
    assert.deepEqual(await post('sync', { farm, data }), empty);
    assert.deepEqual(await post('view', { phone }), { data, online: true, ack: null, subscribed: false });
    await post('view', { phone: farm }, 401);
    await post('sync', { farm: phone, data }, 401);
    await post('close', { phone: other }, 401);
});

test('four digits reserve one applicant, only PC approval grants readings and control', async t => {
    const { db, post } = fixture(t);
    const pin = '0047';
    await post('open', { farm, code: pin });
    await post('open', { farm: other, code: pin }, 409);
    assert.deepEqual(await post('sync', { farm, data }), { ...empty, paired: false });
    const pending = await post('pair', { phone, code: pin });
    assert.match(pending.confirm, /^\d{3}$/);
    assert.deepEqual(pending, { pending: true, confirm: pending.confirm });
    await post('pair', { phone: other, code: pin }, 401);
    await post('open', { farm: other, code: pin }, 409);
    const row = db.prepare('SELECT * FROM pairings').get();
    assert.match(row.code, /^pin:[0-9a-f]{64}$/);
    assert.match(row.phone, /^pending:[0-9a-f]{64}$/);
    assert.deepEqual(await post('sync', { farm, data }), { ...empty, paired: false, confirm: pending.confirm });
    assert.deepEqual(await post('view', { phone }), pending);
    assert.deepEqual(db.prepare('SELECT * FROM pairings').get(), row);
    await post('action', { phone, command }, 401);
    await post('push', { phone, subscription: null }, 401);
    await post('approve', { phone, confirm: pending.confirm }, 401);
    await post('approve', { farm: other, confirm: pending.confirm }, 401);
    await post('approve', { farm, confirm: pending.confirm === '000' ? '001' : '000' }, 401);
    assert.deepEqual(await post('view', { phone }), pending);
    await post('approve', { farm, confirm: pending.confirm });
    await post('approve', { farm, confirm: pending.confirm }, 401);
    await post('pair', { phone: other, code: pin }, 401);
    assert.deepEqual(await post('sync', { farm, data }), empty);
    assert.deepEqual((await post('view', { phone })).data, data);
    await post('action', { phone, command });
    assert.deepEqual((await post('sync', { farm, data })).command, command);
    await post('close', { farm });
    await post('view', { phone }, 401);
});

test('four digits expire after two minutes including time waiting for approval', async t => {
    const { db, post } = fixture(t);
    const pin = '0000';
    for (const bad of [1234, 0, '000', '00123', '123a', ' 123']) await post('open', { farm, code: bad }, 400);
    await post('open', { farm, code: pin });
    db.exec('UPDATE pairings SET updated = updated - 120000');
    await post('pair', { phone, code: pin }, 401);
    await post('sync', { farm, data: null }, 401);
    await post('open', { farm: other, code: pin });
    const request = await post('pair', { phone, code: pin });
    db.exec('UPDATE pairings SET updated = updated - 120000');
    await post('view', { phone }, 401);
    await post('sync', { farm: other, data: null }, 401);
    await post('approve', { farm: other, confirm: request.confirm }, 401);
    await post('open', { farm, code: pin });
    await post('pair', { phone, code: pin });
    assert.equal(db.prepare('SELECT count(*) n FROM pairings').get().n, 1);
});

test('cancelling, declining or rotating a PIN revokes the pending request and leaves legacy users alone', async t => {
    const { post, pair } = fixture(t);
    await pair();
    const applicant = '4'.repeat(64);
    for (const side of ['desktop', 'phone', 'rotate']) {
        await post('open', { farm: other, code: '1728' });
        await post('pair', { phone, code: '1728' }, 401);
        const { confirm } = await post('pair', { phone: applicant, code: '1728' });
        if (side === 'rotate') await post('open', { farm: other, code: '1729' });
        else await post('close', side === 'desktop' ? { farm: other } : { phone: applicant });
        await post('approve', { farm: other, confirm }, 401);
        await post('view', { phone: applicant }, 401);
        assert.deepEqual((await post('view', { phone })).data, data);
    }
});

test('one pending action, matching ack only, no replay and no overlapping command', async t => {
    const { pair, post } = fixture(t);
    await pair();
    await post('action', { phone, command });
    await post('action', { phone, command: { ...command, id: crypto.randomUUID() } }, 409);
    const ack = { id: command.id, ok: true, message: 'Planted corn' };
    assert.deepEqual((await post('sync', { farm, data, ack: { ...ack, id: crypto.randomUUID() } })).command, command);
    assert.deepEqual(await post('sync', { farm, data, ack }), empty);
    assert.deepEqual((await post('view', { phone })).ack, ack);
    const single = { id: crypto.randomUUID(), controller: 'field-east', action: 'actuator',
        target: 'irrigation', mode: 'run', probe: 'field-east-sprinkler-01', run: data.run };
    await post('action', { phone, command: single });
    assert.deepEqual((await post('sync', { farm, data, ack })).command, single);
    await post('sync', { farm, data, ack: { ...ack, id: single.id } });
    await post('action', { phone, command }, 409);
});

test('server clock, run changes, offline state and deadlines keep old commands out of the game', async t => {
    const { db, pair, post } = fixture(t);
    await pair();
    db.exec('UPDATE pairings SET updated = updated - 11000');
    assert.equal((await post('view', { phone })).online, false);
    await post('action', { phone, command }, 409);
    await post('sync', { farm, data });
    await post('action', { phone, command: { ...command, controller: 'field-west' } }, 409);
    await post('action', { phone, command });
    db.exec('UPDATE pairings SET deadline = 1');
    assert.deepEqual(await post('sync', { farm, data }), empty);
    await post('action', { phone, command }, 409);
    await post('action', { phone, command: { ...command, id: crypto.randomUUID() } });
    const newRun = { ...data, run: 'next-game' };
    assert.deepEqual(await post('sync', { farm, data: newRun }), empty);
    await post('action', { phone, command: { ...command, id: crypto.randomUUID() } }, 409);
    await post('action', { phone, command: { ...command, id: crypto.randomUUID(), run: newRun.run } });
    assert.deepEqual(await post('sync', { farm, data: null }), empty);
    const offline = await post('view', { phone });
    assert.equal(offline.online, false);
    assert.deepEqual(offline.data, newRun);
    assert.deepEqual(await post('sync', { farm, data: newRun }), empty);
});

test('only authorized push subscriptions for supported HTTPS notification services are accepted', async t => {
    const { post, pair } = fixture(t);
    await pair();
    const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/example',
        keys: { auth: 'a'.repeat(22), p256dh: 'b'.repeat(87) } };
    for (const endpoint of ['http://fcm.googleapis.com/', 'https://localhost/', 'https://fcm.googleapis.com.invalid/']) {
        await post('push', { phone, subscription: { ...subscription, endpoint } }, 400);
    }
    await post('push', { phone: other, subscription }, 401);
    await post('push', { phone, subscription });
    assert.equal((await post('view', { phone })).subscribed, true);
    assert.deepEqual(await post('sync', { farm, data }), { ...empty, subscription });
    await post('push', { phone, subscription: null });
    assert.deepEqual(await post('sync', { farm, data }), empty);
});

test('rotation, expiry and unlink revoke the old phone and clear pending commands', async t => {
    const { post, pair, db } = fixture(t);
    await pair();
    await post('action', { phone, command });
    const newer = { farm, code: '12ZYXWVU3456' };
    await post('open', newer);
    await post('view', { phone }, 401);
    await post('pair', { code: newer.code, phone: other });
    assert.deepEqual(await post('sync', { farm, data }), empty);
    await post('close', { phone: other });
    assert.equal(db.prepare('SELECT count(*) AS n FROM accepted_actions').get().n, 0);
    await post('sync', { farm, data }, 401);
    await post('open', { farm, code });
    db.exec('UPDATE pairings SET updated = updated - 301000');
    await post('pair', { code, phone }, 401);
    await post('sync', { farm, data }, 401);
    await pair();
    await post('close', { farm });
    await post('view', { phone }, 401);
});

test('reject wrong method, origin, type, size, malformed inputs and unsupported actions', async t => {
    const { post, pair } = fixture(t);
    await post('open', {}, 405, { method: 'GET', body: undefined });
    await post('open', {}, 403, { headers: { origin: 'https://elsewhere.example' } });
    await post('open', {}, 415, { headers: { 'Content-Type': 'text/plain' } });
    await post('open', {}, 400, { body: '{' });
    await post('sync', { farm, data: 'x'.repeat(67_000) }, 413);
    await pair();
    for (const changes of [{ controller: 'other' }, { crop: 'unknown' }, { action: 'unsupported' },
        { action: 'actuator', mode: 'always', target: 'irrigation' }, { probe: 'bad*' }, { id: 'x' }]) {
        await post('action', { phone, command: { ...command, ...changes } }, 400);
    }
    assert.deepEqual(await post('sync', { farm, data }), empty);
});
