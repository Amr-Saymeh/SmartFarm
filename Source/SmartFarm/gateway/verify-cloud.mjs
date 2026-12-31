import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { loadChannel } from './cloud.mjs';

const directory = resolve(process.argv[2] ?? '../../Saved/SmartFarm/Runtime');
const config = loadChannel(directory);
assert(config, 'The local ThingSpeak setup must be completed');

async function read(path, query = {}) {
    const url = new URL(`https://api.thingspeak.com/channels/${config.channelId}/${path}`);
    url.search = new URLSearchParams({ ...query, api_key: config.readKey });
    let response;
    try { response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000) }); }
    catch { throw new Error('Unable to reach the ThingSpeak HTTPS endpoint'); }
    assert(response.ok, `ThingSpeak read returned HTTP ${response.status}`);
    return response.json();
}

const latest = await read('feeds.json', { results: '20', status: 'true' });
assert.equal(String(latest.channel?.id), String(config.channelId));
assert(Array.isArray(latest.feeds), 'Expected a published ThingSpeak channel feed');
console.log(`ThingSpeak authorized channel ${config.channelId}. ${latest.feeds.length} recent entries available.`);
if (!process.argv.includes('--channel-only')) await verifyReceipts();

async function verifyReceipts() {
const lines = (await readFile(join(directory, 'cloud-accepted.ndjson'), 'utf8')).trim().split('\n');
const receipts = lines.map(line => JSON.parse(line)).filter(item => item.channelId === String(config.channelId));
assert(receipts.length > 1, 'Run the farm until at least two real measured uploads are accepted');
const verified = [];
for (const receipt of receipts.slice(-6)) {
    const entry = await read(`feeds/${receipt.entryId}.json`, { status: 'true' });
    assert.equal(entry.entry_id, receipt.entryId);
    assert.equal(entry.status, receipt.fields.status);
    const fields = Object.keys(receipt.fields).filter(key => /^field[1-57-8]$/.test(key));
    for (const key of fields) {
        assert(Math.abs(Number(entry[key]) - receipt.fields[key]) < 1e-5, `Field ${key} differs from the source`);
    }
    verified.push({ entryId: entry.entry_id, time: entry.created_at, state: entry.status,
        value: Object.fromEntries(fields.map(key => [key, Number(entry[key])])) });
}
const output = process.argv[3];
if (output) await writeFile(output, `${JSON.stringify({ count: latest.feeds.length, verified }, null, 2)}\n`);
console.log(`${verified.length} ThingSpeak readings matched the gateway's actual HTTPS uploads.`);
}
