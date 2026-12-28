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
  fetch(url,opts){return new Promise((resolve,reject)=>requests.push({url,opts,resolve,reject}));},
};
const source = fs.readFileSync(file,'utf8');
const mark = '/* ---------------------------------------------------------------- boot */';
const split = source.indexOf(mark);
assert.ok(split >= 0, 'expected script structure');
/* Keep production handlers and functions unmodified. Bypass visual boot only and
 * expose internal state to assertions without adding a production test API. */
vm.runInNewContext(source.slice(0,split) + `
  window.oracle = {
    ingest, glide, updateCamera, updateChrome, poll, schedule, applyHome, tile, selectAircraft, startFollow,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);
const api = win.oracle;
const card=()=>elem('detail-body').textContent;
const live='adsb.lol';
const aircraft=(hex,flight,more)=>({hex,flight,lat:32.01,lon:-111,seen_pos:1,dbFlags:0,...more});
const seed=(rows,provider=live)=>{ now+=1; api.ingest(rows,provider,now); };

/* v31: Keith approved an on-demand same-origin callsign-route lookup for public
 * commercial callsigns. Only that request is allowed; any other enrichment is not. */
const routeReqs=()=>requests.filter(r=>/^\/api\/route\?callsign=/.test(String(r.url)));
/* FC-80: the selected/followed airline flight also gets one same-origin flight-times lookup. */
const timesReqs=()=>requests.filter(r=>/^\/api\/flight-times\?callsign=/.test(String(r.url)));
const otherReqs=()=>requests.filter(r=>!/^\/api\/(route\?callsign|flight-times\?callsign|elevation\?lat)=/.test(String(r.url)));
const details=()=>card()+'\n'+elem('detail-source').textContent+'\n'+elem('detail-title').textContent;
function show(hex,row,provider=live){
  seed([aircraft(hex,'AAL123',{alt_baro:23000,gs:280,track:91,squawk:'1200',
    r:'N99XYZ',t:'B738',desc:'BOEING 737-800',...row})],provider);
  api.selectAircraft(hex);
  return details();
}
(async()=>{
  const visible=show('abc123',{});
  assert.equal(otherReqs().length,0,'tapping a public commercial aircraft must not make an enrichment request other than the same-origin callsign route');
  assert.equal(routeReqs().length,1,'public commercial selection makes one same-origin route lookup');
  assert.equal(timesReqs().length,1,'public commercial selection makes one same-origin flight-times lookup');
  assert.match(timesReqs()[0].url,/^\/api\/flight-times\?callsign=AAL123&lat=32\.0100&lon=-111\.0000&track=91\.0$/,'flight-times lookup carries the live position and track');
  assert.match(routeReqs()[0].url,/^\/api\/route\?callsign=AAL123&lat=32\.0100&lon=-111\.0000&track=91\.0$/,'route lookup carries the live position and track');
  assert.match(visible,/adsb\.lol/);assert.match(visible,/AAL123/);
  assert.match(visible,/Position age/);assert.match(visible,/Distance .* NM/);
  assert.match(visible,/Altitude 23,000 ft MSL/);assert.match(visible,/Ground speed 280 kt/);
  assert.match(visible,/Track 091 deg/);assert.match(visible,/32\.0100, -111\.0000/);
  assert.match(visible,/Squawk 1200/);assert.match(visible,/N99XYZ/);
  assert.doesNotMatch(visible,/Make and model|Airline:|Airline ·|Route:|BOEING|B738/);
  assert.equal(elem('btn-follow').textContent,'Follow');
  api.startFollow('abc123');assert.equal(elem('btn-follow').textContent,'Stop following');
  assert.match(details(),/Following: path shows last/);
  assert.equal(otherReqs().length,0,'Follow schedules ordinary radar traffic but does not call an enrichment service');
  assert.equal(routeReqs().length,1,'Follow does not repeat the route lookup');
  assert.equal(timesReqs().length,1,'Follow does not repeat the flight-times lookup');
  api.selectAircraft('');assert.equal(api.state().followHex,'abc123');
  for(const [hex,row] of [['abc124',{dbFlags:4}],['abc125',{dbFlags:8}],['abc126',{dbFlags:1}],
    ['abc127',{flight:'BLOCKED AAL123'}],['~bc128',{}],['abc129',{type:'non_icao'}]]){
    const protectedCard=show(hex,row);
    assert.match(protectedCard,/Identity withheld/i);
    assert.doesNotMatch(protectedCard,/N99XYZ|BOEING|B738|AAL123|ICAO [a-f0-9]{6}/i);
  }
  assert.equal(otherReqs().length,0);
  assert.equal(routeReqs().length,1,'withheld, restricted or unverified identities add no route lookup');
  assert.equal(timesReqs().length,1,'withheld, restricted or unverified identities add no flight-times lookup');
  const unknown=show('abc130',{dbFlags:undefined},'Aircraft feed');
  assert.match(unknown,/provider unverified/);assert.match(unknown,/AAL123/);
  assert.equal(otherReqs().length,0);
  assert.equal(routeReqs().length,1,'withheld, restricted or unverified identities add no route lookup');
  assert.equal(timesReqs().length,1,'withheld, restricted or unverified identities add no flight-times lookup');
  show('abc131',{r:'N88ABC'});
  seed([aircraft('abc131','AAL124',{dbFlags:8,r:'N88ABC'})]);
  assert.match(details(),/Identity withheld/i);assert.doesNotMatch(details(),/N88ABC|AAL124/i);
  assert.equal(otherReqs().length,0);
  assert.equal(routeReqs().length,1,'withheld, restricted or unverified identities add no route lookup');
  assert.equal(timesReqs().length,1,'withheld, restricted or unverified identities add no flight-times lookup');
  assert.doesNotMatch(source,/vrs-standing-data|\bDETAIL_ROUTE_HOST\b|\bdetailRoutes\b/);
  console.log('PASS live-only card values and Follow, no type or enrichment, PIA/LADD/masked tail privacy and reclassification');
})().catch(e=>{console.error(e);process.exitCode=1;});
