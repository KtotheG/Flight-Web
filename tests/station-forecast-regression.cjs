/* Actual client station, tab, forecast, and Home control handlers; offline fixtures. */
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
      querySelectorAll() {return [];}, getContext() {return {};}, getAttribute(key){return key==='data-tab'?id:'0';}, setAttribute(){},
      appendChild(){}, removeChild(){}, focus(){}, blur(){}, setPointerCapture(){},
    });
  }
  return nodes.get(id);
}
const doc = {
  getElementById: elem, querySelectorAll:selector=>selector==='.tab'?[elem('metar'),elem('taf')]:[], body:elem('body'), createElement:()=>elem('created'),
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
  window.audit = {updateWeatherDataStatus, layers(value){ S.layers=value; }};
  $('weather-panel').classList.remove('hidden');
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);

const tick=()=>new Promise(setImmediate);
const calls=(kind)=>requests.filter(r=>r.url.startsWith('/api/'+kind+'?'));
const fire=(el,name,event={})=>elem(el).events.get(name)(event);
const enter=code=>{elem('station').value=code;fire('btn-lookup','click');};
const report=()=>elem('weather-report').textContent;
const status=()=>{win.audit.updateWeatherDataStatus();return elem('weather-data-status').textContent;};
const reply=(status,data)=>({ok:status>=200&&status<300,status,headers:{get(){return null;}},json:async()=>data,text:async()=>JSON.stringify(data)});
async function settle(ms){
  now+=ms;
  for(const [id,t] of timeouts) if(t.due<=now) {timeouts.delete(id);t.fn();}
  await tick();
}
async function reportIntent(){
  fire('btn-controls','click');
  enter('KTUS'); calls('weather-report').at(-1).resolve(reply(200,[{rawOb:'FIRST METAR',obsTime:now/1000}]));await tick();
  assert.match(report(),/FIRST METAR/);
  fire('metar','click');const earlier=calls('weather-report').at(-1);
  enter('XX');const n=calls('weather-report').length;
  fire('taf','click');assert.equal(calls('weather-report').length,n,'invalid submission blocks other tabs');
  earlier.resolve(reply(200,[{rawOb:'LATE',obsTime:now/1000}]));await tick();
  now+=180000; intervals.get(60000)();await tick();
  assert.equal(calls('weather-report').length,n,'invalid submission blocks background weather recovery');
  assert.match(report(),/Enter four ICAO letters/);assert.equal(elem('station').value,'XX');
  fire('btn-fav','click');assert.match(calls('weather-report').at(-1).url,/type=taf&ids=KTUS/);
  calls('weather-report').at(-1).resolve(reply(200,[{rawTAF:'RECOVERED TAF',issueTime:now/1000}]));await tick();
  assert.match(report(),/RECOVERED TAF/);
  fire('btn-fav','click');assert.equal(elem('station').value,'');assert.match(report(),/unavailable/i);
  fire('taf','click');assert.equal(calls('weather-report').length,n+1,'favorite cycle clear remains clear');
  elem('settings-station').value='KPHX';fire('settings-station-form','submit',{preventDefault(){}});
  assert.equal(elem('station').value,'KPHX');assert.match(calls('weather-report').at(-1).url,/type=taf&ids=KPHX/);
  const first=calls('weather-report').at(-1);enter('KRYN');
  calls('weather-report').at(-1).resolve(reply(200,[{rawTAF:'LATEST',issueTime:now/1000}]));await tick();
  first.resolve(reply(200,[{rawTAF:'PREVIOUS',issueTime:now/1000}]));await tick();
  assert.match(report(),/LATEST/);assert.doesNotMatch(report(),/PREVIOUS/);
}
async function forecastState(){
  win.audit.layers(8);
  const cases=[
    [200,()=>[],/^Forecast: no samples$/],
    [204,()=>null,/^Forecast: no samples$/],
    [200,()=>({error:true,reason:'fixture'}),/^Forecast unavailable/],
    [200,()=>[null,{},true],/^Forecast unavailable/],
    [200,()=>[null,{current:{temperature_2m:65}}],/^Forecast unavailable/],
    [200,()=>[{current:{time:new Date(now-3600000).toISOString(),temperature_2m:61}}],/^Forecast stale/],
    [200,()=>[{current:{time:new Date(now).toISOString(),temperature_2m:65}}],/^Forecast partial.*1\/35/],
    [502,()=>null,/^Forecast unavailable/],
    [200,()=>[{current:{time:new Date(now+90000).toISOString(),temperature_2m:null}}],/^Forecast unavailable/],
    [200,()=>[{current:{time:new Date(now).toISOString(),temperature_2m:67}}],/^Forecast partial.*1\/35/]
  ];
  for(const [code,data,expected] of cases){
    const n=calls('weather').length;
    fire('btn-home','click');await settle(200);
    assert.equal(calls('weather').length,n+1,'explicit Home coalesces one forecast');
    calls('weather').at(-1).resolve(reply(code,data()));await tick();
    assert.match(status(),expected,`HTTP ${code} ${expected}`);
  }
}
(async()=>{
 const which=process.argv[3];
 if(!which||which==='station'){await reportIntent();console.log('PASS station report intent, tab guard, favorite clear and Settings recovery');}
 if(!which||which==='forecast'){await forecastState();console.log('PASS forecast empty, malformed, stale, partial and outage');}
})().catch(e=>{console.error(e);process.exitCode=1;});
