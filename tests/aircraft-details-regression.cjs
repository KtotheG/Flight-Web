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
    ingest, glide, updateCamera, updateChrome, poll, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);
const api = win.oracle;
function advanceBudget(ms=1500) {
  now+=ms;
  for (const [id,t] of [...timeouts]) if (t.due<=now && timeouts.delete(id)) t.fn();
}
const flush = ()=>new Promise(setImmediate);
const card=()=>elem('detail-body').textContent;
const live='adsb.lol';
const aircraft=(hex,flight,more)=>({hex,flight,lat:32.01,lon:-111,seen_pos:1,dbFlags:0,...more});
const seed=(rows,provider=live)=>{ now+=1; api.ingest(rows,provider,now); };
const vrs=(callsign,origin='LIRF',dest='EHAM')=>({callsign,airline_code:callsign.slice(0,3),airport_codes:origin+'-'+dest,
  _airports:[{icao:origin,iata:'FCO',location:'Rome'},{icao:dest,iata:'AMS',location:'Amsterdam'}]});
const reply=(req,obj)=>req.resolve({ok:true,text:async()=>JSON.stringify(obj)});
const a=(more)=>aircraft('abc123','ITY110',{r:'EI-TST',t:'A321',desc:'AIRBUS A321-272NX',...more});
const b=(more)=>aircraft('def456','UAL140',{t:'B78X',...more});
(async()=>{
  seed([a(),b()]);api.updateChrome();assert.equal(requests.length,0,'feed and animation cannot lookup aircraft');
  api.selectAircraft('abc123');
  assert.equal(requests.length,1,'first commercial tap starts one standing-data request');
  assert.equal(requests[0].url,'https://vrs-standing-data.adsb.lol/routes/IT/ITY110.json');
  assert.equal(requests[0].opts.credentials,'omit');
  assert.equal(requests[0].opts.referrerPolicy,'no-referrer');
  assert.match(card(),/Make and model: AIRBUS A321-272NX/);
  api.selectAircraft('abc123');assert.equal(requests.length,1,'repeat tap dedupes in-flight lookup');
  api.selectAircraft('def456');advanceBudget();assert.equal(requests.length,2);
  assert.ok(requests[0].opts.signal.aborted);
  reply(requests[0],vrs('ITY110'));await flush();
  assert.doesNotMatch(card(),/Rome|ITY110/);
  reply(requests[1],vrs('UAL140','KPHX','KORD'));await flush();
  assert.match(card(),/Airline · callsign match: United Airlines \(UAL\)/);
  assert.match(card(),/Likely route · callsign match/);
  assert.match(card(),/Make and model: Boeing 787-10 Dreamliner/);
  api.selectAircraft('');api.selectAircraft('def456');assert.equal(requests.length,2,'same callsign cached across close');
  api.selectAircraft('abc123');advanceBudget();assert.equal(requests.length,3);
  reply(requests[2],vrs('ITY110'));await flush();
  assert.match(card(),/Route: Rome \(FCO\) → Amsterdam \(AMS\)/);
  assert.match(card(),/ITA Airways \(ITY\)/);
  assert.match(elem('detail-source').textContent,/A321.*EI-TST/);
  seed([a({flight:'ITY111'}),b()]);api.updateChrome();assert.equal(requests.length,3);
  assert.doesNotMatch(card(),/Rome/,'changing callsign invalidates on screen without fetching');
  api.selectAircraft('abc123');advanceBudget();assert.equal(requests.length,4);
  reply(requests[3],{...vrs('ITY111'),airport_codes:'LIRF-LIMC-EHAM'});await flush();
  assert.match(card(),/Route: Unavailable/);assert.doesNotMatch(card(),/Likely route/);
  seed([a({flight:'ITY112',desc:'<script>alert(1)</script>'}),b()]);api.selectAircraft('abc123');
  advanceBudget();reply(requests[4],vrs('ITY999'));await flush();assert.match(card(),/Make and model: Airbus A-321/);
  assert.match(card(),/Route: Unavailable/);assert.doesNotMatch(card(),/script/);
  seed([a({flight:'ITY113'}),b()]);api.selectAircraft('abc123');
  advanceBudget();const overdue=requests[5];
  const timeout=[...timeouts.values()].find(t=>t.ms===3500);
  assert.ok(timeout);now+=3500;timeout.fn();
  assert.ok(overdue.opts.signal.aborted);
  reply(overdue,vrs('ITY113'));await flush();assert.match(card(),/Route: Unavailable/);
  api.selectAircraft('abc123');assert.equal(requests.length,6,'failed lookup debounced');
  for(const row of [a({flight:'N123AB',desc:'CESSNA 172S',t:'C172'}),a({dbFlags:4}),a({dbFlags:8}),
    a({dbFlags:1}),a({dbFlags:undefined}),a({seen_pos:62}),a({flight:'BLOCKED'}),
    aircraft('~bc123','ITY110',{r:'REDACT',desc:'SECRET MODEL'})]) {
    seed([row]);api.selectAircraft(row.hex);
    assert.match(card(),/Route: Unavailable/);
    if (row.flight === 'N123AB') assert.match(card(),/Make and model: CESSNA 172S/);
    assert.equal(requests.length,6,'private, expired, restricted or unverified aircraft cannot lookup');
    if (row.dbFlags&13 || row.hex[0]==='~' || row.flight==='BLOCKED') {
      assert.match(card(),/identity withheld/i);
      assert.doesNotMatch(card(),/ITA Airways|EI-TST|SECRET|abc123/i);
    }
  }
  seed([a()], 'Replay');api.selectAircraft('abc123');
  assert.match(card(),/Route: Unavailable/);
  seed([a()], 'mock');api.selectAircraft('abc123');
  assert.equal(requests.length,6,'replay and fixtures never request standing data');
  seed([a({flight:'ITY115'})]);api.selectAircraft('abc123');advanceBudget();
  assert.equal(requests.length,7);
  assert.equal(requests[6].opts.redirect,'error','browser must reject redirects without contacting another destination');
  requests[6].reject(new TypeError('redirect rejected'));
  await flush();
  assert.match(card(),/Route: Unavailable/);
  assert.equal(requests.length,7,'rejected redirect does not cause another lookup');
  assert.match(card(),/Airline · callsign match: ITA Airways \(ITY\)/);
  seed([a({flight:'ITY116'})]);api.selectAircraft('abc123');advanceBudget();
  requests[7].resolve({ok:false,status:404,text:async()=>''});
  await flush();
  assert.match(card(),/Airline · callsign match: ITA Airways \(ITY\)/);
  assert.match(card(),/Route: Unavailable/);
  assert.equal(requests.length,8);
  seed([a({flight:'ZZZ117'})]);api.selectAircraft('abc123');advanceBudget();
  reply(requests[8],vrs('ZZZ117'));await flush();
  assert.match(card(),/Airline: Not listed/,'a raw designator is not a verified airline name');
  assert.match(card(),/Route: Rome \(FCO\) → Amsterdam \(AMS\)/);
  assert.match(card(),/Likely route · callsign match/);
  const legs = [
    {icao:'VIJP',iata:'JAI',location:'Jaipur'},
    {icao:'VABB',iata:'BOM',location:'Mumbai'},
    {icao:'VOBL',iata:'BLR',location:'Bengaluru'}
  ];
  const examples = [
    ['VIJP-VABB-VOBL',[legs[2],legs[0],legs[1]],true],
    ['VIJP-VABB-VOBL',[legs[0],legs[2]],false],
    ['VIJP-VABB-VOBL',[legs[0],legs[0],legs[2]],false],
    ['VIJP-VABB-VIJP',legs,false],
    ['VIJP-vabb-VOBL',legs,false]
  ];
  for (const [i,[airport_codes,_airports,valid]] of examples.entries()) {
    const callsign='UAL'+(600+i);seed([a({flight:callsign})]);api.selectAircraft('abc123');advanceBudget();
    reply(requests[9+i],{callsign,airline_code:'UAL',airport_codes,_airports});await flush();
    assert.match(card(),/United Airlines/);
    if (valid) {
      assert.match(card(),/Jaipur \(JAI\) → Mumbai \(BOM\) → Bengaluru \(BLR\)/);
      assert.match(card(),/Listed itinerary \(stops included\) · current leg unverified/);
    } else {
      assert.match(card(),/Route: Unavailable/);
      assert.doesNotMatch(card(),/Listed itinerary/);
    }
  }
  assert.equal(settingsWrites.length,0);
  console.log('PASS aircraft details: selected-only, CORS URL privacy, cache, A→B, callsign changes, ambiguity/invalid data, timeout, private/protected, replay');
})().catch(e=>{console.error(e);process.exitCode=1;});
