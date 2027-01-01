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
  window:win, document:doc, navigator:{onLine:true}, Date:Clock, console, Math, URLSearchParams, AbortController, Image: class {},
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
    ingest, glide, updateCamera, updateChrome, updateDynamicText, poll, snapshot:(hex)=>aircraft[hex], dataSource:()=>provider, enableEmergency:()=>{S.alerts=3;}, schedule, applyHome, tile, selectAircraft, renderDetail,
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
  api.ingest([ac('abc123',32.01)],'adsb.lol',now);
  now+=1000;
  api.ingest([ac('abc123',32.02,2)],'adsb.lol',now);
  assert.equal(api.snapshot('abc123').lat,32.01,'non-Follow older observation must not move marker');
  api.ingest([ac('abc123',32.03,1)],'adsb.lol',now);
  assert.equal(api.snapshot('abc123').lat,32.01,'same observation time must not move marker');
  api.ingest([],'adsb.lol',now);api.updateChrome();
  assert.doesNotMatch(traffic(),/1 aircraft shown/);
  assert.ok(api.snapshot('abc123').missing);
  now+=60010;api.updateDynamicText();
  assert.equal(api.snapshot('abc123'),undefined,'expiry independent of received snapshots');
  api.poll();resolve('airplanes.live',[],now);await flush();api.updateChrome();
  assert.equal(traffic(),'No aircraft detected in this search');
  assert.equal(api.dataSource(),'airplanes.live');
  const oldCoverage=api.state().coverage;
  now+=1000;api.poll();resolve('airplanes.live',[ac('abc123',32.04)],now-2000);await flush();api.updateChrome();
  assert.equal(api.state().coverage.receivedAt,oldCoverage.receivedAt);
  assert.equal(api.dataSource(),'airplanes.live');
  assert.equal(traffic(),'No aircraft detected in this search');
  now+=1000;api.poll();resolve('unknown',[],now);await flush();api.updateChrome();
  assert.equal(api.dataSource(),'Aircraft feed');
  now+=1000;api.poll();resolve(null,[],now);await flush();assert.equal(api.dataSource(),'Aircraft feed');
  now+=1000;api.poll();requests.at(-1).reject(Error('offline'));await flush();api.updateChrome();
  assert.match(traffic(),/stale/i);
  now+=4000;api.poll();resolve('adsb.lol',[ac('abc123',32.01,0,'general')],now);await flush();
  api.enableEmergency();api.updateDynamicText();
  assert.ok(api.state().banner?.emergency);
  now+=60010;api.updateDynamicText();assert.equal(api.state().banner,null);
  const t = now;
  const observation = (emergency, squawk) => ({...ac('abc123',32.01,0,emergency), squawk});
  api.poll();resolve('adsb.lol',[observation('none','7500')],t);await flush();
  api.selectAircraft('abc123');
  now=t+30000;
  api.ingest([observation('general')],'adsb.lol',now);
  api.updateDynamicText(); api.renderDetail();
  assert.match(api.state().banner.text,/HIJACK.*7500/,'30 seconds remains eligible');
  assert.match(elem('detail-body').textContent,/Emergency: HIJACK/);
  now=t+31000;
  api.ingest([observation('general')],'adsb.lol',now);
  api.updateDynamicText(); api.renderDetail();
  assert.match(api.state().banner.text,/^EMERGENCY/,'fresh declaration must remain visible');
  assert.doesNotMatch(api.state().banner.text,/HIJACK|7500/,'banner must omit expired squawk');
  assert.match(elem('detail-body').textContent,/Emergency: declared/);
  assert.doesNotMatch(elem('detail-body').textContent,/HIJACK|7500/,'card must omit expired squawk');
  console.log('PASS aircraft truth: monotonic non-Follow, stale TTL and banner timer, valid empty scan vs errors, exact provider and older-response coverage');
})().catch(e=>{console.error(e);process.exitCode=1;});
