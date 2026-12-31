// One desktop and one phone. Only the desktop syncs readings and acknowledges
// results. All route parameters are bound values, never SQL supplied by clients.
const codeLife = 5 * 60_000;
const pinLife = 2 * 60_000;
const pinPattern = /^\d{4}$/;
const sessionLife = 30 * 24 * 60 * 60_000;
const liveWindow = 10_000;
const maxBytes = 65_536;
const areas = ['field-east', 'field-west', 'field-barn', 'greenhouse', 'greenhouse-nursery'];
const validRun = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const validId = id => typeof id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const ok = () => reply({ ok: true });
const fail = (status, error) => reply({ error }, status);
const expired = () => fail(401, 'Pairing unavailable. Get a new code on the farm computer.');

function reply(body, status = 200) {
    return Response.json(body, { status, headers: {
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        ...(status === 405 ? { Allow: 'POST' } : {}),
    } });
}

async function hash(input) {
    const bytes = new TextEncoder().encode(input);
    const digestBytes = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digestBytes), b => b.toString(16).padStart(2, '0')).join('');
}

async function digest(role, secret) {
    if (typeof secret !== 'string') return null;
    // Separate short invitations from legacy desktop QR codes, and reserved
    // phone hashes from approved ones. Older deployments can only read the
    // unprefixed phone hashes, even if the database is shared.
    if (role === 'code' && pinPattern.test(secret)) return 'pin:' + await hash('pin:' + secret);
    const format = role === 'code' ? /^[A-Z0-9]{12}$/ : /^[a-f0-9]{64}$/;
    return format.test(secret) ? hash(role + ':' + secret) : null;
}

// Both screens display this comparison number. Only a PC holding the full
// farm credential can approve it. Polling never extends the original deadline.
async function comparison({ code, phone, updated }) {
    const value = await hash('compare:' + code + ':' + phone + ':' + updated);
    return String(parseInt(value.slice(0, 8), 16) % 1000).padStart(3, '0');
}

function cleanCommand(value) {
    if (!record(value)) return null;
    const { id, run, controller, action, probe = '', crop = '', target = '', mode = '' } = value;
    if (!validId(id) || !validRun(run) || !areas.includes(controller)
        || typeof probe !== 'string' || !/^[A-Za-z0-9_-]{0,96}$/.test(probe)) return null;
    const command = { id, run, controller, action, probe };
    if (action === 'actuator') {
        if (!['irrigation', 'ventilation', 'lighting'].includes(target)
            || !['run', 'pause', 'auto'].includes(mode)
            || (probe && target !== 'irrigation')) return null;
        return { ...command, target, mode };
    }
    if (action === 'plant' && ['corn', 'lettuce', 'tomato'].includes(crop)) return { ...command, crop };
    return ['fertilize', 'harvest', 'clear'].includes(action) ? command : null;
}

function validSubscription(value) {
    if (value === null) return true;
    if (!record(value) || typeof value.endpoint !== 'string' || value.endpoint.length > 2048 ||
        typeof value.keys?.p256dh !== 'string' || !/^[\w-]{87}=?$/.test(value.keys.p256dh) ||
        typeof value.keys?.auth !== 'string' || !/^[\w-]{22}={0,2}$/.test(value.keys.auth)) return false;
    let u;
    try { u = new URL(value.endpoint); } catch { return false; }
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && !u.hash &&
        (['fcm.googleapis.com', 'updates.push.services.mozilla.com'].includes(u.hostname)
            || u.hostname.endsWith('.push.apple.com') || u.hostname.endsWith('.notify.windows.com'));
}

