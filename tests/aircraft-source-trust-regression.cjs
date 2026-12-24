/* Deterministic test of the actual app.js IIFE, with browser/network services
 * replaced by mocks. No external traffic, no browser-rendering claims.
 * Run: node tests/follow-regression.cjs [path/to/app.js] */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const file = process.argv[2] || path.join(__dirname, '../web/app.js');
let now = 1760000000000;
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
    ingest, glide, updateCamera, updateChrome, updateDynamicText, poll, snapshot:(hex)=>aircraft[hex], dataSource:()=>provider, enableEmergency:()=>{S.alerts=3;}, seenCount:()=>alertState.seen.size, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);

const api=win.oracle;
const testNow=()=>now;
const traffic=()=>elem('traffic').textContent;
const ac=(hex,lat,age=0,emergency='none')=>({hex,lat,lon:-111,flight:'UAL140',seen_pos:age,dbFlags:0,emergency});
const resolve=(source,rows,stamp)=>requests.at(-1).resolve({ok:true,status:200,
  headers:{get:k=>k==='X-Flight-Aircraft-Source'?source:null},json:async()=>({ac:rows,now:stamp})});
const flush=()=>new Promise(setImmediate);

(async()=>{
  for (const stamp of [undefined, now+1, now-31000]) {
    api.poll();resolve('adsb.lol',[ac('abc123',32.01,0,'general')],stamp);await flush();api.updateChrome();
    assert.equal(api.snapshot('abc123'),undefined,'untrusted clock must not create marker');
    assert.equal(api.state().coverage,null);
    assert.match(traffic(),/stale/i);
  }
  api.poll();resolve('adsb.lol',[],now-31000);await flush();api.updateChrome();
  assert.doesNotMatch(traffic(),/No aircraft detected/);
  api.poll();resolve('adsb.lol',[ac('abc123',32.01)],now);await flush();
  const was=api.snapshot('abc123').seenAt;
  now+=1000;api.poll();
  resolve('airplanes.live',[{...ac('abc123',32.09,1,'general'),flight:'UAL141',seen:0,alt_baro:'ground'}],now);
  await flush();
  let a=api.snapshot('abc123');
  assert.equal(a.seenAt,was);assert.equal(a.lat,32.01);
  assert.equal(a.callsign,'UAL141');assert.equal(a.ground,true);assert.equal(a.emergency,true);
  api.ingest([],'airplanes.live',now);
  now+=1000;api.poll();resolve('airplanes.live',[{...ac('abc123',32.10,2,'none'),seen:0,flight:'UAL142'}],now);await flush();
  a=api.snapshot('abc123');assert.equal(a.seenAt,was);assert.equal(a.callsign,'UAL142');assert.ok(a.missing);
  now+=1000;api.poll();resolve('adsb.lol',[ac('abc123',32.11,6)],now-2000);await flush();
  assert.equal(api.snapshot('abc123').seenAt,was);
  const count=requests.length;doc.visibilityState='hidden';api.poll();assert.equal(requests.length,count);
  doc.visibilityState='visible';api.poll();const active=requests.length;
  docEvents.get('visibilitychange')();docEvents.get('visibilitychange')();assert.equal(requests.length,active);
  api.ingest(Array.from({length:1050},(_,i)=>ac(i.toString(16).padStart(6,'0'),32.02)), 'adsb.lol', now);
  assert.ok(api.seenCount()<=1024);
  now+=1801000;api.updateDynamicText();assert.equal(api.seenCount(),0);
  console.log('PASS trusted source time, honest empty coverage, monotonic failover/metadata, hidden wake and bounded alerts');
})().catch(e=>{console.error(e);process.exitCode=1;});
