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
    center:(lat,lon)=>{view.lat=lat;view.lon=lon;invalidateGestureRequests();}, updateWeatherDataStatus, reportAge:()=>{if(typeof updateReportAge==="function") updateReportAge();}, ingest, glide, updateCamera, updateChrome, updateDynamicText, poll, snapshot:(hex)=>aircraft[hex], dataSource:()=>provider, enableEmergency:()=>{S.alerts=3;}, schedule, applyHome, tile, selectAircraft,
    metarRow:(id)=>(metars||[]).find(r=>r.icaoId===id), viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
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

const metar=()=>requests.filter(r=>r.url.startsWith('/api/metar?bbox='));
const forecast=()=>requests.filter(r=>r.url.startsWith('/api/weather?'));
const box=r=>r.url.split('=')[1].split(',').map(Number);
const json=(request, data)=>request.resolve({ok:true,status:200,json:async()=>data});
const sample=(icaoId,lon,when)=>({icaoId,lat:10,lon,obsTime:when/1000,fltCat:'VFR'});
(async()=>{
  api.enableMapWeather();
  api.center(10,179.9);api.fetchWxGrid();api.fetchMetars();
  const p=new URLSearchParams(forecast()[0].url.split('?')[1]);
  const lon=p.get('longitude').split(',').map(Number);
  assert.equal(lon.length,35);assert.ok(lon.every(x=>x>=-180&&x<=180),'all forecast samples have legal longitude');
  assert.ok(lon.some(x=>x>179)&&lon.some(x=>x< -179));
  assert.equal(metar().length,2);
  assert.ok(metar().every(r=>{const [s,w,n,e]=box(r);return s>=-90&&n<=90&&s<n&&w>=-180&&e<=180&&w<e;}));
  const [west,east]=metar();
  json(west,[sample('KAAA',179.9,now-60000),sample('KBBB',179.99,now)]);await flush();
  assert.equal(api.state().metarIds,'','no state before both halves or deadline settle');
  json(east,[sample('kaaa',-179.95,now),sample('KCCC',-179.8,now)]);await flush();api.updateWeatherDataStatus();
  assert.equal(api.state().metarIds,'KAAA,KBBB,KCCC');assert.equal(api.metarRow('KAAA').lon,-179.95);
  assert.match(elem('weather-data-status').textContent,/METAR observed/);
  api.center(10,-179.9);api.fetchMetars();
  const failed=metar().slice(-2);assert.equal(metar().length,4);
  json(failed[0],[sample('KAAA',179.9,now-120000)]);await flush();
  advance(15000);await flush();api.updateWeatherDataStatus();
  assert.equal(failed[1].opts.signal.aborted,true);
  assert.equal(api.metarRow('KAAA'),undefined,'older duplicate cannot revive accepted station');
  assert.match(elem('weather-data-status').textContent,/METAR partial/);
  json(failed[1],[sample('KLAT',-179.91,now)]);await flush();assert.equal(api.metarRow('KLAT'),undefined);
  api.center(10,179.9);api.fetchMetars();const obsolete=metar().slice(-2);assert.equal(metar().length,6);
  api.center(10,-120);api.fetchMetars();
  api.center(10,-111);api.fetchMetars();
  assert.equal(metar().length,6,'no concurrent extra groups while the old group is pending');
  json(obsolete[0],[sample('KOLD',179.91,now)]);json(obsolete[1],[]);await flush();
  assert.equal(metar().length,7,'one coalesced latest ordinary viewport request');
  assert.ok(box(metar()[6])[1]>-113&&box(metar()[6])[3]<-109);
  assert.equal(api.metarRow('KOLD'),undefined,'obsolete area does not repaint');
  json(metar()[6],[]);await flush();api.updateWeatherDataStatus();
  assert.match(elem('weather-data-status').textContent,/METAR: no reports/);
  api.center(10,179.9);api.fetchMetars();
  const returned=metar().slice(-2);
  json(returned[0],[sample('KAAA',179.91,now-180000)]);json(returned[1],[]);await flush();
  assert.equal(api.metarRow('KAAA'),undefined,'fresh -> empty -> older never resurrects across view changes');
  api.updateWeatherDataStatus();
  assert.match(elem('weather-data-status').textContent,/older reports ignored/);
  api.center(10,70);api.fetchWxGrid();
  const currentAt=now;
  const grid=stamp=>Array.from({length:35},()=>({current:{time:new Date(stamp).toISOString(),temperature_2m:72,wind_speed_10m:5,wind_direction_10m:0,cloud_cover:0,precipitation:0}}));
  json(forecast().at(-1),grid(currentAt));await flush();api.updateWeatherDataStatus();
  assert.match(elem('weather-data-status').textContent,/Forecast valid/);
  advance(300000);api.fetchWxGrid();json(forecast().at(-1),[]);await flush();
  advance(300000);api.fetchWxGrid();json(forecast().at(-1),grid(currentAt-60000));await flush();api.updateWeatherDataStatus();
  assert.match(elem('weather-data-status').textContent,/Forecast unavailable · older samples ignored/);
  api.center(89.9,-179.9);api.fetchWxGrid();api.fetchMetars();
  const north=new URLSearchParams(forecast().at(-1).url.split('?')[1]).get('latitude').split(',').map(Number);
  assert.ok(north.every(x=>x>=-90&&x<=90));assert.ok(north.includes(90));
  assert.ok(metar().slice(-2).every(r=>box(r)[2]===90));
  console.log('PASS wrapped 35-point forecast, two METAR halves and newest station dedup, partial deadline, obsolete discard, and one coalesced ordinary box');
})().catch(e=>{console.error(e);process.exitCode=1;});
