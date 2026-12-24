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
    updateWeatherDataStatus, updateChrome, setRain:(v)=>{S.rain=v;}, setLayers:(m)=>{S.layers=m;},
    pill:()=>{const c=$('weather-data-pill').classList;return {hidden:c.contains('hidden'), fading:c.contains('weather-pill-fading'), faded:c.contains('weather-pill-faded')};},
    glide, updateCamera, updateChrome, poll, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);
const api=win.oracle;
function fireDue(ms){ now+=ms; for (const [id,t] of [...timeouts].sort((a,b)=>a[1].due-b[1].due)) if (t.due<=now && timeouts.delete(id)) t.fn(); }
const pillTimers=()=>[...timeouts.values()].filter(t=>t.due-now<=5600 && t.due>now);
const css=fs.readFileSync(path.join(__dirname,'../web/app.css'),'utf8');
api.setLayers(16); api.setRain(1);
api.updateWeatherDataStatus();
assert.equal(api.pill().hidden,false,'pill visible when weather info exists');
assert.equal(api.pill().faded,false);
// Repeated status refreshes with unchanged content must not keep the pill alive.
fireDue(3000); api.updateWeatherDataStatus(); api.updateChrome();
fireDue(2000);
assert.equal(api.pill().fading,true,'pill starts fading at 5 s');
fireDue(600);
assert.equal(api.pill().faded,true,'pill fully faded/hidden after fade');
assert.equal(api.pill().fading,false);
// User toggles WX: pill returns and the 5 s timer restarts.
api.setRain(0); api.updateWeatherDataStatus();
api.setRain(1); api.updateWeatherDataStatus();
assert.equal(api.pill().faded,false,'WX toggle shows the pill again');
fireDue(4000); assert.equal(api.pill().fading,false);
// Weather layer toggle resets the timer cleanly.
api.setLayers(16|2); api.updateWeatherDataStatus();
fireDue(4000); assert.equal(api.pill().fading,false,'layer toggle restarted the 5 s timer');
fireDue(1000); assert.equal(api.pill().fading,true);
fireDue(600); assert.equal(api.pill().faded,true);
// Radar mode change shows it again.
api.setRain(2); api.updateWeatherDataStatus();
assert.equal(api.pill().faded,false,'radar mode change shows the pill again');
// Hiding the pill clears its timers.
api.setRain(0); api.setLayers(0); api.updateWeatherDataStatus();
assert.equal(api.pill().hidden,true);
assert.equal(pillTimers().length,0,'no pending fade timers after hide');
assert.match(css,/#weather-data-pill \{ transition: opacity/);
assert.match(css,/#weather-data-pill\.weather-pill-faded \{[^}]*visibility: hidden; pointer-events: none/);
console.log('PASS v29 weather info pill auto-fades after 5 s, reappears on WX/layer/mode changes, timers cleared on hide');
