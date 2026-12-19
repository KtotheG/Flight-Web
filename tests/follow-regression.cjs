/* Deterministic test of the actual app.js IIFE, with browser/network services
 * replaced by mocks. No external traffic, no browser-rendering claims.
 * Run: node tests/follow-regression.cjs [path/to/app.js] */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const file = process.argv[2] || path.join(__dirname, '../web/app.js');
let now = 1000000;
let sequence = 0;
const requests = [];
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
      textContent: '', innerHTML: '', value: '', offsetHeight: 10, events,
      classList: {
        toggle(k,b) { if(b) classes.add(k); else classes.delete(k); },
        contains(k) { return classes.has(k); }, add(k) { classes.add(k); }, remove(k) { classes.delete(k); },
      },
      style: {setProperty(){}}, addEventListener(k,f) {events.set(k,f);},
      querySelectorAll() {return [];}, getContext() {return {};}, getAttribute(){return '0';}, setAttribute(){},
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
  window:win, document:doc, navigator:{onLine:true}, Date:Clock, console, Math, URLSearchParams, Image: class {},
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
    ingest, glide, updateCamera, updateChrome, poll, schedule, applyHome, tile,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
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
  req.resolve({ok:true,status:200,json:()=>Promise.resolve({ac})});
  return ac.length;
}
function lastRequest(){return requests[requests.length-1];}
function queryLat(req){return trafficQuery(req).lat;}
function assertCenter(a,b,msg) {
  assert.ok(distanceNm(a,b)<0.01,msg+' '+JSON.stringify(a)+' vs '+JSON.stringify(b));
}
function flush(){return new Promise(setImmediate);}
function scheduledPoll(){const id=state().pollTimer, task=timeouts.get(id);assert.ok(task,'poll timer');timeouts.delete(id);task.fn();}
function find(){elem('find-text').value='TEST123';event('find-form','submit');}
function stop(control='follow-chip'){event(control,'click');}
function home(control='follow-chip'){event(control,'click');}
async function pollReply(list) {scheduledPoll();const req=lastRequest();const n=reply(req,list);await flush();return {req,n};}
async function exerciseStop(control, stale, homeControl) {
  assert.equal(state().followHex,'abc123');
  if (stale) {api.ingest([],'mock',now);tick(0);assert.match(state().chip,/STALE/);}
  else assert.doesNotMatch(state().chip,/STALE/);
  api.poll();const pending=lastRequest();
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
  function replyAfterStop(){stop(control);return reply(pending,[ac(before.lat+0.01)]);}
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
  r['/api/metar']?.resolve({ok:true,status:200,json:async()=>[{icaoId:id}]});
}
async function exerciseSecondPan() {
  api.setRange(10);
  api.enableMapWeather();
  const writes=settingsWrites.length, saved=state().home;
  const ready=requests.length;
  intervals.get(60000)(); // prime the real interval-driven caches at Home
  const initialized=routesSince(ready);
  weatherReply(initialized,70,'KOLD');await flush();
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
  if(first['/api/adsb']) assert.equal(reply(first['/api/adsb'],[ac(a.lat,'f00bad')]),1);
  weatherReply(first,99,'KBAD');
  await flush();
  const ignoredOldTraffic=!state().trafficIds.includes('f00bad');
  const ignoredOldWeather=state().wxTemp!==99&&state().metarIds!=='KBAD';
  runDue(199);const earlySecond=requests.length-n;
  runDue(1);const second=routesSince(n),secondCount=requests.length-n;
  const expected=['/api/adsb','/api/metar','/api/weather'];
  assert.deepEqual({first:Object.keys(first).sort(),second:Object.keys(second).sort(),ignoredOldTraffic,ignoredOldWeather},
    {first:expected,second:expected,ignoredOldTraffic:true,ignoredOldWeather:true},
    'each settled pan must request all enabled feeds and reject the previous center');
  assert.deepEqual([earlyFirst,earlySecond,firstCount,secondCount],[0,0,3,3],'one request per route only after settle debounce');
  for(const r of expected) {
    assert.ok(distanceNm(routeCenter(first[r]),a)<0.06,'first settled center: '+r);
    assert.ok(distanceNm(routeCenter(second[r]),b)<0.06,'second settled center: '+r);
  }
  assert.equal(trafficQuery(second['/api/adsb']).radius,2);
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
  assert.equal(settingsWrites.length,writes,'pan and refresh do not write Home/settings');
  assertCenter(state().home,saved,'saved Home remains immutable during all pans');
  home('btn-home');tick(1000);assertCenter(state().view,saved,'Home still restores the saved center');
  assert.equal(settingsWrites.length,writes,'Home action does not write settings');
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
  scheduledPoll();assert.ok(close(queryLat(lastRequest()),32.9),'query must stay near retained target');
  assert.equal(reply(lastRequest(),[ac(32.91,'abc123',1000)]),1,'old sample must reach the app');
  await flush();tick(0);
  assert.equal(state().view.lat,32.9,'stale fix must not move target');
  // Failed request still retains camera and independent Stop affordance.
  api.poll();lastRequest().reject(Error('offline'));await flush();tick(0);
  assert.equal(state().view.lat,32.9);assert.match(state().chip,/STALE/);
  assert.equal(state().track.missing,true);
  // Fresh same-ID return reacquires camera, and panel remains closed.
  scheduledPoll();reply(lastRequest(),[ac(32.95)]);await flush();tick(1000);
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
  // 1 NM on screen is 2 NM queried while healthy. A moving target 4 NM away
  // must first miss the radius-aware provider, then be found by a bounded retry.
  const seed=await pollReply([ac(32.11)]);assert.equal(seed.n,1);
  find();tick(2000);event('detail-close','click');
  api.setRange(10);
  const seenAt=state().track.seenAt, frozen={lat:state().track.lat,lon:state().track.lon};
  const moved=ac(32.11+4/60);
  assert.ok(distanceNm(frozen,moved)>3.9 && distanceNm(frozen,moved)<4.1);
  tick(30000);
  const miss=await pollReply([moved]);tick(0);
  assert.equal(trafficQuery(miss.req).radius,2);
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
  scheduledPoll();assert.ok(close(queryLat(lastRequest()),center.lat));reply(lastRequest(),[]);await flush();
  api.fetchWxGrid(); const wxURL = new URL(lastRequest().url,'http://example.test');
  assert.ok(close(+wxURL.searchParams.get('latitude').split(',')[17],center.lat));
  lastRequest().resolve({ok:true,status:200,json:()=>Promise.resolve([])}); await flush();
  api.fetchMetars(); const bbox = new URL(lastRequest().url,'http://example.test').searchParams.get('bbox').split(',').map(Number);
  assert.ok(close((bbox[0]+bbox[2])/2,center.lat));
  lastRequest().resolve({ok:true,status:200,json:()=>Promise.resolve([])}); await flush();
  home();tick(1000);assert.ok(close(state().view.lat,32));assert.equal(state().home.lat,32);
  await exerciseSecondPan();
  // Prune old tiles, retain recently used tile without creating another Image.
  for(let i=0;i<901;i++){now++;api.tile('old'+i);}
  now++;api.tile('newest');
  intervals.get(15000)();assert.equal(state().tileCount,750);
  api.tile('newest');assert.equal(state().tileCount,750,'visible recent tile must not be evicted');
  // Resume schedules one feed request without changing saved Home.
  docEvents.get('visibilitychange')();assert.equal(state().home.lat,32);
  console.log('PASS actual app.js: card close, locked drag, immediate/long gap, stale position rejection, failed fetch, same-ID reacquire, both live/stale Stop controls, obsolete reply, Free Map and explicit Home without writes, bounded radius-aware 4 NM reacquisition, free-map repeated settled pans/traffic/weather/debounce, recent tile retention, resume');
})().catch(e=>{console.error(e);process.exitCode=1;});
