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
    updateDynamicText, startFollow, setLayers:(m)=>{S.layers=m;}, observedStatus:()=>[observedCloud.status(), observedPrecip.status()],
    alerts:()=>({primed:alertState.primed, accepted:acceptedAircraftScan, banner}),
    ageText:()=>$('btm-age').textContent, feedState:(ok,at)=>{feedOk=ok; lastUpdate=at;},
    glide, updateCamera, updateChrome, poll, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);
const api=win.oracle;
const flush=()=>new Promise(setImmediate);
const latest=()=>requests.filter(r=>r.url.startsWith('/api/adsb?')).at(-1);
function send(req,rows,stamp=now){req.resolve({ok:true,status:200,redirected:false,url:'https://flight.example'+req.url,
  headers:{get:k=>k==='X-Flight-Aircraft-Source'?'adsb.lol':null},json:async()=>({now:stamp,ac:rows})});}
const plane=(hex,flight)=>({hex,flight,dbFlags:0,lat:32,lon:-111,seen_pos:0,gs:100,track:90,alt_baro:5000});
const html=fs.readFileSync(path.join(__dirname,'../web/index.html'),'utf8');
const css=fs.readFileSync(path.join(__dirname,'../web/app.css'),'utf8');
(async()=>{
  // Alert priming: rendering passes before the first accepted scan must not prime.
  api.updateDynamicText(); api.updateChrome(); now+=1000; api.updateDynamicText();
  assert.equal(api.alerts().primed,false,'empty rendering pass before any accepted scan must not prime alerts');
  api.poll(); const first=latest();
  now+=1500; api.updateDynamicText();
  send(first,[plane('abc123','UAL140')]); await flush();
  assert.equal(api.alerts().accepted,true);
  assert.equal(api.alerts().primed,true,'first accepted scan primes alerts');
  assert.ok(!api.alerts().banner || !/NEW AIRCRAFT/.test(api.alerts().banner.text),'existing plane in the first accepted scan is baseline, not new');
  now+=5000; api.poll(); send(latest(),[plane('abc123','UAL140'),plane('def456','SWA200')]); await flush();
  assert.match(api.alerts().banner?.text||'',/NEW AIRCRAFT\s+SWA200/,'later arrival is announced');

  // Stop affordance on the FOLLOWING badge.
  api.startFollow('abc123'); api.updateChrome();
  assert.match(elem('follow-chip').textContent,/FOLLOWING/);
  assert.match(elem('follow-chip').textContent,/STOP/,'FOLLOWING badge shows an explicit Stop affordance');

  // Explicit stale feed age.
  api.feedState(false, now-90000); api.updateDynamicText();
  assert.match(api.ageText(),/Feed stale · updated \d+ s ago/);

  // Static ergonomics and version checks.
  assert.doesNotMatch(html,/user-scalable\s*=\s*no|maximum-scale/,'page zoom allowed');
  assert.doesNotMatch(source,/gesturestart/,'no global pinch-zoom suppression');
  assert.match(css,/#radar \{[^}]*touch-action: none/);
  assert.match(css,/#replay-time \{[^}]*min-height: 44px/,'Replay slider touch target >= 44px');
  assert.match(css,/body\.portrait \.tb \{[^}]*font-size: 12px/,'portrait toolbar labels >= 12px');
  assert.match(css,/#detail-close, #btn-follow \{[^}]*min-height: 44px/);
  assert.match(css,/--hud-bottom/,'portrait Controls drawer reserves measured HUD height');
  assert.match(source,/OBSERVED_TILE_CACHE = 256/);
  assert.match(html,/flight-web-release" content="32"/);
  for (const x of ['app.css','config.js','manifest.json']) assert.ok(html.includes(x+'?v=32'), x+' v29'); assert.ok(html.includes('app.js?v=34'), 'app.js v29');
  console.log('PASS v29 alert priming, Stop affordance, stale feed age, zoom, touch targets and version tags');
})().catch(e=>{console.error(e);process.exitCode=1;});