async function relay(db, route, body, now) {
    const statement = (sql, ...args) => db.prepare(sql).bind(...args);
    const activeSince = now - sessionLife;
    const farm = await digest('farm', body.farm);
    const phone = await digest('phone', body.phone);

    if (route === 'open') {
        const code = await digest('code', body.code);
        if (!farm || !code) return fail(400, 'Invalid pairing request.');
        // A new code immediately revokes this desktop's previous phone. A
        // collision must never displace another desktop's pending invitation.
        const [, result] = await db.batch([
            statement(`DELETE FROM pairings WHERE updated <= ? OR (code IS NOT NULL AND updated <= ?)
                OR (code LIKE 'pin:%' AND updated <= ?)`, activeSince, now - codeLife, now - pinLife),
            statement(`INSERT INTO pairings (farm, code, updated)
                SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM pairings WHERE code = ?2 AND farm <> ?1)
                ON CONFLICT (farm) DO UPDATE SET code = ?2, updated = ?3, phone = NULL, run = NULL,
                    data = NULL, subscription = NULL, command = NULL, deadline = NULL, ack = NULL`,
                farm, code, now),
        ]);
        return result.meta.changes ? ok() : fail(409, 'Generate another code.');
    }
    if (route === 'pair') {
        const code = await digest('code', body.code);
        if (!phone || !code) return expired();
        if (code.startsWith('pin:')) {
            const invite = await statement(`UPDATE OR IGNORE pairings SET phone = ?
                WHERE code = ? AND updated > ? AND phone IS NULL
                AND NOT EXISTS (SELECT 1 FROM pairings WHERE phone = ?)
                RETURNING code, phone, updated`, 'pending:' + phone, code, now - pinLife, phone).first();
            return invite ? reply({ pending: true, confirm: await comparison(invite) }) : expired();
        }
        const result = await statement(`UPDATE OR IGNORE pairings SET phone = ?, code = NULL, updated = ?
            WHERE code = ? AND updated > ? AND phone IS NULL
            AND NOT EXISTS (SELECT 1 FROM pairings WHERE phone = ?)`,
            phone, now, code, now - codeLife, 'pending:' + phone).run();
        return result.meta.changes ? ok() : expired();
    }
    if (route === 'approve') {
        if (!farm || typeof body.confirm !== 'string' || !/^\d{3}$/.test(body.confirm)) return expired();
        const invite = await statement(`SELECT code, phone, updated FROM pairings WHERE farm = ?
            AND code LIKE 'pin:%' AND phone LIKE 'pending:%' AND updated > ?`, farm, now - pinLife).first();
        if (!invite || await comparison(invite) !== body.confirm) return expired();
        // Recheck all fields in the write so cancellation or rotation wins a race.
        const result = await statement(`UPDATE OR IGNORE pairings SET code = NULL, phone = ?, updated = ?
            WHERE farm = ? AND code = ? AND phone = ? AND updated = ?`,
            invite.phone.slice('pending:'.length), now, farm, invite.code, invite.phone, invite.updated).run();
        return result.meta.changes ? ok() : expired();
    }
    if (route === 'close') {
        if (!!farm === !!phone) return expired();
        const result = await statement('DELETE FROM pairings WHERE farm = ? OR phone = ? OR phone = ?',
            farm, phone, phone && 'pending:' + phone).run();
        return result.meta.changes ? ok() : expired();
    }
    if (route === 'sync') {
        if (!farm) return expired();
        const { data, ack } = body;
        if (data !== null && (!record(data) || !validRun(data.run) || !Array.isArray(data.areas)
            || data.areas.length > areas.length || data.areas.some(area => !areas.includes(area?.controller))
            || !Array.isArray(data.alerts) || !Number.isFinite(data.at)))
            return fail(400, 'Invalid farm snapshot.');
        if (ack != null && (!record(ack) || !validId(ack.id) || typeof ack.ok !== 'boolean'
            || typeof ack.message !== 'string' || ack.message.length > 512))
            return fail(400, 'Invalid farm reply.');

        // Keep last readings when stopped, but instantly disable commands. Only
        // the pending ID can acknowledge a command. An old run cannot receive it.
        const result = await statement(`UPDATE pairings SET updated = ?1, run = ?2, data = coalesce(?3, data),
            ack = CASE WHEN json_extract(command, '$.id') = ?4 THEN ?5 ELSE ack END,
            command = CASE WHEN run = ?2 AND deadline > ?1
                AND json_extract(command, '$.id') IS NOT ?4 THEN command END
            WHERE farm = ?6 AND phone IS NOT NULL AND code IS NULL AND updated > ?7
            RETURNING command, subscription`, now, data?.run ?? null, data && JSON.stringify(data),
            ack?.id ?? null, ack ? JSON.stringify({ id: ack.id, ok: ack.ok, message: ack.message }) : null,
            farm, activeSince).first();
        if (!result) {
            const waiting = await statement('SELECT code, phone, updated FROM pairings WHERE farm = ? AND code IS NOT NULL AND updated > ?',
                farm, now - codeLife).first();
            if (!waiting) return expired();
            if (waiting.code.startsWith('pin:')) {
                if (waiting.updated <= now - pinLife) return expired();
                if (waiting.phone) return reply({ paired: false, confirm: await comparison(waiting),
                    command: null, subscription: null });
            }
        }
        return reply({ paired: !!result, command: JSON.parse(result?.command ?? null),
            subscription: JSON.parse(result?.subscription ?? null) });
    }
    if (!phone) return expired();

    if (route === 'view') {
        const row = await statement(`SELECT code, phone, data, updated, run, ack, subscription IS NOT NULL AS subscribed
            FROM pairings WHERE (phone = ? AND updated > ?) OR (phone = ? AND updated > ?)`,
            phone, activeSince, 'pending:' + phone, now - pinLife).first();
        if (row?.code) return reply({ pending: true, confirm: await comparison(row) });
        return row ? reply({ data: JSON.parse(row.data), online: !!row.run && row.updated > now - liveWindow,
            ack: JSON.parse(row.ack), subscribed: !!row.subscribed }) : expired();
    }
    if (route === 'push') {
        const sub = body.subscription;
        if (!validSubscription(sub)) return fail(400, 'Unsupported notification subscription.');
        const encoded = sub && JSON.stringify({ endpoint: sub.endpoint,
            keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
        const result = await statement('UPDATE pairings SET subscription = ? WHERE phone = ? AND updated > ?',
            encoded, phone, activeSince).run();
        return result.meta.changes ? ok() : expired();
    }
    if (route === 'action') {
        const c = cleanCommand(body.command);
        if (!c) return fail(400, 'Invalid farm action.');
        // Enqueue and reserve the ID together. Concurrent requests cannot
        // overwrite a pending action or repeat one the farm has already seen.
        const [result] = await db.batch([
            statement(`UPDATE pairings SET command = ?, deadline = ?, ack = NULL
                WHERE phone = ? AND run = ? AND updated > ? AND (command IS NULL OR deadline <= ?)
                AND EXISTS (SELECT 1 FROM json_each(pairings.data, '$.areas') area
                    WHERE json_extract(area.value, '$.controller') = ?)
                AND NOT EXISTS (SELECT 1 FROM accepted_actions a WHERE a.farm = pairings.farm AND a.id = ?)`,
                JSON.stringify(c), now + liveWindow, phone, c.run, now - liveWindow, now, c.controller, c.id),
            statement(`INSERT OR IGNORE INTO accepted_actions(farm, id)
                SELECT farm, ?1 FROM pairings WHERE phone = ?2 AND json_extract(command, '$.id') = ?1`,
                c.id, phone),
        ]);
        if (result.meta.changes) return ok();
        const linked = await statement('SELECT 1 FROM pairings WHERE phone = ? AND updated > ?', phone, activeSince).first();
        return linked ? fail(409, 'Refresh the farm and wait for any pending action to finish.') : expired();
    }
    return fail(404, 'Unknown route.');
}

export async function onRequest({ request, env, params }) {
    if (request.method !== 'POST') return fail(405, 'POST required.');
    const origin = request.headers.get('Origin');
    if ((origin !== null && origin !== new URL(request.url).origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site')
        return fail(403, 'Use the SmartFarm app.');
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
        return fail(415, 'Send JSON.');
    const limit = params.route === 'sync' ? maxBytes : 4096;
    if (Number(request.headers.get('Content-Length')) > limit) return fail(413, 'Request too large.');
    let body;
    try {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let text = '', size = 0;
        for await (const chunk of request.body) {
            size += chunk.length;
            if (size > limit) return fail(413, 'Request too large.');
            text += decoder.decode(chunk, { stream: true });
        }
        body = JSON.parse(text + decoder.decode());
        if (!record(body)) return fail(400, 'Send a JSON object.');
    } catch { return fail(400, 'Invalid JSON.'); }
    try { return await relay(env.DB, params.route, body, Date.now()); }
    catch { return fail(503, 'Farm relay unavailable. Please retry.'); }
}
