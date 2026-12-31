import { randomBytes, randomInt } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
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

export function snapshot(farm, now, pushKey) {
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
    return { at:now, run, fires:farm.mobile?.fires?.filter(f=>f.run===run) ?? [],
        pushIssue:!!farm.mobile?.pushIssue, areas:areas.map(({ equipment, thresholds, decision, ...a }) => {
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
        let urgent = sample.mobileAck?.id && this.pending?.command.id===sample.mobileAck.id;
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
        if (!item || !this.identity || Date.now() >= item.until) return;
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
            const data = snapshot(this.farm, Date.now(), identity.keys.publicKey);
            // Nothing leaves the PC until the owner requests pairing. Idle farms stop polling.
            if (!data && !this.wasLive && this.paired && !this.failed) return;
            const item = this.pending?.command;
            const last = item && this.farm.controllers.get(item.controller)?.sample?.mobileAck;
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

export async function mountMobile(app, farm, directory, origin) {
    const bridge = new PhoneBridge(farm, join(directory, 'phone.local.json'));
    await bridge.load();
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
        if (bridge.editing) return res.sendStatus(409);
        const changing=['open','close','approve'].includes(action);
        if (changing) bridge.editing = true;
        try {
            if (action === 'open') {
                if (bridge.paired) return res.sendStatus(409);
                await bridge.open();
            }
            if (action === 'approve') {
                let json='';
                for await (const chunk of req) {
                    json+=chunk;
                    if (json.length>128) return res.sendStatus(400);
                }
                await bridge.approve(JSON.parse(json).confirm);
            }
            if (action==='test') {
                if (!bridge.paired || !bridge.subscription) return res.sendStatus(409);
                await bridge.deliver(bridge.identity.keys,bridge.subscription,[{
                    id:'test',title:'SmartFarm test',text:'Notifications are working on this phone.'
                }]);
                bridge.pushIssue=false;
            }
            if (action === 'close') await bridge.close();
            const confirm = bridge.expires>Date.now() ? bridge.confirm : null;
            const code = bridge.expires>Date.now() && !confirm ? bridge.code : null;
            const qr = code ? await tools.qr(site+'/#pair='+code,{type:'svg',margin:3}) : null;
            res.json({ code, qr, confirm, expires:bridge.expires, paired:!!bridge.paired, failed:!!bridge.failed,
                subscribed:!!bridge.subscription, pushIssue:!!bridge.pushIssue,
                live:!!snapshot(farm,Date.now(),null) });
        } catch { res.status(502).json({error:'Could not reach SmartFarm Pocket. Check your connection and try again.'}); }
        finally { if(changing) {bridge.editing = false;bridge.wake();} }
    });
    setInterval(() => { void bridge.tick().catch(()=>{}); }, 1400).unref();
    return bridge;
}
