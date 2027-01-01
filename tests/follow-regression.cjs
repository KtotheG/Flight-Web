/* Deterministic test of the actual app.js IIFE, with browser/network services
 * replaced by mocks. No external traffic, no browser-rendering claims.
 * Run: node tests/follow-regression.cjs [path/to/app.js] */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const file = process.argv[2] || path.join(__dirname, '../web/app.js');
let now = 1797720000000;
let sequence = 0;
const requests = [];
const gps = [];
const drawn = [];
const drawContext = new Proxy({fillText(text){drawn.push(text);}}, {get(target,key){return target[key] || (()=>{});}});
const settingsWrites = [];
const timeouts = new Map();
const intervals = new Map();
const nodes = new Map();
const winEvents = new Map();
const docEvents = new Map();
class Clock extends Date { static now() { return now; } }
function elem(id) {
  if (!nodes.has(id)) {
    const classes = new Set(['hidden']);
    const events = new Map();
    nodes.set(id, {
      id, textContent: '', innerHTML: '', value: '', offsetHeight: 10, events,
      classList: {
        toggle(k,b) { if(b) classes.add(k); else classes.delete(k); },
        contains(k) { return classes.has(k); }, add(k) { classes.add(k); }, remove(k) { classes.delete(k); },
      },
      style: {setProperty(){}}, addEventListener(k,f) {events.set(k,f);},
      querySelectorAll() {return [];}, getContext() {return drawContext;}, getAttribute(){return '0';}, setAttribute(){},
      appendChild(){}, removeChild(){}, focus(){}, blur(){}, setPointerCapture(){},
    });
  }
  return nodes.get(id);
}
const doc = {
  getElementById: elem, querySelectorAll:()=>[], body:elem('body'), createElement:()=>elem('created'),
  visibilityState:'visible', addEventListener(k,f){docEvents.set(k,f);},
};
const win = { document:doc, addEventListener(k,f){winEvents.set(k,f);}, FLIGHT_WEB_CONFIG:{}, innerWidth:844, innerHeight:390 };
const sandbox = {
  window:win, document:doc, navigator:{onLine:true,geolocation:{getCurrentPosition(resolve){gps.push(resolve);}}}, Date:Clock, console, Math, URLSearchParams, Image: class { set src(value) { if (value) { this.naturalWidth=128; this.naturalHeight=128; if (this.onload) this.onload(); } } },
  localStorage:{getItem:()=>JSON.stringify({home:{lat:32,lon:-111},range:250}), setItem(key,value){settingsWrites.push({key,value});}},
  setTimeout(fn,ms){const id=++sequence; timeouts.set(id,{fn,ms,due:now+ms});return id;},
  clearTimeout(id){timeouts.delete(id);}, setInterval(fn,ms){const id=++sequence;intervals.set(ms,fn);return id;},
  fetch(url){return new Promise((resolve,reject)=>requests.push({url,resolve,reject}));},
};
const source = fs.readFileSync(file,'utf8');
const mark = '/* ---------------------------------------------------------------- boot */';
const split = source.indexOf(mark);
assert.ok(split >= 0, 'expected script structure');
/* Keep production handlers and functions unmodified. Bypass visual boot only and
 * expose internal state to assertions without adding a production test API. */
