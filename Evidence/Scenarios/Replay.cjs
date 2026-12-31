// Run with the portable Windows Node executable. The argument names the extracted demo.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const cp = require('node:child_process');
const assert = require('node:assert/strict');
const {setTimeout: sleep} = require('node:timers/promises');
const services = path.resolve(process.argv[2] || '.', 'Services');
const tools = path.join(services, 'portable', 'windows');
const gateway = path.join(services, 'gateway');
const {connect} = require('node:module').createRequire(path.join(gateway, 'package.json'))('mqtt');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smartfarm-test-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(windir|systemroot|comspec|path|pathext|temp|tmp|localappdata|appdata|programdata|programfiles|userprofile|os|processor_architecture|number_of_processors)$/i.test(k)));
env.FARM_RUNTIME_DIRECTORY = tmp;
const opts = {env, windowsHide:true, cwd:tmp, stdio:'ignore'};
const children = [];
let client;
function start(app, args) {
  const p = cp.spawn(app, args, opts);
  p.on('error', () => { p.failed = true; });
  children.push(p);
}
async function port() {
  const s = net.createServer();
  await new Promise((resolve,reject) => s.once('error',reject).listen(0,'127.0.0.1',resolve));
  const n = s.address().port;
  await new Promise(resolve => s.close(resolve));
  return n;
}
async function wait(label, test, ms=5000) {
  const end = Date.now() + ms;
  while (Date.now()<end) {
    for (const p of children) assert(!p.failed && p.exitCode===null, 'A local test service exited');
    const result = await test();
    if (result) return result;
    await sleep(70);
  }
  throw Error('Timeout waiting for '+label);
}
async function check() {
  // No connection to the running demo. All ports and MQTT accounts belong to this test.
  const broker = await port();
  let http = await port();
  while (http===broker) http = await port();
  const setup = cp.spawnSync(path.join(tools,'PowerShell-7.6.8/pwsh.exe'),
    ['-NonInteractive','-NoProfile','-File',path.join(services,'scripts/Setup-Farm.ps1'),
     '-CredentialsOnly','-RuntimeDirectory',tmp,'-MqttPort',String(broker),'-GatewayPort',String(http)],
    {...opts,timeout:120000});
  assert.equal(setup.status,0,'Local provisioning failed');
  const config = JSON.parse(fs.readFileSync(path.join(tmp,'broker.local.json')));
  assert.equal(config.gatewayPort,http);
  assert.equal(config.brokerPort,broker);
  start(path.join(tools,'Mosquitto/mosquitto.exe'),['-c',path.join(tmp,'mosquitto.conf')]);
  client = connect('mqtt://127.0.0.1:'+broker, {username:'gateway',password:config.passwords.gateway,reconnectPeriod:400});
  client.on('error',()=>{});
  const messages = new Map();
  client.on('message',(topic,data)=>{
    const packet=JSON.parse(data);
    if (packet.run==='class-test') messages.set(packet.seq+'/'+topic.slice('farm/east-field/'.length),packet);
  });
  await wait('local broker',()=>client.connected,15000);
  await client.subscribeAsync(['farm/east-field/sample','farm/east-field/decision','farm/east-field/+/temp']);
  start(process.execPath,[path.join(gateway,'server.mjs'),tmp]);
  start(process.execPath,[path.join(services,'firmware/native-controllers.js')]);

  const base='http://127.0.0.1:'+http;
  async function api(endpoint,sample) {
    const options=sample ? {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(sample)} : {};
    const r=await fetch(base+'/farm/v1/'+endpoint,{...options,signal:AbortSignal.timeout(4500)});
    assert(r.ok,endpoint+' returned '+r.status);
    return r.json();
  }
  await wait('Node-RED',async()=> (await api('health').catch(()=>null))?.broker==='online',315000);
  assert.equal((await api('health')).cloud,'disabled');
  const board=await fetch(base+'/farm-dashboard/');
  assert.equal(board.status,200);
  await board.text();
  const east=async()=> (await api('state')).controllers['field-east'];
  const history=async()=> (await api('history?controller=field-east&limit=60')).readings;
  const thresholds={soilOn:32,soilOff:42,heatOn:30,humidityOn:78,fireTempOn:55,tankMin:12};
  console.error('Dashboard',base+'/farm-dashboard/overview?area=field-east');
  const checks=[];
  // Moisture A, moisture B, requested water, controller reason, expected warning, overrides.
  const cases=[
    ['Normal',55,54,false,'idle'],
    ['Dry',19,20,true,'dry_soil'],
    ['Between limits',36,38,true,'watering_until_target'],
    ['Wet again',44,46,false,'soil_target_reached'],
    ['One missing',null,19,true,'dry_soil','soil_probe_a_fault'],
    ['Disagreement',15,70,false,'soil_unverified','soil_probe_disagreement'],
    ['Low reservoir',19,20,false,'water_lockout','tank_low',{tankPct:6}],
    ['Failed pump',19,20,false,'equipment_lockout','irrigation_equipment_fault',{pump:false}],
    ['Rain',19,20,false,'rain_pause',null,{rainMmH:4}],
    ['Recovered',19,20,true,'dry_soil']
  ];
  let seq=0;
  for (const [test,soilA,soilB,expected,reason,warning,overrides={}] of cases) {
    const {pump=true,tankPct=80,rainMmH=0}=overrides;
    const sensor={soilA,soilB,tankPct,rainMmH,temperatureC:24,humidityPct:null,sunPct:74,flowLpm:0};
    const probes=[soilA,soilB].map((moisturePct,i)=>({
      id:'field-east-probe-0'+(i+1),moisturePct,temperatureC:i?26:22,
      nitrogenMgKg:40,phosphorusMgKg:23,potassiumMgKg:60,crop:'none',
      growthPct:0,healthPct:100,state:'empty',fault:moisturePct===null?'offline':''
    }));
    const sample={v:1,run:'class-test',seq:++seq,controller:'field-east',thresholds,sensor,probes,
      equipment:{pump,irrigation:true,ventilation:true,lighting:true}};
    const reply=await api('samples',sample);
    assert(reply.accepted && reply.broker==='online');
    const state=await wait(test,async()=>{
      const row=await east();
      return row.status==='online' && row.decision?.seq===seq && row;
    });
    const d=state.decision;
    await wait('MQTT packets',()=>['sample','decision','1/temp','2/temp'].every(t=>messages.has(seq+'/'+t)));
    assert.equal(messages.get(seq+'/sample').sensor.soilA,soilA);
    assert.equal(messages.get(seq+'/decision').actuators.irrigation,expected);
    assert.equal(messages.get(seq+'/1/temp').value,22);
    assert.equal(messages.get(seq+'/2/temp').value,26);
    assert.equal(d.actuators.irrigation,expected,test);
    assert.equal(d.reason,reason,test);
    if (warning) assert(d.warnings.includes(warning),test);
    // Wait for the gateway's real two-second history sampling interval before advancing.
    const logged=await wait('history '+seq,async()=> (await history()).find(h=>h.sample.seq===seq));
    assert.equal(logged.sample.sensor.soilA,soilA);
    assert.equal(logged.sample.sensor.soilB,soilB);
    assert.equal(logged.sample.sensor.temperatureC,24);
    checks.push({seq,test,soilA,soilB,tankPct,pump,rainMmH,expected,observed:d.actuators.irrigation,
      reason:d.reason,warnings:d.warnings,source:state.source,loggedUtc:new Date(logged.at).toISOString()});
    console.error('PASS',seq,test,d.reason);
  }
  await sleep(5300);
  const expired=await east();
  assert.equal(expired.decision,null);
  assert.notEqual(expired.status,'online');
  const rows=await history();
  assert.equal(rows.length,cases.length);
  const dir=path.join(tmp,'history');
  const disk=fs.readdirSync(dir).filter(f=>f.endsWith('.ndjson')).flatMap(f=>
    fs.readFileSync(path.join(dir,f),'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line)));
  assert.deepEqual(disk.map(d=>d.sample.seq),checks.map(r=>r.seq));
  const record = JSON.stringify({scope:'Injected East field readings, HTTP to Node-RED, authenticated Mosquitto, native C++ controller. No Unreal physics or external cloud in this test.',
    thresholds,checks,history:{httpRows:rows.length,diskRows:disk.length,dashboardHttp:board.status},
    mqtt:{matchedSequences:seq,topics:['sample','decision','1/temp','2/temp'].map(t=>'farm/east-field/'+t)},
    extraWaitAfterLastHistoryRowMs:5300,expectedAfterSilence:'No usable decision',afterSilence:{status:expired.status,decision:expired.decision}},null,2);
  if (process.argv.includes('--demo')) console.error('10/10 checks passed. Starting the probe replay.');
  else console.log(record);
  // Optional visual replay after the scored checks. Feed back the actual decision
  // into a simple moisture and flow fixture so the gauges update as the class watches.
  if (process.argv.includes('--demo')) {
    // In-range bias shifts the mean before a blatant failure is signalled.
    // This repeats on an isolated MQTT broker. No requests reach a running game.
    const stages = [
      // seconds, raw A, B, probe flag, expected valve, stage
      [ 6, 26, 28, '',      true,  'Start watering' ],
      [ 6, 36, 38, '',      true,  'Healthy pair' ],
      [ 6, 56, 38, '',      false, 'Unflagged bias' ],
      [12,120, 38, 'drift', false, 'Out of range' ],
      [ 6, 36, 38, '',      false, 'Recovered' ]
    ];
    let tank=84;
    console.error('Open',base+'/farm-dashboard/overview?area=field-east');
    console.error('Three-minute drift demonstration. Inspect Sensor checks for East field.');
    for(let cycle=1;cycle<=5;cycle++) for(const [duration,rawA,soilB,fault,expected,label] of stages) {
      for(let second=0;second<duration;second++){
        const started=Date.now();
        const water=(await east()).decision?.actuators.irrigation===true;
        tank-=water?0.35:0;
        const sensor={soilA:fault?null:rawA,soilB,tankPct:tank,rainMmH:0,temperatureC:24,
          humidityPct:null,sunPct:74,flowLpm:water?22:0,nitrogenMgKg:40,phosphorusMgKg:23,potassiumMgKg:60};
        const probes=[rawA,soilB].map((moisturePct,i)=>({
          id:'field-east-probe-0'+(i+1),moisturePct,temperatureC:i?26:22,nitrogenMgKg:40,
          phosphorusMgKg:23,potassiumMgKg:60,crop:'none',growthPct:0,healthPct:100,state:'empty',fault:i?'':fault
        }));
        const r=await api('samples',{v:1,run:'class-test',seq:++seq,controller:'field-east',thresholds,sensor,probes,
          equipment:{pump:true,irrigation:true,ventilation:true,lighting:true}});
        assert(r.accepted && r.broker==='online');
        const d=await wait(label,async()=>{
          const row=await east();
          return row.status==='online' && row.decision?.seq===seq && row.decision;
        });
        assert.equal(d.actuators.irrigation,expected,label);
        if (!second || (fault && second===1)) console.error(
          'Cycle',cycle,'seq',seq,label,'A',rawA,'B',soilB,'mean',(rawA+soilB)/2,'water',d.actuators.irrigation,d.reason,d.warnings);
        await sleep(Math.max(0,1000-(Date.now()-started)));
      }
    }
  }
}
check().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(async()=>{
  client?.end(true);
  for(const p of children.reverse()) if(p.exitCode===null) p.kill();
  await sleep(600);
  // This fresh directory contains only ephemeral test services and their temporary keys.
  if(path.dirname(tmp)===path.resolve(os.tmpdir()) && /^smartfarm-test-[A-Za-z0-9]+$/.test(path.basename(tmp)))
    fs.rmSync(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:400});
});
