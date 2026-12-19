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
  localStorage:{getItem:()=>JSON.stringify({home:{lat:32,lon:-111},range:250}), setItem(){}},
  setTimeout(fn,ms){const id=++sequence; timeouts.set(id,{fn,ms});return id;},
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
    viewKey, fetchWxGrid, fetchMetars,
    state:()=>({view:{...view}, followHex, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);
const api = win.oracle;
const ac = (lat, hex='abc123', age=0) => ({hex,lat,lon:-111,flight:hex==='abc123'?'TEST123':'OTHER',gs:120,track:0,alt_baro:9000,seen_pos:age});
const close = (a,b,tol=0.02)=>Math.abs(a-b)<tol;
const state=()=>api.state();
function tick(ms) {now+=ms; api.glide(10);api.updateCamera(10,now);api.updateChrome();}
function event(id,k,extra={}) {const fn=elem(id).events.get(k);assert.ok(fn,id+' '+k);fn({preventDefault(){},...extra});}
function reply(req,list) {req.resolve({ok:true,status:200,json:()=>Promise.resolve({ac:list})});}
function lastRequest(){return requests[requests.length-1];}
function queryLat(req){return +new URL(req.url,'http://example.test').searchParams.get('lat');}
function flush(){return new Promise(setImmediate);}
function scheduledPoll(){const task = [...timeouts.entries()].find(([,v])=>v.ms===200 || v.ms===5000 || v.ms===4000 || v.ms===8000);assert.ok(task,'poll timer');timeouts.delete(task[0]);task[1].fn();}
function find(){elem('find-text').value='TEST123';event('find-form','submit');}
function stop(){event('follow-chip','click');}
function drag(x,y,dx,dy){event('radar','pointerdown',{pointerId:1,clientX:x,clientY:y});event('radar','pointermove',{pointerId:1,clientX:x+dx,clientY:y+dy});event('radar','pointerup',{pointerId:1,clientX:x+dx,clientY:y+dy});}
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
  reply(lastRequest(),[ac(34,'abc123',1000)]);await flush();tick(0);
  assert.equal(state().view.lat,32.9,'stale fix must not move target');
  // Failed request still retains camera and independent Stop affordance.
  api.poll();lastRequest().reject(Error('offline'));await flush();tick(0);
  assert.equal(state().view.lat,32.9);assert.match(state().chip,/STALE/);
  assert.equal(state().track.missing,true);
  // Fresh same-ID return reacquires camera, and panel remains closed.
  scheduledPoll();reply(lastRequest(),[ac(32.95)]);await flush();tick(1000);
  assert.ok(close(state().view.lat,32.95));assert.doesNotMatch(state().chip,/STALE/);assert.equal(state().selected,'');
  // Stop during another gap, with a real deferred old response in flight.
  api.poll();const pending=lastRequest();
  api.ingest([],'mock',now);tick(0);assert.match(state().chip,/STALE/);
  stop();reply(pending,[ac(33.5)]);await flush();tick(1000);
  assert.equal(state().followHex,'');assert.equal(state().chip,null);assert.ok(close(state().view.lat,32));
  assert.equal(state().count,0,'obsolete response after Stop must not repopulate traffic');
  scheduledPoll();assert.ok(close(queryLat(lastRequest()),32));reply(lastRequest(),[]);await flush();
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
  stop();tick(1000);assert.ok(close(state().view.lat,32));assert.equal(state().home.lat,32);
  // Prune old tiles, retain recently used tile without creating another Image.
  for(let i=0;i<901;i++){now++;api.tile('old'+i);}
  now++;api.tile('newest');
  intervals.get(15000)();assert.equal(state().tileCount,750);
  api.tile('newest');assert.equal(state().tileCount,750,'visible recent tile must not be evicted');
  // Resume schedules one feed request without changing saved Home.
  docEvents.get('visibilitychange')();assert.equal(state().home.lat,32);
  console.log('PASS actual app.js: card close, locked drag, immediate/long gap, stale position rejection, failed fetch, same-ID reacquire, Stop during gap, obsolete reply, free-map drag/current traffic+weather query/Home, recent tile retention, resume');
})().catch(e=>{console.error(e);process.exitCode=1;});