vm.runInNewContext(source.slice(0,split) + `
  window.oracle = {
    ingest, drawWx, updateWeatherDataStatus, glide, updateCamera, updateChrome, poll, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=FORECAST_LAYERS | 16;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);
const api = win.oracle;
const ac = (lat, hex='abc123', age=0) => ({hex,lat,lon:-111,flight:hex==='abc123'?'TEST123':'OTHER',gs:120,track:0,alt_baro:9000,seen_pos:age});
const close = (a,b,tol=0.02)=>Math.abs(a-b)<tol;
const state=()=>api.state();
function tick(ms) {now+=ms; api.glide(10);api.updateCamera(10,now);api.updateChrome();}
function event(id,k,extra={}) {const fn=elem(id).events.get(k);assert.ok(fn,id+' '+k);fn({preventDefault(){},...extra});}
function trafficQuery(req) {
  const url = new URL(req.url,'http://example.test');
  assert.equal(url.pathname,'/api/adsb');
  const q = url.searchParams, radius = Number(q.get('dist'));
  assert.ok(radius >= 1 && radius <= 250,'provider radius must be valid');
  return {lat:Number(q.get('lat')),lon:Number(q.get('lon')),radius};
}
function distanceNm(a,b) {
  const rad = d => d*Math.PI/180, dlat = rad(a.lat-b.lat), dlon = rad(a.lon-b.lon);
  const h = Math.sin(dlat/2)**2 + Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dlon/2)**2;
  return 3440.065*2*Math.asin(Math.min(1,Math.sqrt(h)));
}
function reply(req,list) {
  const q=trafficQuery(req);
  const ac=list.filter(a=>distanceNm(q,a)<=q.radius);
  req.resolve({ok:true,status:200,json:()=>Promise.resolve({ac,now})});
  return ac.length;
}
function lastRequest(){return requests[requests.length-1];}
function latestTraffic(){return requests.findLast(req=>kind(req)==='/api/adsb');}
function queryLat(req){return trafficQuery(req).lat;}
function assertCenter(a,b,msg) {
  assert.ok(distanceNm(a,b)<0.01,msg+' '+JSON.stringify(a)+' vs '+JSON.stringify(b));
}
function flush(){return new Promise(setImmediate);}
function scheduledPoll(){const id=state().pollTimer, task=timeouts.get(id);assert.ok(task,'poll timer');timeouts.delete(id);now=Math.max(now,task.due);task.fn();}
function find(){elem('find-text').value='TEST123';event('find-form','submit');}
function stop(control='follow-chip'){event(control,'click');}
function home(control='follow-chip'){event(control,'click');}
async function pollReply(list) {
  const before=requests.length; scheduledPoll();
  const req=latestTraffic(), n=reply(req,list);
  weatherReply(routesSince(before),70,'KOLD');
  await flush();return {req,n};
}
async function exerciseStop(control, stale, homeControl) {
  assert.equal(state().followHex,'abc123');
  if (stale) {api.ingest([],'mock',now);tick(0);assert.match(state().chip,/STALE/);}
  else assert.doesNotMatch(state().chip,/STALE/);
  api.poll();const pending=latestTraffic();
  const before=state().view, savedHome=state().home, writes=settingsWrites.length;
  assert.equal(replyAfterStop(),1,'late reply must be in the old provider window');
  await flush();tick(1000);
  assert.equal(state().followHex,'');
  assert.equal(state().freeMap,true,'Stop must enter Free Map');
  assert.match(state().chip,/FREE MAP/);
  assertCenter(state().view,before,'Stop must hold the last center');
  if(stale) assert.equal(state().count,0,'obsolete reply must not repopulate stale traffic');
  const {req} = await pollReply([]);
  assertCenter(trafficQuery(req),before,'next poll must retain the last center');
  assert.equal(state().followHex,'','late traffic must not restart Follow');
  assert.equal(settingsWrites.length,writes,'Stop and polling must not persist location');
  home(homeControl);tick(1000);
  assert.equal(state().freeMap,false);
  assert.equal(state().chip,null);
  assertCenter(state().view,savedHome,'explicit Home must restore the saved center');
  const next = await pollReply([]);
  assertCenter(trafficQuery(next.req),savedHome,'next Home poll must use the saved center');
  assertCenter(state().home,savedHome,'saved Home coordinates must be unchanged');
  assert.equal(settingsWrites.length,writes,'explicit Home must not persist changes');
  function replyAfterStop(){
    event('radar','pointerdown',{pointerId:1,clientX:100,clientY:100});
    event('radar','pointermove',{pointerId:1,clientX:140,clientY:100});
    assertCenter(state().view,before,'held drag must not move Follow');
    stop(control);
    event('radar','pointerup',{pointerId:1,clientX:140,clientY:100});
    return reply(pending,[ac(before.lat+0.01)]);
  }
}
function drag(x,y,dx,dy){event('radar','pointerdown',{pointerId:1,clientX:x,clientY:y});event('radar','pointermove',{pointerId:1,clientX:x+dx,clientY:y+dy});event('radar','pointerup',{pointerId:1,clientX:x+dx,clientY:y+dy});}
function runDue(ms) {
  now+=ms;
  for (const [id,task] of [...timeouts].sort((a,b)=>a[1].due-b[1].due)) {
    if(task.due<=now && timeouts.delete(id)) task.fn();
  }
}
function panBurst(dy) {
  event('radar','pointerdown',{pointerId:2,clientX:100,clientY:100});
  for(let i=1;i<=4;i++) event('radar','pointermove',{pointerId:2,clientX:100,clientY:100+dy*i/4});
  event('radar','pointerup',{pointerId:2,clientX:100,clientY:100+dy});
}
function kind(req){return new URL(req.url,'http://example.test').pathname;}
function routesSince(n){return Object.fromEntries(requests.slice(n).map(req=>[kind(req),req]));}
function routeCenter(req) {
  const q=new URL(req.url,'http://example.test').searchParams;
  if (kind(req)==='/api/adsb') return trafficQuery(req);
  if (kind(req)==='/api/weather') return {lat:+q.get('latitude').split(',')[17],lon:+q.get('longitude').split(',')[17]};
  const [s,w,n,e]=q.get('bbox').split(',').map(Number);return {lat:(s+n)/2,lon:(w+e)/2};
}
function weatherReply(r,temp,id) {
  r['/api/weather']?.resolve({ok:true,status:200,json:async()=>[{current:{temperature_2m:temp}}]});
  if (r['/api/metar']) {
    const center=routeCenter(r['/api/metar']);
    r['/api/metar'].resolve({ok:true,status:200,json:async()=>[{icaoId:id,lat:center.lat,lon:center.lon,obsTime:now/1000}]});
  }
}
async function exerciseSecondPan() {
  api.setRange(10);
  api.enableMapWeather();
  const writes=settingsWrites.length, saved=state().home;
  const ready=requests.length;
  runDue(200); // a Home transition may have a queued area refresh
  intervals.get(60000)(); // prime the real interval-driven caches at Home
  const initialized=routesSince(ready);
  assert.equal(kind(requests[ready]),'/api/adsb','ADS-B starts before optional weather');
  weatherReply(initialized,70,'KOLD');
  if (initialized['/api/adsb']) reply(initialized['/api/adsb'],[]);
  await flush();
  assert.equal(state().wxTemp,70);
  assert.equal(state().metarIds,'KOLD');
  const baseKey=api.viewKey();
  let n=requests.length;
  panBurst(40);
  const a=state().view;
  runDue(199);const earlyFirst=requests.length-n;
  runDue(1);const first=routesSince(n), firstCount=requests.length-n;
  // Hold the first settled center's requests open while moving to the second.
  n=requests.length;
  panBurst(360);
  const b=state().view;
  assert.equal(api.viewKey(),baseKey,'both pans stay within one old coarse weather cache key');
  assert.ok(distanceNm(a,b)>1.8,'second settled center leaves the first METAR coverage');
  const previousCoverage=state().coverage;
  if(first['/api/adsb']) assert.equal(reply(first['/api/adsb'],[ac(a.lat,'f00bad')]),1);
  weatherReply(first,99,'KBAD');
  await flush();
  const ignoredOldTraffic=!state().trafficIds.includes('f00bad');
  assert.equal(state().coverage,previousCoverage,'obsolete reply must not overwrite accepted query coverage');
  const ignoredOldWeather=state().wxTemp!==99&&state().metarIds!=='KBAD';
  runDue(199);const earlySecond=requests.length-n;
  runDue(1);const second=routesSince(n),secondCount=requests.length-n;
  const expected=['/api/adsb','/api/metar','/api/weather'];
  assert.deepEqual({first:Object.keys(first).sort(),second:Object.keys(second).sort(),ignoredOldTraffic,ignoredOldWeather},
    {first:expected,second:expected,ignoredOldTraffic:true,ignoredOldWeather:true},
    'each settled pan must request all enabled feeds and reject the previous center');
  assert.deepEqual([earlyFirst,earlySecond,firstCount,secondCount],[0,0,3,3],'one request per route only after settle debounce');
  assert.equal(Object.keys(first)[0],'/api/adsb','first settled request is for ADS-B');
  assert.equal(Object.keys(second)[0],'/api/adsb','second settled request is for ADS-B');
  for(const r of expected) {
    assert.ok(distanceNm(routeCenter(first[r]),a)<0.06,'first settled center: '+r);
    assert.ok(distanceNm(routeCenter(second[r]),b)<0.06,'second settled center: '+r);
  }
  assert.equal(trafficQuery(second['/api/adsb']).radius,3);
  weatherReply(second,72,'KNEW');assert.equal(reply(second['/api/adsb'],[ac(b.lat,'1eaf00')]),1);
  await flush();
  assert.equal(state().wxTemp,72);assert.equal(state().metarIds,'KNEW');assert.ok(state().trafficIds.split(',').includes('1eaf00'));
  // Two releases inside the debounce window coalesce to the final center.
  n=requests.length;
  panBurst(-40);runDue(100);panBurst(-40);const final=state().view;
  runDue(199);assert.equal(requests.length,n);
  runDue(1);const merged=routesSince(n);
  assert.equal(requests.length-n,3);assert.deepEqual(Object.keys(merged).sort(),expected);
  for(const r of expected) assert.ok(distanceNm(routeCenter(merged[r]),final)<0.06,'coalesced settled center: '+r);
  weatherReply(merged,72,'KNEW');reply(merged['/api/adsb'],[]);await flush();
  assert.equal(settingsWrites.length,writes,'pan and refresh do not write Home/settings');
  assertCenter(state().home,saved,'saved Home remains immutable during all pans');
  home('btn-home');tick(1000);assertCenter(state().view,saved,'Home still restores the saved center');
  assert.equal(settingsWrites.length,writes,'Home action does not write settings');
}
function touch(k,id,x,y) {event('radar',k,{pointerType:'touch',pointerId:id,clientX:x,clientY:y});}
function lostCapture(id) { elem('radar').events.get('lostpointercapture')?.({pointerId:id,pointerType:'touch'}); }
function pinchPair(from,to,first=10,second=11) {
  touch('pointerdown',first,200-from/2,160);touch('pointerdown',second,200+from/2,160);
  touch('pointermove',first,200-to/2,160);touch('pointermove',second,200+to/2,160);
}
async function exerciseTouchGestures() {
  api.setRange(250);
  const saved=state().home, writes=settingsWrites.length, before=state().view, n=requests.length;
  pinchPair(90,225);
  assert.equal(state().range,100,'two touches spreading must zoom the map from 25 NM to 10 NM');
  assertCenter(state().view,before,'center-based pinch must not pan with the first finger');
  runDue(800);assert.equal(requests.length,n,'pinch must not request during movement');
  assert.equal(settingsWrites.length,writes,'pinch must not persist intermediate zooms');
  touch('pointerup',10,87.5,160);lostCapture(10);runDue(400);
  assert.equal(requests.length,n,'lifting only one finger must not settle early');
  touch('pointerup',11,312.5,160);
  runDue(199);assert.equal(requests.length,n,'pinch request is debounced');
  runDue(1);
  const zoom=routesSince(n);
  assert.equal(requests.length-n,3,'Home pinch settles exactly one request per enabled route');
  assert.deepEqual(Object.keys(zoom).sort(),['/api/adsb','/api/metar','/api/weather']);
  for(const route of Object.keys(zoom)) assert.ok(distanceNm(routeCenter(zoom[route]),before)<.06,'Home pinch refreshes current center: '+route);
  weatherReply(zoom,72,'KNEW');
  assert.equal(trafficQuery(zoom['/api/adsb']).radius,29);
  assert.equal(settingsWrites.length,writes+1,'settled zoom persists once');
  reply(zoom['/api/adsb'],[ac(32.01)]);await flush();
  // Reverse direction; cancel settles once without waiting forever for the other finger.
  pinchPair(225,90,12,13);
  assert.equal(state().range,250);
  touch('pointercancel',13,245,160);touch('pointerup',12,155,160);
  const q=await pollReply([ac(32.01)]);
  assert.equal(trafficQuery(q.req).radius,72);
  assert.equal(settingsWrites.length,writes+2);
  // Real touch pointer types and distinct IDs on two successive settled drags.
  const dragWrites=settingsWrites.length;
  for(const id of [20,21]){
    const prior=state().view;
    touch('pointerdown',id,280,160);touch('pointermove',id,360,170);touch('pointerup',id,360,170);
    const pos=state().view;assert.ok(distanceNm(pos,prior)>.1,'repeated touch drag must move Free Map');
    const step=await pollReply([ac(32.01)]);
    assertCenter(trafficQuery(step.req),pos,'touch drag settles at map center');
  }
  assert.equal(settingsWrites.length,dragWrites,'touch drags do not persist settings');
  // A mode switch discards active pointer sequences and their late moves/up.
  home('btn-home');await pollReply([ac(32.01)]);find();tick(2000);
  assert.equal(state().followHex,'abc123');
  const active=state().view;
  pinchPair(90,225,30,31);
  assert.equal(state().range,100,'pinch changes range while Follow remains locked');
  assertCenter(state().view,active,'pinch does not pan away from Follow');
  assert.equal(state().followHex,'abc123');
  home('btn-home');
  touch('pointermove',30,30,30);touch('pointerup',30,30,30);touch('pointerup',31,250,160);
  const next=await pollReply([]);
  assertCenter(trafficQuery(next.req),saved,'mode change clears active pinch and polls saved Home');
  assert.equal(state().followHex,'');assert.equal(state().freeMap,false);
  assertCenter(state().home,saved,'saved Home coordinates unchanged');
  const after=state().view;
  touch('pointerdown',40,280,160);touch('pointermove',40,360,170);touch('pointerup',40,360,170);
  assert.ok(distanceNm(after,state().view)>.1,'new touch drag works after cancellation');
  home('btn-home');await pollReply([]);
  // The OS may take capture away without delivering pointerup or pointercancel.
  const loss=state().view;
  let begin=requests.length;
  touch('pointerdown',41,240,175);touch('pointermove',41,320,175);
  lostCapture(41);
  const held=state().view;
  assert.ok(distanceNm(held,loss)>.1,'drag moved before lost capture');
  runDue(199);assert.equal(requests.length,begin);
  runDue(1);const lossRoutes=routesSince(begin);
  assert.ok(lossRoutes['/api/adsb'],'unexpected loss of capture must settle and resume the pan poll');
  assertCenter(trafficQuery(lossRoutes['/api/adsb']),held,'lost-capture refresh uses the final map center');
  reply(lossRoutes['/api/adsb'],[]);weatherReply(lossRoutes,72,'KNEW');await flush();
  // Losing a still-active pinch pointer settles once; late events cannot become taps.
  api.setRange(250);begin=requests.length;
  pinchPair(90,225,42,43);lostCapture(43);
  touch('pointerup',42,87.5,160);
  runDue(200);const lostPinch=routesSince(begin);
  assert.equal(requests.length-begin,3,'unexpected loss of pinch capture cannot wedge requests');
  assert.equal(trafficQuery(lostPinch['/api/adsb']).radius,29);
  reply(lostPinch['/api/adsb'],[]);weatherReply(lostPinch,72,'KNEW');await flush();
  // iOS may background here without terminal contacts. No new query until visible.
  home('btn-home');await pollReply([]);
  api.setRange(250);begin=requests.length;
  const beforeHide=settingsWrites.length;
  pinchPair(90,225,44,45);
  doc.visibilityState='hidden';docEvents.get('visibilitychange')();
  runDue(500);assert.equal(requests.length,begin,'hidden interruption must not start a gesture query');
  assert.equal(settingsWrites.length,beforeHide+1,'interrupted pinch persists settled range once');
  touch('pointerup',44,87.5,160);lostCapture(45);
  doc.visibilityState='visible';docEvents.get('visibilitychange')();
  runDue(0);const resumed=routesSince(begin);
  assert.deepEqual(Object.keys(resumed).sort(),['/api/adsb','/api/metar','/api/weather']);
  assert.equal(requests.length-begin,3,'visible wake refreshes each route once after interruption');
  assertCenter(trafficQuery(resumed['/api/adsb']),saved,'resumed Home center');
  assertCenter(state().home,saved,'visibility interruption cannot alter saved Home');
  reply(resumed['/api/adsb'],[]);weatherReply(resumed,72,'KNEW');await flush();

}
async function exerciseHomeWeather() {
  const saved=state().home, writes=settingsWrites.length, key=api.viewKey();
  const beforePan=requests.length;
  panBurst(360);
  const abandoned=state().view;
  assert.equal(api.viewKey(),key,'abandoned and saved areas share the coarse key');
  assert.ok(distanceNm(abandoned,saved)>1.8,'Home outside abandoned METAR footprint');
  runDue(200);
  const pending=routesSince(beforePan);
  const expected=['/api/adsb','/api/metar','/api/weather'];
  assert.deepEqual(Object.keys(pending).sort(),expected);
  for(const r of expected)
    assert.ok(distanceNm(routeCenter(pending[r]),abandoned)<0.06,'abandoned request '+r);
  const beforeHome=requests.length;
  home('btn-home');
  assertCenter(state().view,saved,'Home eye goes to stored coordinates');
  weatherReply(pending,99,'KBAD');
  reply(pending['/api/adsb'],[ac(abandoned.lat,'f00bad')]);
  await flush();
  assert.deepEqual([state().wxTemp===99,state().metarIds==='KBAD'],[false,false],
    'late grid and METAR from abandoned area must not appear at Home');
  assert.ok(!state().trafficIds.includes('f00bad'));
  runDue(199);assert.equal(requests.length,beforeHome,'Home refresh should debounce');
  runDue(1);
  const replacement=routesSince(beforeHome);
  assert.equal(requests.length-beforeHome,3);
  assert.deepEqual(Object.keys(replacement).sort(),expected);
  for(const r of expected)
    assert.ok(distanceNm(routeCenter(replacement[r]),saved)<0.06,'Home request '+r);
  weatherReply(replacement,70,'KNEW');
  reply(replacement['/api/adsb'],[]);
  await flush();
  assert.equal(state().wxTemp,70);
  assert.equal(state().metarIds,'KNEW');
  assertCenter(state().home,saved,'Home settings unchanged');
  assert.equal(settingsWrites.length,writes,'Home transition must not write settings');
}

async function exerciseFollowDuringPan() {
  const countAds=()=>requests.filter(r=>kind(r)==='/api/adsb').length;
  const latestAds=()=>requests.filter(r=>kind(r)==='/api/adsb').at(-1);
  const target=ac(32.01);
  api.ingest([target],'mock',now);
  api.selectAircraft('abc123');
  event('radar','pointerdown',{pointerId:5,clientX:100,clientY:100});
  event('radar','pointermove',{pointerId:5,clientX:100,clientY:140});
  assert.ok(state().freeMap,'first pointer is actively panning');
  const before=countAds(), writes=settingsWrites.length;
  event('btn-follow','click');
  assert.equal(state().followHex,'abc123','another input started Follow before release');
  runDue(250); // old implementation consumes the new tick under the drag guard
  event('radar','pointerup',{pointerId:5,clientX:100,clientY:140});
  runDue(200);
  assert.equal(countAds(),before+1,'overlapping pan+Follow must arm one automatic poll');
  assertCenter(trafficQuery(latestAds()),target,'first Follow query uses the target center');
  assert.equal(reply(latestAds(),[target]),1);
  await flush();
  runDue(4999);assert.equal(countAds(),before+1);
  runDue(1);assert.equal(countAds(),before+2,'the next automatic normal-cadence poll still runs');
  assert.equal(reply(latestAds(),[target]),1);await flush();
  assert.equal(state().followHex,'abc123');
  assert.equal(settingsWrites.length,writes,'overlapping input does not write settings');
  home('btn-home');
}

async function exerciseLatencyAndQuota() {
  now=1797726000000;
  const count=()=>requests.filter(r=>kind(r)==='/api/adsb').length;
  const start=count(), beforeWeather=requests.length;
  api.poll();
  weatherReply(routesSince(beforeWeather),70,'KOLD'); await flush();
  const original=latestTraffic();
  assert.equal(count(),start+1);
  // Resume repeats the same outbound query while its 5.6 s response is pending.
  const beforeWake=requests.length;
  runDue(1500);docEvents.get('visibilitychange')();runDue(0);
  weatherReply(routesSince(beforeWake),70,'KOLD'); await flush();
  assert.equal(count(),start+1,'same-area resume must attach to the existing request');
  runDue(4100);
  docEvents.get('visibilitychange')();runDue(0);
  assert.equal(count(),start+1,'a pending same-area request must not duplicate on resume');
  const coverage=state().coverage;
  original.resolve({ok:true,status:200,json:async()=>({now:now-39000,ac:[ac(32)]})});
  await flush();
  assert.equal(state().coverage,coverage,'an old-but-successful snapshot must not assert current coverage');
  assert.equal(state().feedOk,false);
  runDue(4999);assert.equal(count(),start+1,'completion-based cadence stays at 5 seconds');
  runDue(1);assert.equal(count(),start+2);
  const throttled=latestTraffic();
  throttled.resolve({ok:false,status:429,headers:{get:k=>k==='Retry-After'?'60':null}});
  await flush();
  assert.equal(state().coverage,coverage,'failed reply cannot update coverage');
  const weatherStart=requests.length;
  panBurst(40);runDue(200);
  assert.deepEqual(requests.slice(weatherStart).map(kind).sort(),['/api/metar','/api/weather']);
  docEvents.get('visibilitychange')();runDue(59799);
  assert.equal(count(),start+2,'pan and resume must not bypass a quota delay');
  runDue(1);assert.equal(count(),start+3);
  latestTraffic().resolve({ok:true,status:200,json:async()=>({now:(now-900)/1000,ac:[]})});
  await flush();
  assert.equal(state().sourceLag,900,'fractional seconds form preserves actual age');
}

async function exerciseLateGpsAfterClose() {
  const saved = state().home, writes = settingsWrites.length;
  event('btn-settings','click');
  event('btn-gps','click');
  assert.equal(gps.length,1,'GPS lookup starts from Settings');
  event('settings-close','click');
  const held = {pointerId:95,pointerType:'touch',clientX:260,clientY:150};
  event('radar','pointerdown',held);
  event('radar','pointermove',{...held,clientX:330});
  assert.equal(state().freeMap,true);
  const center=state().view;
  gps[0]({coords:{latitude:33,longitude:-112}});
  await flush();
  assertCenter(state().home,saved,'closed Settings must ignore obsolete GPS callback');
  assertCenter(state().view,center,'obsolete GPS must not change the pan center');
  assert.equal(settingsWrites.length,writes,'obsolete GPS must not persist Home');
  event('radar','pointercancel',{...held,clientX:330});
  const started=requests.filter(req=>kind(req)==='/api/adsb').length;
  const next=await pollReply([]);
  assertCenter(trafficQuery(next.req),center,'cancel must resume at free-map center');
  runDue(5100);
  assert.equal(requests.filter(req=>kind(req)==='/api/adsb').length,started+2,'automatic traffic polling must continue');
}

async function exerciseRejectedFutureMetar() {
  api.enableMapWeather();
  api.applyHome(32,-111,'Future METAR test');
  const start=requests.length;
  runDue(51);
  const frame=routesSince(start);
  const fix={lat:32,lon:-111,fltCat:'VFR'};
  frame['/api/metar'].resolve({ok:true,status:200,json:async()=>[
    {...fix,icaoId:'KFUT',obsTime:(now+180000)/1000},
    {...fix,icaoId:'KNOW',obsTime:now/1000}
  ]});
  frame['/api/weather']?.resolve({ok:true,status:200,json:async()=>[]});
  reply(frame['/api/adsb'],[]);await flush();
  drawn.length=0;api.drawWx();
  assert.ok(drawn.includes('KNOW'),'valid current report must draw');
  assert.ok(!drawn.includes('KFUT'),'future report must not draw at receipt');
  tick(61000);
  drawn.length=0;api.drawWx();
  assert.ok(drawn.includes('KNOW'),'current report remains in range');
  assert.ok(!drawn.includes('KFUT'),'clock movement without a new response must not promote the rejected future report');
}

async function exerciseStopAcrossRoundedKeyInsideCoverage() {
  api.enableMapWeather();
  api.setRange(10);
  api.applyHome(32.049,-111,'Rounded key origin');
  let start=requests.length;runDue(51);
  const first=routesSince(start);
  first['/api/metar'].resolve({ok:true,status:200,json:async()=>[]});
  first['/api/weather'].resolve({ok:true,status:200,json:async()=>[]});
  reply(first['/api/adsb'],[ac(32.049)]);await flush();
  api.updateWeatherDataStatus();
  assert.match(elem('weather-data-status').textContent,/METAR: no reports/);
  const coarse=api.viewKey();
  find();tick(2000);
  api.ingest([ac(32.051)],'mock',now);tick(2000);
  const settled=state().view;
  assert.ok(Math.abs(settled.lat-32.051)<0.01,'Follow moved to the new latitude');
  assert.notEqual(api.viewKey(),coarse,'rounded weather key changed across 32.05');
  start=requests.length;
  stop('follow-chip');
  api.updateWeatherDataStatus();
  const status=elem('weather-data-status').textContent;
  runDue(201);
  const after=routesSince(start);
  const refreshed=!!(after['/api/weather']||after['/api/metar']);
  if (!refreshed) {
    assert.match(status,/METAR: no reports/,'covered center keeps its weather status when Stop does not refresh');
    assert.doesNotMatch(status,/METAR unavailable/,'render/status eligibility must match refresh eligibility');
    drawn.length=0;api.drawWx();
  } else {
    weatherReply(after,70,'KKEY');
  }
  if (after['/api/adsb']) reply(after['/api/adsb'],[]);
  await flush();
}

async function exerciseStopOutsideWeatherCoverage() {
  api.enableMapWeather();
  api.setRange(10);
  api.applyHome(32,-111,'Coverage origin');
  let start=requests.length;runDue(51);
  const first=routesSince(start);
  first['/api/metar'].resolve({ok:true,status:200,json:async()=>[]});
  first['/api/weather'].resolve({ok:true,status:200,json:async()=>[]});
  reply(first['/api/adsb'],[ac(32.005)]);await flush();
  api.updateWeatherDataStatus();
  assert.match(elem('weather-data-status').textContent,/METAR: no reports/);
  const coarse=api.viewKey();
  find();tick(2000);
  api.ingest([ac(32.04)],'mock',now);tick(2000);
  assert.equal(api.viewKey(),coarse,'Follow remains in the same rounded weather key');
  const settled=state().view;
  assert.ok(settled.lat>32.03,'Follow left the original narrow-range METAR bounds');
  stop('follow-chip');
  api.updateWeatherDataStatus();
  assert.doesNotMatch(elem('weather-data-status').textContent,/no reports|no samples/,
    'uncovered map center cannot display older area weather status');
  start=requests.length;runDue(201);
  const refreshed=routesSince(start);
  for(const name of ['/api/weather','/api/metar']){
    assert.ok(refreshed[name],'Stop schedules fresh weather for '+name);
    assert.ok(distanceNm(routeCenter(refreshed[name]),settled)<0.06,'Stop refresh center for '+name);
  }
  weatherReply(refreshed,77,'KNEW');
  reply(refreshed['/api/adsb'],[]);await flush();
}

(async ()=>{
  api.ingest([ac(32.1),ac(32.2,'def456')],'mock',now);
  find(); tick(2000);
  assert.equal(state().followHex,'abc123');
  event('detail-close','click'); assert.equal(state().selected,'');assert.equal(state().followHex,'abc123');
  tick(5000);api.ingest([ac(32.9),ac(32.2,'def456')],'mock',now);tick(1000);
  assert.ok(close(state().view.lat,32.9));
  // Successful response omits the target; freeze immediately and retain it through expiry.
  tick(5000);api.ingest([],'mock',now);tick(0);
  assert.match(state().chip,/STALE/);assert.equal(state().view.lat,32.9);
  tick(61000);api.ingest([],'mock',now);tick(0);
  assert.equal(state().count,1,'other expired traffic must be evicted; only requested target retained');
  assert.equal(state().view.lat,32.9,'camera must not return home');
  const beforeDrag=state().view.lat;drag(100,100,40,80);assert.equal(state().view.lat,beforeDrag,'Follow drag must not unlock');
  scheduledPoll();assert.ok(close(queryLat(latestTraffic()),32.9),'query must stay near retained target');
  assert.equal(reply(latestTraffic(),[ac(32.91,'abc123',1000)]),1,'old sample must reach the app');
  await flush();tick(0);
  assert.equal(state().view.lat,32.9,'stale fix must not move target');
  // Failed request still retains camera and independent Stop affordance.
  api.poll();latestTraffic().reject(Error('offline'));await flush();tick(0);
  assert.equal(state().view.lat,32.9);assert.match(state().chip,/STALE/);
  assert.equal(state().track.missing,true);
  // Fresh same-ID return reacquires camera, and panel remains closed.
  scheduledPoll();reply(latestTraffic(),[ac(32.95)]);await flush();tick(1000);
  assert.ok(close(state().view.lat,32.95));assert.doesNotMatch(state().chip,/STALE/);assert.equal(state().selected,'');
  await exerciseStop('follow-chip',true,'btn-home');
  // Pollable, reachable airborne target; re-enter Follow independently for each control/state pair.
  for(const [control,stale,homeControl] of [
    ['follow-chip',false,'follow-chip'],['btn-follow',false,'btn-home'],['btn-follow',true,'follow-chip'],
  ]) {
    const frame = await pollReply([ac(32.1)]);
    assert.equal(frame.n,1);
    find();tick(2000);
    if(control==='btn-follow') assert.equal(state().selected,'abc123','aircraft panel Stop must be available');
    await exerciseStop(control,stale,homeControl);
  }
  // v30: Follow queries at least the whole visible viewport (never less than
  // 1.6x the range). A moving target beyond that healthy query must first miss,
  // then be found by a bounded stale retry.
  const seed=await pollReply([ac(32.11)]);assert.equal(seed.n,1);
  find();tick(2000);event('detail-close','click');
  api.setRange(10);
  const seenAt=state().track.seenAt, frozen={lat:state().track.lat,lon:state().track.lon};
  const moved=ac(32.11+6/60);
  assert.ok(distanceNm(frozen,moved)>5.9 && distanceNm(frozen,moved)<6.1);
  tick(30000);
  const miss=await pollReply([moved]);tick(0);
  assert.ok(trafficQuery(miss.req).radius>=2 && trafficQuery(miss.req).radius<6,'healthy Follow query covers the viewport but not the moved target');
  assert.equal(miss.n,0,'moving target must genuinely fall outside the narrow query');
  assert.equal(state().track.seenAt,seenAt,'must not fabricate a fresh position');
  assert.match(state().chip,/STALE/);
  assertCenter(state().view,frozen,'miss must retain the last confirmed position');
  tick(4000);
  const recovered=await pollReply([moved]);tick(0);
  assert.ok(trafficQuery(recovered.req).radius>=4 && trafficQuery(recovered.req).radius<=10,'stale reacquisition must be bounded');
  assert.equal(recovered.n,1);assert.equal(state().range,10,'display zoom must remain 1 NM');
  assertCenter(state().track,moved,'the new confirmed position must reacquire');
  assert.ok(distanceNm(state().view,moved)<0.1,'the camera must track the verified fix (including normal extrapolation)');
  assert.doesNotMatch(state().chip,/STALE/);
  await exerciseStop('follow-chip',false,'btn-home');
  api.setRange(250);
  // Pan while not following; preserve view, search current area, Home returns saved center.
  drag(100,100,120,100);const center=state().view;assert.match(state().chip,/FREE MAP/);
  tick(6000);assert.equal(state().view.lat,center.lat);assert.equal(state().view.lon,center.lon);
  scheduledPoll();assert.ok(close(queryLat(latestTraffic()),center.lat));reply(latestTraffic(),[]);await flush();
  api.fetchWxGrid(); const wxURL = new URL(lastRequest().url,'http://example.test');
  assert.ok(close(+wxURL.searchParams.get('latitude').split(',')[17],center.lat));
  lastRequest().resolve({ok:true,status:200,json:()=>Promise.resolve([])}); await flush();
  api.fetchMetars(); const bbox = new URL(lastRequest().url,'http://example.test').searchParams.get('bbox').split(',').map(Number);
  assert.ok(close((bbox[0]+bbox[2])/2,center.lat));
  lastRequest().resolve({ok:true,status:200,json:()=>Promise.resolve([])}); await flush();
  home();tick(1000);assert.ok(close(state().view.lat,32));assert.equal(state().home.lat,32);
  await exerciseSecondPan();
  await exerciseHomeWeather();
  await exerciseFollowDuringPan();
  await exerciseTouchGestures();
  await exerciseLatencyAndQuota();
  // Prune old tiles, retain recently used tile without creating another Image.
  for(let i=0;i<901;i++){now++;api.tile('old'+i);}
  now++;api.tile('newest');
  intervals.get(15000)();const retainedTiles=state().tileCount;assert.ok(retainedTiles<=751);
  api.tile('newest');assert.equal(state().tileCount,retainedTiles,'visible recent tile must not be evicted');
  // Resume schedules one feed request without changing saved Home.
  docEvents.get('visibilitychange')();assert.equal(state().home.lat,32);
  await exerciseLateGpsAfterClose();
  await exerciseRejectedFutureMetar();
  await exerciseStopOutsideWeatherCoverage();
  await exerciseStopAcrossRoundedKeyInsideCoverage();
  console.log('PASS weather coverage after Stop, future METAR rejection, delayed GPS after Settings close and pointer cancel; card close, locked drag, immediate/long gap, stale position rejection, failed fetch, same-ID reacquire, both live/stale Stop controls, obsolete reply, Free Map and explicit Home without writes, bounded radius-aware 4 NM reacquisition, free-map repeated settled pans/traffic/weather/debounce, repeated touch drags and two-finger pinch, Home weather handoff, overlapping Follow and pan poll, recent tile retention, resume');
})().catch(e=>{console.error(e);process.exitCode=1;});
