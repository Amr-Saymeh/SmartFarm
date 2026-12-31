const $ = id => document.getElementById(id)
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const icon = name => '<svg class="icon" aria-hidden="true"><use href="/icons.svg#'+name+'"/></svg>'
const num = (v, unit='', digits=0) => Number.isFinite(v) ? v.toFixed(digits)+unit : '—'
const number = id => Number(String(id).match(/\d+$/)?.[0]) || '?'
const title = name => escape(String(name).replaceAll('_',' ').replace(/^./, c=>c.toUpperCase()))
const clock = t => new Date(t).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'})
const average = values => {
  const valid = values.filter(Number.isFinite)
  return valid.length ? valid.reduce((a,b)=>a+b,0)/valid.length : null
}
const meter = (value,tone='') => '<div class="track '+tone+'"><i style="width:'+Math.min(100,Math.max(0,Number(value)||0))+'%"></i></div>'
const button = (label, action, cls='', disabled=false) => '<button type="button" class="'+cls+'" data-do="'+escape(action)+'" '+(disabled?'disabled':'')+'>'+label+'</button>'
const pages = {farm:['house','Farm'], crops:['sprout','Crops'], controls:['settings-2','Controls'], alerts:['bell','Alerts']}
const storeKey = 'smartfarm.phone'
let phone, pending, view, installPrompt, polling, busy, toastTimer, tab = location.hash==='#alerts' ? 'alerts':'farm'
let controller='', bed='', alarmHistory=[], firstView=true, samples=new Map()
const initialCode = location.hash.match(/^#pair=(\d{4}|[A-Za-z0-9]{12})$/)?.[1]
if (location.hash) history.replaceState(null,'','/')
try { phone=localStorage.getItem(storeKey) } catch {}
let pollTimer, waiting, gesture, lastViewedFire='', swipeEnd=0
const shortNames={'field-east':'East','field-west':'West','field-barn':'Barn',greenhouse:'Main','greenhouse-nursery':'Nursery'}
const area = () => view?.data?.areas.find(a=>a.controller===controller)
const available = () => !!view?.online && !pending && !busy
const standalone = () => navigator.standalone || matchMedia('(display-mode: standalone)').matches
const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const worker = 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').catch(()=>null) : Promise.resolve(null)
navigator.serviceWorker?.addEventListener('message',event=>{ if(phone && event.data==='alerts') navigate('alerts') })
window.addEventListener('beforeinstallprompt', e=>{ e.preventDefault(); installPrompt=e })
window.addEventListener('appinstalled',()=>{ installPrompt=null; $('sheet').close(); toast('SmartFarm installed'); header() })

async function api(route,body={}) {
  let response, data
  try {
    response=await fetch('/api/'+route,{method:'POST',cache:'no-store',redirect:'error',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({phone,...body}),signal:AbortSignal.timeout(8000)})
    data=await response.json()
  } catch { throw new Error('Connection lost. Check your internet and try again.') }
  if (!response.ok) throw Object.assign(new Error(data.error||'Please try again.'),{status:response.status})
  return data
}
function toast(text, bad=false){
  clearTimeout(toastTimer)
  $('toast').hidden=false
  $('toast').innerHTML=icon(bad?'circle-alert':'circle-check')+escape(text)
  $('toast').classList.toggle('error',bad)
  toastTimer=setTimeout(()=>$('toast').hidden=true,4300)
}
function header(){
  const tools = phone && !waiting ? '<span class="status '+(view?.online?'live':'')+'"><i></i>'+(view ? view.online?'Live':'Offline':'Syncing')+'</span>'+
    '<button data-do="settings" class="plain" aria-label="App settings">'+icon('smartphone')+'</button>' :
    standalone() ? '' : button(icon('download')+'Install','install','small')
  update($('tools'),tools)
}
function modal(heading,body) {
  const s=$('sheet')
  s.innerHTML='<div class="line"><h2 id="sheet-title">'+heading+'</h2><button data-do="dismiss" aria-label="Close" class="plain">'+icon('x')+'</button></div>'+body
  if (!s.open) s.showModal()
}
function settings(){
  modal('This phone','<p>Paired with SmartFarm. Disconnect to stop sharing readings and remove access for this phone.</p>'+
    (standalone()?'':button(icon('download')+'Install app','install','full'))+
    button(icon('unplug')+'Disconnect phone','confirm','full danger'))
}
async function install(){
  if (installPrompt){
    $('sheet').close()
    await installPrompt.prompt()
    installPrompt=null
  } else modal('Install SmartFarm','<p>Use your phone’s browser to add the app to your home screen.</p>'+
    '<h3>iPhone or iPad</h3><p>In Safari, tap Share '+icon('share')+', then Add to Home Screen. Open the new icon before pairing.</p>'+
    '<h3>Android</h3><p>In Chrome, open the menu and choose Install app or Add to Home screen.</p>'+
    button('Got it','dismiss','full primary'))
}
function pairPage(code='',message=''){
  header()
  $('tabs').hidden=true
  $('areas').hidden=true
  $('actionStatus').hidden=true
  const legacy=code.length===12
  $('main').className='pair'
  $('main').innerHTML='<div class="intro">'+
    '<div class="pairmark">'+icon('smartphone')+'<i></i><i></i><i></i>'+icon('sprout')+'</div>'+
    '<h1>Pair your farm</h1><p>Connect to the SmartFarm demo running on your computer.</p></div>'+
    '<form id="pair"><label for="code">'+(legacy?'Pairing code':'4-digit PIN')+'</label><input type="text" name="code" id="code" required autocomplete="one-time-code" spellcheck="false" '+(legacy?'maxlength="14"':'inputmode="numeric" placeholder="– – – –" maxlength="4"')+'>'+
    '<p class="problem" role="alert" id="problem"></p><button class="primary full" id="connect">'+icon('link-2')+'Connect to farm</button></form>'+
    '<section class="how"><h2>Where’s my code?</h2><ol>'+
    '<li>Start SmartFarm on your PC.</li><li>Open <b>Pair your phone</b> from the launcher and select <b>Create pairing code</b> or <b>Pair another phone</b>.</li><li>Enter the PIN within two minutes or scan the QR. Approve the phone on your PC.</li></ol></section>'+
    '<div class="footnote">'+icon('lock-keyhole')+'Each phone needs its own PIN and PC approval.</div>'
  $('problem').textContent=message
  const input=$('code')
  const format = value => !legacy ? value.replace(/\D/g,'').slice(0,4) : (value.toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,12).match(/.{1,4}/g)||[]).join(' ')
  input.value=format(code)
  input.oninput=()=>{
    const cursor=input.selectionStart
    const before=input.value.slice(0,cursor)
    input.value=format(input.value)
    if (cursor!=null) input.setSelectionRange(format(before).length,format(before).length)
    $('problem').textContent=''
  }
  $('pair').onsubmit=async event=>{
    event.preventDefault()
    const clean=input.value.replace(/\s/g,'')
    if(clean.length!==(legacy?12:4)){ $('problem').textContent=legacy?'Scan a fresh QR code.':'Enter all four digits.'; input.focus(); return }
    if (busy) return
    busy=true
    $('connect').disabled=true
    $('connect').textContent='Connecting…'
    const secret=Array.from(crypto.getRandomValues(new Uint8Array(32)),v=>v.toString(16).padStart(2,'0')).join('')
    try {
      const response=await api('pair',{phone:secret,code:clean})
      waiting=response.pending ? response.confirm : ''
      phone=secret
      try { localStorage.setItem(storeKey,phone) } catch { toast('Paired for this visit only.') }
      navigate('farm')
      poll()
    } catch (err) {
      $('problem').textContent=err.message
      $('connect').disabled=false
      $('connect').innerHTML=icon('link-2')+'Connect to farm'
    } finally { busy=false }
  }
}
async function disconnect(expired=false) {
  if (!expired) await api('close')
  try { localStorage.removeItem(storeKey) } catch {}
  phone=null; pending=view=null; waiting=null; lastViewedFire=''; firstView=true; alarmHistory=[]; samples.clear(); controller=bed=''
  $('sheet').close()
  pairPage('', expired?'Pairing expired or disconnected. Request a fresh code.':'')
  try { await (await (await worker)?.pushManager?.getSubscription())?.unsubscribe() } catch {}
}
function readings(a){
  const s=a.sensor
  const soil=average([s.soilA,s.soilB])
  const climate=a.controller.startsWith('greenhouse')
  const metric=(glyph,label,value,unit='',digits=0,bar='',tone='')=>
    '<div class="metric '+tone+'"><span>'+icon(glyph)+label+'</span><strong>'+num(value,'',digits)+'<small>'+unit+'</small></strong>'+bar+'</div>'
  const history=samples.get(a.controller)||[]
  const spark=history.length>1?'<svg class="spark" viewBox="0 0 140 20" preserveAspectRatio="none" aria-label="Recent soil moisture trend"><polyline points="'+
    history.map((point,i)=>i*140/(history.length-1)+','+(19-point*0.18)).join(' ')+'"/></svg>':''
  return '<section class="metrics">'+
    metric('droplets','Soil moisture',soil,'%',0,spark,'mint')+
    metric('thermometer','Temperature',s.temperatureC,'°C',1,'','gold')+
    metric('waves','Reservoir',s.tankPct,'%',0,meter(s.tankPct,'blue'),'blue')+
    metric('gauge','Water flow',s.flowLpm,' L/min',1)+
    (climate?metric('wind','Humidity',s.humidityPct,'%')+metric('sun','Daylight',s.sunPct,'%'):
      metric('cloud-rain','Rainfall',s.rainMmH,' mm/h',1)+metric('sprout','Planted',a.probes.filter(p=>p.crop!=='none').length,' / '+a.probes.length))+
    '</section>'+fertility(s)
}
function fertility(s){
  return '<section class="card"><div class="line"><h2>Soil nutrients</h2><small>mg/kg</small></div><div class="npk">'+
    [['Nitrogen',15],['Phosphorus',8],['Potassium',20]].map(([name,limit])=>{
      const value=s[name.toLowerCase()+'MgKg']
      const low=Number.isFinite(value)&&value<=limit
      return '<div class="'+(low?'warning':'')+'"><small>'+name+'</small><strong>'+num(value,'',1)+'</strong>'+ (low?' Low':'')+'</div>'
    }).join('')+'</div></section>'
}
function probes(a){
  return '<section class="card"><div class="line"><h2>Field probes</h2><small>'+a.probes.length+' points</small></div>'+
    a.probes.map(p=>button(icon('sprout')+'<b>Probe '+number(p.id)+'</b><span class="'+(p.fault?'warning':'')+'">'+
      (p.fault?title(p.fault):num(p.moisturePct,'%')+' · '+num(p.temperatureC,'°C',1))+'</span>'+icon('chevron-right'),'probe:'+p.id,'item')).join('')+'</section>'
}
function bedOptions(a) {
  const all=!bed
  const selected=a.probes.find(p=>p.id===bed)
  return '<div class="selectrow"><label for="bed">Apply to</label><select id="bed"><option value="">All beds ('+a.probes.length+')</option>'+
    a.probes.map(p=>'<option value="'+escape(p.id)+'" '+(bed===p.id?'selected':'')+'>Bed '+number(p.id)+' · '+title(p.state)+'</option>').join('')+
    '</select>'+icon('chevron-down')+'</div>'+
    (all||!selected?'': '<section class="card"><div class="line"><h2>Probe '+number(selected.id)+'</h2><small class="'+(selected.fault?'warning':'')+'">'+
      (selected.fault?title(selected.fault):'Connected')+'</small></div><p>'+num(selected.moisturePct,'%')+' moisture · '+num(selected.temperatureC,' °C',1)+
      (Number.isFinite(selected.humidityPct)?' · '+num(selected.humidityPct,'%')+' humidity':'')+'</p></section>'+fertility(selected))
}
function crops(a) {
  const plots=a.probes.filter(p=>!bed||p.id===bed)
  const count=state=>plots.filter(p=>p.state===state).length
  const empty=count('empty')
  const ready=count('ready')
  const off=!available()||!plots.length
  return bedOptions(a)+'<section class="card"><div class="line"><h2>Plant crops</h2><small>'+empty+' empty</small></div><div class="seeds">'+
    [['salad','lettuce',25],['wheat','corn',40],['cherry','tomato',55]].map(([symbol,name,seconds])=>
      button(icon(symbol)+title(name)+'<small>'+seconds+' sec</small>','plant:'+name,'seed '+name,off||!empty)).join('')+
    '</div><div class="two">'+button(icon('flask-conical')+'Fertilize','fertilize','',off)+
    button(icon('shovel')+'Harvest'+(ready?' ('+ready+')':''),'harvest','primary',off||!ready)+'</div>'+
    (count('dead')?button('Clear dead plants ('+count('dead')+')','clear','full danger',off):'')+'</section>'+
    '<section class="card"><h2>Growth</h2>'+plots.map(p=>'<div class="growth"><div class="line"><b>Bed '+number(p.id)+' · '+
      (p.crop==='none'?'Empty':title(p.crop))+'</b><small>'+ (p.state==='fertilizing'?'Fertilizing…':p.crop==='none'?'':title(p.state)+' · '+num(p.growthPct,'%'))+'</small></div>'+
      (p.crop==='none'?'':meter(p.growthPct,p.state==='dead'?'danger':'')+(p.healthPct==null?'':'<small>'+num(p.healthPct,'%')+' health</small>'))+'</div>').join('')+'</section>'
}
function optimistic(a){
  const c=pending?.command
  if (!c || c.run!==view.data.run || (c.controller!==a.controller && c.probe!=='all-areas')) return a
  if(c.action==='actuator'){
    const change=device=>({...device,mode:c.mode,on:c.mode==='auto'?device.on:c.mode==='run',intent:c.mode})
    const all=!c.probe||c.probe==='all-areas'
    const controls={...a.controls}
    if(all && controls[c.target]) controls[c.target]=change(controls[c.target])
    const sprinklers=c.target!=='irrigation'?a.sprinklers:a.sprinklers.map(head=>{
      if(head.fault || (!all && head.id!==c.probe)) return head
      return {...change(head),mode:all?'auto':c.mode}
    })
    return {...a,controls,sprinklers}
  }
  return {...a,probes:a.probes.map(p=>{
    if(c.probe && c.probe!==p.id)return p
    if(c.action==='plant' && p.state==='empty') return {...p,crop:c.crop,state:'planting',growthPct:0,healthPct:null}
    if(c.action==='fertilize') return {...p,state:'fertilizing'}
    if((c.action==='harvest'&&p.state==='ready')||(c.action==='clear'&&p.state==='dead'))
      return {...p,crop:'none',state:'empty',growthPct:0}
    return p
  })}
}
function runAll(a,whole=false){
  const scope=whole?'all-areas':''
  const controls=whole?view.data.areas.flatMap(z=>z.sprinklers):a.sprinklers
  const running=controls.filter(h=>h.on).length
  const scopeLabel=whole?'Every area':escape(a.name)
  const status=controls.some(h=>h.intent)?'Updating…':running+' / '+controls.length+' running'
  return '<section class="irrigate card"><div class="line"><b>'+icon('droplets')+scopeLabel+'</b><small>'+status+'</small></div>'+
    '<div class="heads">'+controls.map(h=>'<i class="'+(h.fault?'fault':h.on?'on':'')+'"></i>').join('')+'</div>'+
    button(icon('play')+(whole?'Run all farm sprinklers':'Run all sprinklers'),'actuator:irrigation:run:'+scope,'primary full',!available()||!controls.some(h=>!h.fault))+
    '<div class="two">'+button(icon('circle-pause')+'Pause all','actuator:irrigation:pause:'+scope,'',!available())+
    button(icon('refresh-cw')+'Auto','actuator:irrigation:auto:'+scope,'',!available())+'</div></section>'
}
function controls(a){
  const entry=(target,label,glyph,device)=>{
    const id=device.id||''
    return '<div class="control"><div class="line"><b>'+icon(glyph)+escape(label)+'</b><small class="'+(device.fault?'warning':device.on?'mint':'')+'">'+
      (device.fault?'Valve fault':device.intent?({run:'Starting…',pause:'Pausing…',auto:'Updating…'}[device.intent]):device.on?'Running':'Off')+'</small></div><div class="segments">'+
      ['run','pause','auto'].map(mode=>button(title(mode),'actuator:'+target+':'+mode+':'+id,
        device.mode===mode?'chosen':'',!available()||(mode==='run'&&device.fault))).join('')+'</div></div>'
  }
  const labels={lighting:['Lights','lightbulb'],ventilation:['Ventilation','fan']}
  const others=Object.entries(a.controls).filter(([key])=>Object.hasOwn(labels,key))
  return '<div class="line"><h1>'+escape(a.name)+'</h1>'+button('Whole farm','whole','small',!available())+'</div>'+
    '<p>Back to auto after 10 simulation seconds.</p>'+
    (a.controls.irrigation?runAll(a):'')+
    (others.length?'<section class="card equipment">'+others.map(([key,d])=>entry(key,...labels[key],d)).join('')+'</section>':'')+
    (a.sprinklers.length?'<section class="card"><h2>Individual sprinklers</h2>'+a.sprinklers.map(d=>entry('irrigation','Sprinkler '+number(d.id),'droplet',d)).join('')+'</section>':'')
}
function alerts(){
  const alerts=view?.data?.alerts||[]
  const fires=view?.data?.fires||[]
  const pushIssue=view?.data?.pushIssue || (view?.subscribed && (!canPush() || Notification.permission!=='granted'))
  const entries=alerts.map((a,i)=>button(icon(({water:'waves',nutrient:'leaf',fault:'triangle-alert',equipment:'settings-2',fire:'triangle-alert'})[a.kind]||'bell')+
    '<span><b>'+escape(a.title)+'</b><small>'+escape(a.text)+'</small></span>'+icon('chevron-right'),'alert:'+i,'alert')).join('')
  return '<h1>Alerts</h1><p>Across all fields and greenhouses</p>'+
    '<section class="card"><div class="line"><b>'+icon('bell-ring')+'Phone notifications</b>'+
    button(view?.subscribed?'Turn off':'Enable','push','small',!!busy||(!view?.subscribed&&!view?.data?.pushKey))+'</div>'+
    (pushIssue?'<p class="warning">Delivery interrupted. Check your browser permissions, then turn notifications off and on again.</p>':
      !view?.subscribed?'<p>Enable to receive fire and sensor alerts when the app is closed.</p>':'')+'</section>'+
    (fires.length?'<h3>Fire history</h3><section class="card fires">'+fires.map(f=>button(icon('triangle-alert')+'<b>'+escape(f.name)+'</b><span>'+clock(f.at)+' · '+(f.active?'Active':'Out')+'</span>','area:'+f.controller,'item')).join('')+'</section>':'')+
    '<h3>'+(view?.online?'Active':'Last reported')+' · '+alerts.length+'</h3>'+
    (alerts.length?'<section class="card">'+entries+'</section>':'<div class="empty">'+icon(view?.online?'circle-check':'cloud-off')+
      '<h2>'+(view?.online?'No active alerts':'Waiting for your farm')+'</h2></div>')+
    (alarmHistory.length?'<h3>Recently resolved</h3><section class="card">'+alarmHistory.map(a=>'<div class="resolved"><b>'+escape(a.title)+'</b><small>'+escape(a.name)+' · '+clock(a.time)+'</small></div>').join('')+'</section>':'')
}
async function pushSettings(){
  if (!view.subscribed && !canPush()){
    modal('Phone notifications','<p>Use a browser that supports push notifications. On iPhone, add SmartFarm to your home screen and open the app there.</p>'+button('How to install','install','full primary'))
    return
  }
  busy=true
  try{
    if (view.subscribed){
      await api('push',{subscription:null})
      view.subscribed=false
      await (await (await worker)?.pushManager?.getSubscription())?.unsubscribe()
      toast('Phone notifications off.')
      return
    }
    if (await Notification.requestPermission()!=='granted') throw Error('Allow notifications in your browser settings first.')
    if(!await worker) throw Error('Install SmartFarm and try again.')
    const registration=await navigator.serviceWorker.ready
    const push=registration.pushManager
    const key=Uint8Array.from(atob(view.data.pushKey.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))
    let sub=await push.getSubscription()
    if (sub && String(new Uint8Array(sub.options.applicationServerKey))!==String(key)){
      await sub.unsubscribe()
      sub=null
    }
    if(!sub) sub=await push.subscribe({userVisibleOnly:true,applicationServerKey:key})
    await api('push',{subscription:sub.toJSON()})
    view.subscribed=true
    toast('Phone notifications on.')
  } catch (err) { toast(err.message,true) }
  finally {busy=false; render()}
}
// Patch values in place so polling never dismisses a picker, steals focus or interrupts a tap.
function update(parent,html){
  const temp=document.createElement('template')
  temp.innerHTML=html
  function patch(dst,src){
    if(!dst.isEqualNode(src)){
      if(dst.nodeType===Node.TEXT_NODE){dst.data=src.data; return}
      if(dst.attributes && src.attributes){
        for (const attr of [...dst.attributes]) if(!src.hasAttribute(attr.name)) dst.removeAttribute(attr.name)
        for (const attr of src.attributes) if(dst.getAttribute(attr.name)!==attr.value) dst.setAttribute(attr.name,attr.value)
      }
      for(const [i,child] of src.childNodes.entries()){
        const prev=dst.childNodes[i]
        if(!prev) dst.append(child.cloneNode(true))
        else if(prev.nodeName!==child.nodeName) prev.replaceWith(child.cloneNode(true))
        else patch(prev,child)
      }
      while(dst.childNodes.length>src.childNodes.length) dst.lastChild.remove()
    }
  }
  patch(parent,temp.content)
}
function render(){
  if(!phone) return
  header()
  if(waiting){
    $('tabs').hidden=$('areas').hidden=true
    $('main').className='pair'
    update($('main'),'<div class="intro"><h1>Check your PC</h1><p>Approve this phone only if both screens show this number.</p><div class="compare">'+escape(waiting)+'</div><p role="status">Waiting for approval…</p>'+button('Cancel','disconnect','full')+'</div>')
    return
  }
  const current=area()
  const a=current&&optimistic(current)
  const zones=view?.data?.areas||[]
  $('areas').hidden=!zones.length || tab==='alerts'
  update($('areas'),zones.map(z=>'<button type="button" data-do="area:'+escape(z.controller)+'" aria-label="'+escape(z.name)+'" aria-pressed="'+(controller===z.controller)+'">'+
    escape(shortNames[z.controller]||z.name)+'</button>').join(''))
  $('actionStatus').hidden=!pending
  if(pending) update($('actionStatus'),icon('refresh-cw')+escape(pending.text))
  const count=view?.data?.alerts.length||0
  const tabs=Object.entries(pages).map(([key,[glyph,name]])=>
    '<button data-do="tab:'+key+'" '+(key===tab?'aria-current="page"':'')+'>'+icon(glyph)+name+
      (key==='alerts'&&count?'<em>'+count+'</em>':'')+'</button>').join('')
  $('tabs').hidden=false
  update($('tabs'),tabs)
  $('main').className='dashboard'
  let html=''
  if(a && !view.online) html+='<div class="notice">'+icon('cloud-off')+'Last readings at '+clock(view.data.at)+'. Resume the farm to use controls.</div>'
  if(tab==='alerts') html+=alerts()
  else if (!a && view?.data?.areas.length) html+='<div class="empty">'+icon('cloud-off')+'<h2>Area disconnected</h2><p>Reconnect this area on the computer or choose another one.</p>'+
    view.data.areas.map(item=>button(escape(item.name),'area:'+item.controller,'full')).join('')+'</div>'
  else if (!a) html+='<div class="empty">'+icon('cloud-off')+'<h1>'+(view?'Waiting for farm':'Connecting…')+'</h1><p>Start the updated demo and enter the farm on your PC. Readings appear here when the simulation is running.</p>'+button('Refresh','refresh')+'</div>'
  else {
    if(tab!=='controls') html+='<div class="line"><h1>'+escape(a.name)+'</h1><small>'+pages[tab][1]+'</small></div>'
    if (tab==='farm'){
      html+='<div class="line freshness"><span>Controller '+escape(a.status)+'</span><span>'+clock(view.data.at)+'</span></div>'+
        readings(a)+button(icon('droplets')+'Irrigation <b>'+(a.controls.irrigation?.on?'On':'Off')+'</b>'+icon('chevron-right'),'tab:controls','item shortcut')+probes(a)
    } else html+=tab==='crops'?crops(a):controls(a)
  }
  update($('main'),html)

  if ($('bed') && $('bed').value!==bed) $('bed').value=bed
}
function navigate(to, direction=0){
  if(!Object.hasOwn(pages,to))return
  tab=to
  render()
  window.scrollTo(0,0)
  if(!matchMedia('(prefers-reduced-motion: reduce)').matches){
    $('main').animate([{opacity:.5,transform:direction?'translateX('+direction*25+'px)':'translateY(7px)'},{opacity:1,transform:'none'}],
      {duration:210,easing:'cubic-bezier(.15,.7,.3,1)'})
  }
}
function switchArea(to){
  const ids=view?.data?.areas.map(a=>a.controller)||[]
  if(!ids.includes(to))return
  const direction=Math.sign(ids.indexOf(to)-ids.indexOf(controller))
  controller=to; bed=''
  navigate(tab==='alerts'?'farm':tab,direction)
}
$('main').addEventListener('touchstart',e=>{
  gesture=e.touches.length===1 && !e.target.closest('select,input,dialog') && tab!=='alerts' ? e.touches[0] : null
},{passive:true})
$('main').addEventListener('touchend',e=>{
  if(!gesture)return
  const dx=e.changedTouches[0].clientX-gesture.clientX, dy=e.changedTouches[0].clientY-gesture.clientY
  gesture=null
  if(Math.abs(dx)<55||Math.abs(dx)<Math.abs(dy)*1.7)return
  const ids=view?.data?.areas.map(a=>a.controller)||[]
  const target=ids[ids.indexOf(controller)-Math.sign(dx)]
  if(target){swipeEnd=performance.now();switchArea(target)}
},{passive:true})
function refreshReadings(next){
  waiting=next.pending?next.confirm:null
  if(waiting){view=null;return}
  const last=view?.data
  const latest=next.data?.fires?.[0]
  const freshFire=next.online && latest && lastViewedFire!==latest.run+':'+latest.id &&
    (latest.active || next.data.at-latest.at<30000)
  if (latest) lastViewedFire=latest.run+':'+latest.id
  if (pending && next.data && pending.command.run!==next.data.run) {
    pending=null
    toast('Farm restarted. Check the new state.',true)
  }
  if (last && next.data && last.run!==next.data.run) {
    samples.clear();alarmHistory=[];firstView=true;bed=''
  }
  if(next.online&&next.data){
    for(const a of next.data.areas){
      const points=samples.get(a.controller)||[]
      const value=average([a.sensor.soilA,a.sensor.soilB])
      if (Number.isFinite(value)&&next.data.at!==last?.at) points.push(value)
      samples.set(a.controller,points.slice(-25))
    }
    if(last && !firstView){
      const fresh=next.data.alerts.find(a=>!last.alerts.some(old=>old.id===a.id))
      if(fresh && !pending && !freshFire) toast(fresh.title+' · '+(next.data.areas.find(a=>a.controller===fresh.controller)?.name||'Farm'),true)
      for(const old of last.alerts){
        const field=next.data.areas.find(a=>a.controller===old.controller)
        if(field && !(old.kind==='fire' && next.data.fires?.length) && !next.data.alerts.some(a=>a.id===old.id)) alarmHistory.unshift({name:field.name,title:old.title,time:Date.now()})
      }
      alarmHistory=alarmHistory.slice(0,10)
    }
    firstView=false
  }
  view=next
  if(!controller && next.data?.areas.length) controller=next.data.areas[0].controller
  if(area() && bed && !area().probes.some(p=>p.id===bed)){
    bed=''
    tab='farm'
    toast('Selected bed disconnected.',true)
  }
  if (pending && view.ack?.id===pending.id){
    toast(view.ack.message,!view.ack.ok)
    pending=null
  }
  if(freshFire) toast(latest.name+' · '+(latest.active?'Fire detected':'Fire detected and put out'),true)
}
function schedule(ms){
  clearTimeout(pollTimer)
  if(phone && !document.hidden)pollTimer=setTimeout(poll,ms ?? (pending?600:waiting?1000:view?.online?1700:2900))
}
async function poll(){
  if (!phone || polling || document.hidden) return
  const session=phone
  polling=true
  try {
    const next=await api('view')
    if(phone===session) refreshReadings(next)
  } catch (err) {
    if(phone!==session)return
    if(err.status===401) return await disconnect(true)
    if(view?.online||!view) toast(err.message,true)
    view={...view,online:false}
  } finally {
    polling=false
    if(pending && pending.until<Date.now()){
      pending=null
      toast('No reply. Check the farm before retrying.',true)
    }
    render()
    schedule()
  }
}
async function send(action,arg,mode,id){
  if(!available()||!area()) return
  const command={id:crypto.randomUUID(),run:view.data.run,controller,action,probe:bed}
  if(action==='actuator') Object.assign(command,{target:arg,mode,probe:id||''})
  if(action==='plant') command.crop=arg
  const where=id==='all-areas'?'Whole farm':area().name
  const label=action==='actuator'?{run:'Starting',pause:'Pausing',auto:'Restoring auto'}[mode]:
    {plant:'Planting '+arg,fertilize:'Fertilizing',clear:'Clearing beds',harvest:'Harvesting'}[action]
  pending={id:command.id,command,until:Date.now()+14000,text:where+' · '+label+'…'}
  $('toast').hidden=true
  render()
  try{await api('action',{command});schedule(400)}
  catch(err){
    if(!phone || pending?.id!==command.id) return
    if(err.status===401) return disconnect(true)
    if(err.status) pending=null
    toast(err.message,true)
    render()
    schedule()
  }
}
document.addEventListener('change',event=>{
  if(event.target.id==='bed'){bed=event.target.value;render()}
})
document.addEventListener('click',async event=>{
  const control=event.target.closest('button[data-do]')
  if(!control||control.disabled|| (swipeEnd && performance.now()-swipeEnd<260)) return
  const [action,arg,mode,id]=control.dataset.do.split(':')
  if(action==='settings') return settings()
  if(action==='whole'){
    modal('All sprinklers','<p>Run or pause every working sprinkler across all connected fields and greenhouses. Individual overrides will reset.</p>'+runAll(area(),true))
    return
  }
  if(action==='actuator' && id==='all-areas') $('sheet').close()
  if(action==='install') return install()
  if(action==='dismiss') return $('sheet').close()
  if(action==='confirm') return modal('Disconnect phone?','<p>This removes the pairing and saved farm readings from the relay. You can reconnect with a new code.</p>'+button('Disconnect','disconnect','full danger')+button('Cancel','dismiss','full'))
  if(action==='disconnect'){
    control.disabled=true
    try {await disconnect()} catch(err){if(err.status===401) return disconnect(true); control.disabled=false; toast(err.message,true); $('sheet').close()}
    return
  }
  if(action==='refresh') return poll()
  if(action==='push') return pushSettings()
  if(action==='tab')return navigate(arg)
  if(action==='area')return switchArea(arg)
  if(action==='probe'){bed=arg; return navigate('crops')}
  if(action==='alert'){
    const alert=view.data.alerts[Number(arg)]
    if(!alert) return
    controller=alert.controller
    bed=alert.probe||''
    return navigate(bed?'crops':alert.kind==='equipment'?'controls':'farm')
  }
  return send(action,arg,mode,id)
})
if(phone){
  render()
  poll()
  if(initialCode) toast('Already paired. Disconnect first to change farms.',true)
} else pairPage(initialCode)

document.addEventListener('visibilitychange',()=>{if(!document.hidden) poll()})
window.addEventListener('online',poll)
window.addEventListener('offline',()=>{if(view){view.online=false;render()}})
