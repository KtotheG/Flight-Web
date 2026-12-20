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
  window:win, document:doc, navigator:{onLine:true}, Date:Clock, console, Math, URLSearchParams, AbortController, TextDecoder, Image: class {},
  localStorage:{getItem:()=>JSON.stringify({home:{lat:32,lon:-111},range:250}), setItem(key,value){settingsWrites.push({key,value});}},
  setTimeout(fn,ms){const id=++sequence; timeouts.set(id,{fn,ms,due:now+ms});return id;},
  clearTimeout(id){timeouts.delete(id);}, setInterval(fn,ms){const id=++sequence;intervals.set(ms,fn);return id;},
  fetch(url,opts){return new Promise((resolve,reject)=>requests.push({url,opts,resolve,reject,at:now}));},
};
const source = fs.readFileSync(file,'utf8');
const mark = '/* ---------------------------------------------------------------- boot */';
const split = source.indexOf(mark);
assert.ok(split >= 0, 'expected script structure');
/* Keep production handlers and functions unmodified. Bypass visual boot only and
 * expose internal state to assertions without adding a production test API. */
vm.runInNewContext(source.slice(0,split) + `
  window.oracle = {
    ingest, glide, updateCamera, updateChrome, poll, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);
const api = win.oracle;
const flush = ()=>new Promise(setImmediate);
const card=()=>elem('detail-body').textContent;
const live='adsb.lol';
const aircraft=(hex,flight,more)=>({hex,flight,lat:32.01,lon:-111,seen_pos:1,dbFlags:0,...more});
const seed=(rows,provider=live)=>api.ingest(rows,provider,now);
const vrs=(callsign,origin='LIRF',dest='EHAM')=>({callsign,airline_code:callsign.slice(0,3),airport_codes:origin+'-'+dest,
  _airports:[{icao:origin,iata:'FCO',location:'Rome'},{icao:dest,iata:'AMS',location:'Amsterdam'}]});
const reply=(req,obj)=>req.resolve({ok:true,text:async()=>JSON.stringify(obj)});
const a=(more)=>aircraft('abc123','ITY110',{r:'EI-TST',t:'A321',desc:'AIRBUS A321-272NX',...more});
const b=(more)=>aircraft('def456','UAL140',{t:'B78X',...more});

function advance(ms) {
  now += ms;
  for (const [id,t] of [...timeouts]) {
    if (t.due<=now && timeouts.delete(id)) t.fn();
  }
}
const c = ()=>aircraft('ff0123','AAL771',{t:'A321'});
const throttled = (req,header)=>req.resolve({ok:false,status:429,headers:{get:()=>header}});
(async()=>{
  seed([a(),b(),c()]);
  api.updateChrome();assert.equal(requests.length,0);
  api.selectAircraft('abc123');
  api.selectAircraft('def456');
  if (process.env.VRS_BASELINE_429 === '1') {
    throttled(requests[1], '10');await flush();
    api.selectAircraft('ff0123');
    assert.equal(requests.length,2,'429 puts every callsign into shared cooldown');
    return;
  }
  assert.equal(requests.length,1,'distinct taps must share minimum outbound start spacing');
  advance(1499);assert.equal(requests.length,1);
  advance(1);assert.equal(requests.length,2);
  assert.equal(requests[1].at-requests[0].at,1500);
  throttled(requests[1], '10');await flush();
  api.selectAircraft('ff0123');
  advance(9999);assert.equal(requests.length,2,'429 puts every callsign into shared cooldown');
  advance(1);assert.equal(requests.length,3);
  assert.match(requests[2].url,/AAL771\.json$/);
  throttled(requests[2], null);await flush(); // Retry-After not exposed by CORS
  api.selectAircraft('abc123');
  advance(59000);assert.equal(requests.length,3);
  seed([a(),b(),c()]); // live snapshot refreshes eligibility, no lookup by ingest
  assert.equal(requests.length,3);
  advance(999);assert.equal(requests.length,3);
  advance(1);assert.equal(requests.length,4,'absent header defaults to 60 seconds');
  const httpDate = new Date(now+8000).toUTCString(), dateDelay=Date.parse(httpDate)-now;
  throttled(requests[3], httpDate);await flush();
  seed([a({flight:'ITY114'}),b({flight:'UAL141'}),c()]);
  api.selectAircraft('abc123');api.selectAircraft('def456'); // only latest queued request
  advance(dateDelay-1);assert.equal(requests.length,4,'HTTP-date deadline must be respected');
  advance(1);assert.equal(requests.length,5);
  assert.match(requests[4].url,/UAL141\.json$/,'only latest valid deferred tap starts');
  api.selectAircraft('abc123');api.selectAircraft('');advance(1500);
  assert.equal(requests.length,5,'close clears deferred tap');
  throttled(requests[4], '8');await flush();
  api.selectAircraft('abc123');seed([a({flight:'ITY114'})],'Replay');advance(8000);
  assert.equal(requests.length,5,'replay clears deferred tap');
  seed([a({flight:'ITY115'}),b({flight:'UAL142'})]);api.selectAircraft('abc123');
  throttled(requests[5], '8');await flush();
  api.selectAircraft('def456');seed([b({flight:'UAL142',dbFlags:8})]);advance(8000);
  assert.equal(requests.length,6,'protected change clears deferred tap');
  seed([a({flight:'ITY116'}),b({flight:'UAL143'})]);api.selectAircraft('abc123');
  assert.equal(requests.length,7);throttled(requests[6], '120');await flush();
  api.selectAircraft('def456');advance(120000);assert.equal(requests.length,7,'expired observation is not sent after cooldown');
  console.log('PASS VRS rate budget: cross-callsign spacing, shared Retry-After/header fallback, and latest valid tap only');
})().catch(e=>{console.error(e);process.exitCode=1;});
