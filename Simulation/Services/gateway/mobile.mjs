import { randomBytes, randomInt } from 'node:crypto';
import { readdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { mobileAlerts } from './mobile-alerts.mjs';
import { topicRoot } from './protocol.mjs';
import tools from './mobile-tools.cjs';

const site = 'https://smartfarm-pocket.pages.dev';
const names = { 'field-east':'East field', 'field-west':'West field', 'field-barn':'Barn field',
    greenhouse:'Main house', 'greenhouse-nursery':'Nursery' };

async function relay(route, body) {
    const r = await fetch(site + '/api/' + route, { method:'POST', redirect:'error',
        headers:{'content-type':'application/json'}, body:JSON.stringify(body), signal:AbortSignal.timeout(6500) });
    if (!r.ok) throw Object.assign(new Error('Phone service unavailable'), { status:r.status });
    return r.json();
}

export function snapshot(farm, now, pushKey, device = farm.mobile) {
    const rows = Object.entries(farm.health(true).controllers)
        .filter(([, row]) => row.sample?.controls && now - row.updatedAt < 4500);
    if (!rows.length) return null;
    const run = rows.reduce((a,b) => a[1].updatedAt > b[1].updatedAt ? a : b)[1].sample.run;
    const areas = rows.filter(([,row]) => row.sample.run === run).map(([controller, row]) => {
        const { sensor, probes = [], controls, sprinklers = [], equipment, thresholds, fireActive, fireSequence } = row.sample;
        return { controller, name:names[controller], sensor, probes, controls, sprinklers, equipment,
            thresholds, fireActive, fireSequence, decision:row.decision, status:row.status };
    });
    const alerts = mobileAlerts(areas);
    // The dashboard and phone share Node-RED's MQTT wildcard averages. Detect
    // fires above using the hottest reading, before applying display means.
    return { at:now, run, fires:device?.fires?.filter(f=>f.run===run) ?? [],
        pushIssue:!!device?.pushIssue, areas:areas.map(({ equipment, thresholds, decision, ...a }) => {
        const state = farm.controllers.get(a.controller);
        const sensor = state?.means && farm.broker ? farm.displaySample(state).sensor : a.sensor;
        return { ...a, sensor, reason:decision?.reason };
    }), alerts, pushKey };
}

// A subscription is supplied by a remote browser. Only send to known HTTPS push services.
export function safePush(sub) {
    if (typeof sub?.endpoint !== 'string' || !/^[\w-]{87}=?$/.test(sub.keys?.p256dh) ||
        !/^[\w-]{22}={0,2}$/.test(sub.keys?.auth)) return false;
    try {
        const url = new URL(sub.endpoint);
        return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash &&
            (['fcm.googleapis.com','updates.push.services.mozilla.com'].includes(url.hostname) ||
             url.hostname.endsWith('.push.apple.com') || url.hostname.endsWith('.notify.windows.com'));
    } catch { return false; }
}

function notify(keys, subscription, alerts) {
    if (!alerts.length || !safePush(subscription)) throw Error('Invalid subscription');
    const alert = alerts[0];
    const text = alert.text + (alerts.length > 1 ? ' (+' + (alerts.length - 1) + ' more)' : '');
    return tools.push.sendNotification(subscription, JSON.stringify({ title:alert.title, text, id:alert.id }), {
        TTL:120, urgency:alert.kind==='fire'?'high':'normal', timeout:6000, vapidDetails:{ subject:site+'/', ...keys },
    });
}

export class PhoneBridge {
    constructor(farm, file, call = relay, deliver = notify) {
        this.farm = farm;
        this.file = file;
        this.call = call;
        this.deliver = deliver;
        this.fires = [];
        this.sequences = new Map();
        this.outbox = new Map();
        this.previous = new Set();
        this.sentAt = new Map();
        this.retry = 0;
    }
    async load() {
        try {
            const identity = JSON.parse(await readFile(this.file, 'utf8'));
            if (/^[a-f0-9]{64}$/.test(identity.farm) && identity.keys?.privateKey) this.identity = identity;
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('Unable to restore phone pairing. Use /farm/phone to pair again.');
        }
    }
    async open() {
        const identity = this.identity || { farm:randomBytes(32).toString('hex'), keys:tools.push.generateVAPIDKeys() };
        let code;
        for (let i=0; i<5; i++) {
            code = String(randomInt(10000)).padStart(4,'0');
            try { await this.call('open',{farm:identity.farm,code}); break; }
            catch (e) { if (e.status!==409 || i===4) throw e; }
        }
        await writeFile(this.file+'.tmp', JSON.stringify(identity), {mode:0o600});
        await rename(this.file+'.tmp', this.file);
        this.identity = {...identity};
        this.pending = null;
        this.paired = this.failed = false;
        this.code = code;
        this.confirm = this.subscription = null;
        this.expires = Date.now()+120000;
        this.fires = [];
        this.sequences.clear();
        this.outbox.clear();
        this.pushIssue = false;
        this.retry = 0;
        this.previous.clear();
        this.sentAt.clear();
        this.wasLive = false;
    }
    async approve(confirm) {
        if (!this.identity || !this.confirm || this.confirm!==confirm || Date.now()>=this.expires)
            throw Error('Stale confirmation');
        await this.call('approve',{farm:this.identity.farm,confirm});
        this.code=this.confirm=null;
        this.paired=true;
        this.wasLive=true;
    }
    async close(remote = true) {
        if (remote && this.identity) {
            try { await this.call('close', { farm:this.identity.farm }); }
            catch (e) { if (e.status !== 401) throw e; }
        }
        this.identity = this.pending = this.code = null;
        this.confirm = this.subscription = null;
        this.outbox.clear();
        this.paired = this.failed = false;
        await unlink(this.file).catch(e=>{ if(e.code!=='ENOENT') throw e; });
    }
    // A fire can start and end within a single cloud poll. Keep a bounded
    // incident list from the game sequence counter, independent of temperature.
    observe(sample, now) {
        if (!this.identity) return;
        const { controller, run, fireActive, fireSequence:n } = sample;
        const item = this.pending;
        let urgent = item && !item.ack && sample.mobileAck?.id===item.command.id &&
            controller===item.command.controller && run===item.command.run;
        // Hold onto this phone's result even if another phone gets a reply
        // from the same field before the relay has finished syncing.
        if (urgent) item.ack = sample.mobileAck;
        if (Number.isSafeInteger(n)) {
            const prev = this.sequences.get(controller);
            const before = prev?.run===run ? prev.n : 0;
            this.sequences.set(controller,{run,n});
            const newest = this.fires.find(f=>f.controller===controller && f.run===run);
            if (newest?.active && (!fireActive || n!==before)) newest.active=false;
            if (n>before && (prev?.run===run || fireActive || sample.seq===1)) {
                const first = prev?.run===run ? Math.max(before+1,n-11) : n;
                for (let i=first;i<=n;i++) {
                    this.fires.unshift({id:controller+':fire:'+i,controller,name:names[controller],
                        run,at:now,active:i===n && fireActive});
                }
                this.fires.length=Math.min(12,this.fires.length);
                urgent=true;
            }
        }
        if (urgent && this.paired) this.wake();
    }
    wake() {
        if (this.busy) {this.again=true;return;}
        queueMicrotask(()=>void this.tick().catch(()=>{}));
    }
    pushUpdates(data, subscription) {
        const now=Date.now();
        if (this.subscription?.endpoint!==subscription?.endpoint) {
            this.pushIssue=false;
            this.outbox.clear();
        }
        this.subscription=subscription;
        const recent = data.fires.filter(f=>now-f.at<120000 && !f.active).map(f=>({
            id:f.id,kind:'fire',title:'Fire detected',text:f.name+' · The fire is already out.'
        }));
        const alerts=[...data.alerts,...recent];
        for (const [key,time] of this.sentAt) if (now-time>120000) this.sentAt.delete(key);
        for (const a of alerts) {
            const key=data.run+':'+a.id;
            if (this.outbox.has(key)) this.outbox.get(key).alert=a;
            if (!subscription || this.previous.has(key) || this.outbox.has(key)) continue;
            if (a.kind!=='fire' && now-(this.sentAt.get(key)??0)<60000) continue;
            this.outbox.set(key,{alert:a,attempt:0,next:now,expires:now+120000});
        }
        this.previous=new Set(alerts.map(a=>data.run+':'+a.id));
        for (const [key,item] of this.outbox) {
            if (item.expires<=now || !this.previous.has(key)) {this.outbox.delete(key);continue;}
            if (item.next>now || item.sending) continue;
            item.sending=true;
            const group=[item];
            // Group ordinary sensor alerts, but give every fire its own push.
            if (item.alert.kind!=='fire') {
                for (const [k,other] of this.outbox) {
                    if (other.sending || other.alert.kind==='fire' || other.next>now || !this.previous.has(k)) continue;
                    other.sending=true;
                    group.push(other);
                }
            }
            void this.sendGroup(group, subscription, data.run);
        }
    }
    async sendGroup(group, subscription, run) {
        const identity=this.identity;
        let failure;
        try { await this.deliver(identity.keys,subscription,group.map(i=>({...i.alert,id:run+':'+i.alert.id}))); }
        catch(e) { failure=e; }
        if (this.identity!==identity || this.subscription?.endpoint!==subscription.endpoint) return;
        this.pushIssue=!!failure;
        for (const item of group) {
            const key=run+':'+item.alert.id;
            if (this.outbox.get(key)!==item) continue;
            if (failure && ![400,401,403,404,410].includes(failure.statusCode) && ++item.attempt<3) {
                item.sending=false;
                item.next=Date.now()+2000*item.attempt;
            } else {
                this.outbox.delete(key);
                if (!failure) this.sentAt.set(key, Date.now());
            }
        }
        if (failure) console.warn('Mobile notification failed. Check phone permissions.',Number(failure.statusCode)||'network');
    }
    currentCommand() {
        const item = this.pending;
        if (!item || item.ack || !this.identity || Date.now() >= item.until) return;
        const row = this.farm.controllers.get(item.command.controller);
        if (!row?.sample || row.sample.run !== item.command.run || Date.now()-row.sampleAt>=4500 ||
            row.sample.mobileAck?.id === item.command.id) return;
        return item.command;
    }
    // Read-only trace for a Node-RED MQTT In / Debug pair. Broker messages
    // here cannot authorize a command or expose pairing credentials.
    trace(command, ack) {
        if (!this.farm.broker || !this.farm.client?.connected) return;
        const topic = topicRoot(command.controller) + '/mobile/' + (ack ? 'result' : 'request');
        this.farm.client.publish(topic, JSON.stringify(ack || command), { qos:0, retain:false });
    }
    async tick() {
        const identity = this.identity;
        if (!identity || this.busy || this.editing || Date.now() < this.retry) return;
        this.busy = true;
        try {
            const data = snapshot(this.farm, Date.now(), identity.keys.publicKey, this);
            // Nothing leaves the PC until the owner requests pairing. Idle farms stop polling.
            if (!data && !this.wasLive && this.paired && !this.failed) return;
            const item = this.pending?.command;
            const last = this.pending?.ack ?? (item && this.farm.controllers.get(item.controller)?.sample?.mobileAck);
            const ack = last && last.id === item.id ? last : null;
            const reply = await this.call('sync',{ farm:identity.farm, data:this.paired ? data : null, ack });
            if (identity !== this.identity || this.editing) return;
            this.failed = false;
            this.paired = reply.paired;
            this.wasLive = !!data;
            if (!reply.paired) {
                this.confirm=reply.confirm||null;
                return;
            }
            this.confirm=null;
            this.code = null;
            const command = reply.command;
            if (ack) this.trace(item, ack);
            if (!command || command.run !== data?.run) this.pending = null;
            else if (command.id !== item?.id) {
                this.pending = {command,until:Date.now()+6000};
                this.trace(command);
            }
            if (data) this.pushUpdates(data,reply.subscription);
            else this.subscription = reply.subscription; // Keep the device status accurate while the farm is idle.
        } catch (e) {
            if (identity !== this.identity || this.editing) return;
            if (e.status === 401) await this.close(false);
            else { this.failed = true; this.retry = Date.now()+8000; }
        } finally {
            this.busy = false;
            if(this.again){this.again=false;this.wake();}
        }
    }
}

// Each approval gets an independent relay identity and push subscription.
// Only the local gateway combines them into one farm. Never expose keys to the PC page.
const conflict = () => Object.assign(new Error('Phone list changed'), { status:409 });

export class PhoneHub {
    constructor(farm, directory, call = relay, deliver = notify) {
        this.farm = farm;
        this.directory = directory;
        this.call = call;
        this.deliver = deliver;
        this.devices = new Map();
    }
    device(number) {
        // Keep the original filename and keys for the first phone.
        const file = number === 1 ? 'phone.local.json' : 'phone-' + number + '.local.json';
        const bridge = new PhoneBridge(this.farm, join(this.directory,file), this.call, this.deliver);
        // Never use a reusable slot number or a secret for a UI action.
        return { id:randomBytes(12).toString('hex'), name:'Phone '+number, number, bridge };
    }
    async load() {
        for (const file of await readdir(this.directory)) {
            const match = /^phone(?:-([1-9]\d*))?\.local\.json$/.exec(file);
            if (!match || match[1]==='1') continue;
            const device = this.device(Number(match[1] || 1));
            await device.bridge.load();
            if (device.bridge.identity) this.devices.set(device.id,device);
        }
    }
    observe(sample, now) {
        for (const {bridge} of this.devices.values()) bridge.observe(sample,now);
    }
    currentCommand() {
        // Unreal accepts one command per poll. Service the oldest live request
        // until its result arrives, then immediately offer the next one.
        let first;
        for (const {bridge} of this.devices.values()) {
            if (bridge.currentCommand() && (!first || bridge.pending.until < first.until))
                first = bridge.pending;
        }
        return first?.command;
    }
    async tick() {
        await Promise.all([...this.devices.values()].map(async ({id,bridge}) => {
            await bridge.tick();
            if (!bridge.identity && !bridge.editing) this.devices.delete(id);
        }));
    }
    status() {
        const phones = [];
        let invite = null;
        const now = Date.now();
        for (const {id,name,bridge} of this.devices.values()) {
            if (!bridge.identity) continue;
            const failed = !!bridge.failed;
            if (bridge.code && !bridge.paired) {
                if (bridge.expires > now) invite = {id,name,failed,expires:bridge.expires,
                    confirm:bridge.confirm,code:bridge.confirm ? null : bridge.code,
                    qr:bridge.confirm ? null : bridge.qr};
                continue;
            }
            phones.push({id,name,failed,paired:!!bridge.paired,subscribed:!!bridge.subscription,
                pushIssue:!!bridge.pushIssue});
        }
        phones.sort((a,b)=>a.name.localeCompare(b.name,'en',{numeric:true}));
        return { phones, invite, live:!!snapshot(this.farm,now,null),
            paired:phones.some(p=>p.paired), subscribed:phones.some(p=>p.subscribed) };
    }
    async action(action, body={}) {
        if (action==='status') return this.status();
        if (this.editing) throw conflict();
        this.editing = true;
        let bridge;
        try {
            if (action==='open') {
                if (this.status().invite) throw conflict();
                const used = new Set([...this.devices.values()].map(d=>d.number));
                let number = 1;
                while (used.has(number)) number++;
                const device = this.device(number);
                bridge = device.bridge;
                await bridge.open();
                this.devices.set(device.id,device);
                bridge.qr = await tools.qr(site+'/#pair='+bridge.code,{type:'svg',margin:3});
            } else {
                bridge = this.devices.get(body?.id)?.bridge;
                if (!bridge?.identity) throw conflict();
                bridge.editing = true;
                if (action==='approve') {
                    if (!bridge.confirm || bridge.confirm!==body.confirm || Date.now()>=bridge.expires) throw conflict();
                    await bridge.approve(body.confirm);
                } else if (action==='close') {
                    await bridge.close();
                    this.devices.delete(body.id);
                } else if (action==='test') {
                    if (!bridge.paired || !bridge.subscription) throw conflict();
                    await bridge.deliver(bridge.identity.keys,bridge.subscription,[{
                        id:'test',title:'SmartFarm test',text:'Notifications are working on this phone.'
                    }]);
                    bridge.pushIssue=false;
                } else throw conflict();
            }
            return this.status();
        } finally {
            this.editing = false;
            if (bridge) bridge.editing = false;
        }
    }
}

export async function mountMobile(app, farm, directory, origin) {
    const hub = new PhoneHub(farm,directory);
    await hub.load();
    const page = await readFile(new URL('./mobile.html',import.meta.url),'utf8');
    app.get('/farm/phone', (_, res) => res.set({
        'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'"
    }).type('html').send(page));
    app.post('/farm/phone/:action', async (req,res) => {
        res.set('Cache-Control','no-store');
        if (req.headers.origin !== origin) return res.sendStatus(403);
        const action = req.params.action;
        if (!['open','close','status','approve','test'].includes(action)) return res.sendStatus(404);
        try {
            let json='';
            for await (const chunk of req) {
                json+=chunk;
                if (json.length>256) return res.sendStatus(400);
            }
            res.json(await hub.action(action,JSON.parse(json || '{}')));
            if (action==='open' || action==='approve') void hub.tick().catch(()=>{});
        } catch (e) {
            if (e.status===409) return res.sendStatus(409);
            if (e instanceof SyntaxError) return res.sendStatus(400);
            res.status(502).json({error:'Could not reach SmartFarm Pocket. Check your connection and try again.'});
        }
    });
    setInterval(() => { void hub.tick().catch(()=>{}); }, 1400).unref();
    return hub;
}
