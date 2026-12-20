/* Deterministic test of the actual app.js IIFE, with browser/network services
 * replaced by mocks. No external traffic, no browser-rendering claims.
 * Run: node tests/follow-regression.cjs [path/to/app.js] */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const file = process.argv[2] || path.join(__dirname, '../web/app.js');
let now = 1797726000000;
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
const win = { document:doc, addEventListener(k,f){winEvents.set(k,f);}, FLIGHT_WEB_CONFIG:{}, location:{origin:'https://flight.example'}, innerWidth:844, innerHeight:390 };
const sandbox = {
  window:win, document:doc, navigator:{onLine:true}, Date:Clock, console, Math, URL, URLSearchParams, Image: class { set src(value) { if (value) { this.naturalWidth=128; this.naturalHeight=128; if (this.onload) this.onload(); } } },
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
    ingest, enterReplay, leaveReplay, startFollow, returnHome, clock:()=>Date.now(), source:()=>provider,
    markReplay(hex){replay.pick={hex}; replay.pickTrail=[{hex}];},
    picked:()=>replay.pick, hist:(t)=>replayHistory.at(t,Date.now()), live:(id)=>aircraft[id],
    glide, updateCamera, updateChrome, poll, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);

const api=win.oracle;
const id='abc123', publicRow={hex:id,flight:'UAL140',dbFlags:0,r:'N123UA',lat:32,lon:-111,seen_pos:0};
const latest=()=>requests.filter(r=>r.url.startsWith('/api/adsb?')).at(-1);
const flush=()=>new Promise(setImmediate);
function receive(req,row,source='adsb.lol',origin='https://flight.example') {
  req.resolve({ok:true,status:200,redirected:false,url:origin+req.url,
    headers:{get:k=>k==='X-Flight-Aircraft-Source'?source:null},json:async()=>({now,ac:[row]})});
}
(async()=>{
  api.poll();receive(latest(),publicRow);await flush();
  now+=2500;api.poll();receive(latest(),publicRow);await flush();
  const historical=now;api.enterReplay();api.markReplay(id);api.leaveReplay();api.startFollow(id);
  now+=6000;api.poll();const held=latest();api.returnHome();api.enterReplay();api.markReplay(id);
  const cover=api.state().coverage, observed=api.live(id).seenAt;
  receive(held,{hex:id,dbFlags:8});await flush();
  assert.ok(!api.hist(historical)?.points.some(p=>p.hex===id),'late trusted restriction must erase prior Replay');
  assert.equal(api.picked(),null,'late trusted restriction clears selected Replay plane');
  assert.equal(api.live(id).reg,'');assert.ok(api.live(id).detailRestricted);
  assert.equal(api.live(id).seenAt,observed);assert.equal(api.state().coverage,cover);
  api.leaveReplay();now+=5000;api.poll();receive(latest(),publicRow);await flush();
  assert.ok(api.live(id).detailRestricted,'contradictory current public data cannot undo quarantine');
  assert.equal(api.live(id).reg,'');assert.equal(api.live(id).callsign,'');
  const ordinary={...publicRow,hex:'bcdef1'};
  now+=5000;api.poll();receive(latest(),ordinary);await flush();
  now+=5000;api.startFollow(ordinary.hex);api.poll();const unknown=latest();api.returnHome();api.enterReplay();api.markReplay(ordinary.hex);
  receive(unknown,{hex:ordinary.hex,dbFlags:8},'Aircraft feed');await flush();
  assert.equal(api.picked().hex,ordinary.hex,'unknown source cannot redact obsolete data');
  assert.equal(api.live(ordinary.hex).detailRestricted,false);
  api.leaveReplay();now+=5000;api.startFollow(ordinary.hex);api.poll();const foreign=latest();
  api.returnHome();api.enterReplay();api.markReplay(ordinary.hex);
  receive(foreign,{hex:ordinary.hex,dbFlags:8},'adsb.lol','https://not-the-app.example');await flush();
  assert.equal(api.picked().hex,ordinary.hex,'cross-origin delivery cannot redact obsolete data');
  console.log('PASS trusted obsolete privacy-only revocation, live hold and ignored untrusted source');
})().catch(e=>{console.error(e);process.exitCode=1;});
