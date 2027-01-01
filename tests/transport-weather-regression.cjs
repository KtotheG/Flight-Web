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
  AbortController, window:win, document:doc, navigator:{onLine:true}, Date:Clock, console, Math, URLSearchParams, Image: class {},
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
    fetchRain, lookupStation, updateWeatherDataStatus, reportAge:()=>{if(typeof updateReportAge==="function") updateReportAge();}, ingest, glide, updateCamera, updateChrome, updateDynamicText, poll, snapshot:(hex)=>aircraft[hex], dataSource:()=>provider, enableEmergency:()=>{S.alerts=3;}, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  S.rain=1; view.lat=32; view.lon=-111; layout();
})();`,sandbox);

const api=win.oracle;
const testNow=()=>now;
const traffic=()=>elem('traffic').textContent;
const ac=(hex,lat,age=0,emergency='none')=>({hex,lat,lon:-111,flight:'UAL140',seen_pos:age,dbFlags:0,emergency});
const resolve=(source,rows,stamp)=>requests.at(-1).resolve({ok:true,status:200,
  headers:{get:k=>k==='X-Flight-Aircraft-Source'?source:null},json:async()=>({ac:rows,now:stamp})});
const flush=()=>new Promise(setImmediate);

function advance(ms) {
  now+=ms;
  for(const [id,t] of timeouts) if(t.due<=now) {timeouts.delete(id);t.fn();}
}
(async()=>{
  api.poll(); const stalled=requests.at(-1);
  advance(15000); await flush();
  assert.match(traffic(),/stale/i,'stalled headers must enter normal recovery');
  assert.equal(stalled.opts.signal.aborted,true);
  advance(4000); await flush();
  const stalledBody=requests.at(-1);
  stalledBody.resolve({ok:true,status:200,json:()=>new Promise(r=>{stalledBody.finish=r;})});await flush();
  advance(15000);await flush();
  assert.equal(stalledBody.opts.signal.aborted,true,'deadline also covers body');
  stalledBody.finish({ac:[ac('abc123',32.01)],now});await flush();
  assert.equal(api.snapshot('abc123'),undefined,'late body cannot overwrite');
  advance(8000);await flush();
  const quota=requests.at(-1);quota.resolve({ok:false,status:429,headers:{get:()=> '60'}});await flush();
  const before=requests.length;
  advance(59000);await flush();assert.equal(requests.length,before,'keep Retry-After');
  advance(1000);await flush();assert.equal(requests.length,before+1);
  api.enableMapWeather();api.fetchWxGrid();
  requests.at(-1).resolve({ok:true,status:200,json:async()=>[{current:{time:new Date(now).toISOString(),temperature_2m:75}}]});await flush();
  api.fetchMetars();requests.at(-1).resolve({ok:true,status:204});await flush();
  api.updateWeatherDataStatus();
  assert.match(elem('weather-data-status').textContent,/Forecast partial.*1\/35/);
  assert.match(elem('weather-data-status').textContent,/METAR: no reports/);
  api.fetchRain();advance(15000);await flush();api.updateWeatherDataStatus();
  assert.match(elem('weather-data-status').textContent,/Radar unavailable/);
  const report=(label,at)=>({ok:true,status:200,text:async()=>JSON.stringify([{rawOb:label,obsTime:at/1000}])});
  api.lookupStation('KAAA');requests.at(-1).resolve(report('CURRENT',now));await flush();
  api.lookupStation('KAAA');requests.at(-1).resolve(report('OLDER',now-1200000));await flush();
  assert.match(elem('weather-report').textContent,/CURRENT/);assert.doesNotMatch(elem('weather-report').textContent,/OLDER/);
  api.lookupStation('KAAA');const late=requests.at(-1);api.lookupStation('invalid');
  late.resolve(report('LATE',now));await flush();assert.equal(elem('weather-report').textContent,'Enter four ICAO letters');
  api.lookupStation('KAAA');requests.at(-1).resolve(report('CURRENT',now));await flush();
  advance(5400001);api.reportAge();assert.match(elem('weather-report').textContent,/stale/);

  // The only periodic live weather tick and foreground share the same TTL.
  const weatherCount=()=>requests.filter(r=>/\/api\/(weather\?|metar\?|rainviewer)/.test(r.url)).length;
  const hiddenCount=weatherCount();
  doc.visibilityState='hidden';sandbox.navigator.onLine=false;
  for(let i=0;i<12;i++){advance(60000);for(const [ms,tick] of intervals) if(ms===60000||ms===300000) tick();await flush();}
  assert.equal(weatherCount(),hiddenCount,'no background/offline live weather');
  doc.visibilityState='visible';docEvents.get('visibilitychange')();await flush();
  assert.equal(weatherCount(),hiddenCount,'offline foreground does not fetch weather');
  sandbox.navigator.onLine=true;winEvents.get('online')();docEvents.get('visibilitychange')();await flush();
  assert.equal(weatherCount(),hiddenCount+3,'three enabled layers refetch once each despite dual wake');
  intervals.get(60000)();await flush();
  assert.equal(weatherCount(),hiddenCount+3,'periodic tick shares wake TTL');
  console.log('PASS bounded fetch and body, late discard, 429, radar deadline, forecast partial, METAR empty/rollback/intent/age');
})().catch(e=>{console.error(e);process.exitCode=1;});
