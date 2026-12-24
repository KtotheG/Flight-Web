/* Actual client form, Range and Home event handlers; fake clock, offline fixtures. */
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
  window.auditHomeLayers = value => { S.layers=value; };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);

const tick=()=>new Promise(setImmediate);
const geo=()=>requests.filter(r=>r.url.startsWith('/api/geocode?')).at(-1);
const weather=()=>requests.filter(r=>/^\/api\/(weather|metar)\?/.test(r.url));
const fire=(el,name,event={})=>elem(el).events.get(name)(event);
const enter=text=>{elem('home-text').value=text;fire('home-form','submit',{preventDefault(){}});};
const homeStatus=()=>elem('home-status').textContent;
const response=(status,data)=>({ok:status>=200&&status<300,status,headers:{get(){return null;}},json:async()=>data});
async function settle(ms) {
  now+=ms;
  for(const [id,t] of timeouts) if(t.due<=now) {timeouts.delete(id);t.fn();}
  await tick();
}
async function answerWeather(){
  for(const req of weather()) req.resolve(response(204,null));
  await tick();
}
async function homeIntent(){
  enter('Older address');const older=geo();enter('120, 181');
  assert.match(homeStatus(),/out of range/i);
  older.resolve(response(200,{lat:31,lon:-112,label:'Older address'}));await tick();
  assert.equal(settingsWrites.length,0,'invalid newer submit must supersede the pending save');
  assert.match(homeStatus(),/out of range/i,'late success must not hide validation');
  enter('Another address');const blanked=geo();enter(' ');
  blanked.resolve(response(200,{lat:31,lon:-112}));await tick();
  assert.equal(settingsWrites.length,0,'a blank newer submit must supersede too');
  assert.match(homeStatus(),/Enter an address/i);
}
async function geocodeTruth(){
  enter('No match');geo().resolve(response(404));await tick();assert.match(homeStatus(),/Address not found/);
  for(const status of [502,503]){
    enter('Temporary provider failure');geo().resolve(response(status));await tick();assert.match(homeStatus(),/temporarily unavailable/i,`HTTP ${status}`);
  }
  enter('Network loss');geo().reject(new Error('offline'));await tick();assert.match(homeStatus(),/temporarily unavailable/i);
  enter('Invalid result');geo().resolve(response(200,{lat:31,lon:null}));await tick();assert.match(homeStatus(),/temporarily unavailable/i);
  assert.equal(settingsWrites.length,0);
}
async function mapWeather(){
  win.auditHomeLayers(17);
  fire('btn-range-cycle','click');
  fire('btn-range-cycle','click');
  assert.equal(weather().length,0,'no weather before latest range settles');
  await settle(100);
  assert.equal(weather().length,2,'one forecast and one METAR on settled preset, not one per tap');
  await answerWeather();
  enter('34,-113');
  await settle(50);
  assert.equal(weather().length,4,'one forecast and one METAR for newly saved Home');
  const [forecastQuery,metarQuery]=weather().slice(2).map(r=>new URL(r.url,'https://fixture.test').searchParams);
  assert.equal(Number(forecastQuery.get('latitude').split(',')[17]),34);
  assert.equal(Number(forecastQuery.get('longitude').split(',')[17]),-113);
  const [south,west,north,east]=metarQuery.get('bbox').split(',').map(Number);
  assert.ok(Math.abs((south+north)/2-34)<0.001 && Math.abs((west+east)/2+113)<0.001);
  await answerWeather();
  fire('btn-home','click');await settle(200);
  assert.equal(weather().length,6,'explicit Home refresh works as before');
  await answerWeather();
  win.auditHomeLayers(0);fire('btn-range-cycle','click');await settle(100);
  assert.equal(weather().length,6,'disabled layers must never be requested');
  win.auditHomeLayers(17);sandbox.navigator.onLine=false;enter('35,-113');await settle(50);
  assert.equal(weather().length,6,'offline mode must not send optional weather');
  sandbox.navigator.onLine=true;winEvents.get('online')();docEvents.get('visibilitychange')();await tick();
  assert.equal(weather().length,8,'online recovery coalesces to one weather request per enabled layer');
}
async function radarCatalog() {
  const catalogs=()=>requests.filter(r=>r.url==='/api/rainviewer');
  win.auditHomeLayers(0);
  const before=catalogs().length;
  fire('btn-wx','click');
  assert.equal(catalogs().length,before+1,'radar enable fetches catalog');
  catalogs().at(-1).resolve(response(200,{radar:{past:[{time:Math.floor(now/1000),path:'/v2/radar/abcdef12'}]}}));
  await tick();
  fire('btn-range-cycle','click');
  fire('btn-range-cycle','click');
  await settle(100);
  now+=60000;intervals.get(60000)();await tick();
  assert.equal(catalogs().length,before+1,'zoom must not invalidate a fresh global radar catalog');
  now+=300000;intervals.get(60000)();await tick();
  assert.equal(catalogs().length,before+2,'the regular radar refresh still runs when due');
  catalogs().at(-1).resolve(response(200,{radar:{past:[{time:Math.floor(now/1000),path:'/v2/radar/abcdef12'}]}}));
  await tick();
  now+=300001;
  fire('btn-wx','click');fire('btn-wx','click');await tick();
  assert.equal(catalogs().length,before+3,'re-enabling radar refreshes an expired catalog');
}
(async()=>{
  const checks={intent:homeIntent,geocode:geocodeTruth,weather:mapWeather,radar:radarCatalog};
  const name=process.argv[3];
  for(const [key,fn] of Object.entries(checks)){
    if(name&&key!==name)continue;
    await fn(); console.log('PASS Home/range '+key);
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
