/* Actual rendering and Replay event handlers with offline deterministic mocks. */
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
      querySelectorAll() {return [];}, getContext() {return new Proxy({}, {get:(_,k)=>k==='measureText'?()=>({width:30}):()=>{}});}, getAttribute(){return '0';}, setAttribute(){},
      appendChild(){}, removeChild(){}, focus(){doc.activeElement=this;}, blur(){}, setPointerCapture(){},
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
  window:win, document:doc, navigator:{onLine:true}, Date:Clock, console, Math, URLSearchParams, Image: class {},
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
    enterReplay, drawReplay, drawAircraft, hits:()=>hitBoxes.length, replayHits:()=>replayHits, pick:()=>replay?.pick?.hex, pointer:()=>replayPointer, filter:(alt)=>{S.alt=alt;}, ingest, glide, updateCamera, updateChrome, updateDynamicText, poll, snapshot:(hex)=>aircraft[hex], dataSource:()=>provider, enableEmergency:()=>{S.alerts=3;}, schedule, applyHome, tile, selectAircraft,
    viewKey, fetchWxGrid, fetchMetars, setRange, enableMapWeather:()=>{S.layers=31;},
    state:()=>({view:{...view}, followHex, freeMap, range:S.range, pollTimer, selected, track:aircraft[followHex], count:order.length,
      home:{...home()}, chip: $('follow-chip').classList.contains('hidden') ? null : $('follow-chip').textContent,
      coverage:lastAircraftCoverage, sourceLag:lastSourceLagMs, tileCount:Object.keys(tiles).length, feedOk, banner, wxCount:wxGrid ? wxGrid.length : 0, wxTemp:wxGrid?.[0]?.temp, metarIds:(metars||[]).map(m=>m.icaoId).join(','), trafficIds:order.join(',')})
  };
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);

const api=win.oracle;
const testNow=()=>now;
const traffic=()=>elem('traffic').textContent;
const ac=(hex,lat,age=0,emergency='none')=>({hex,lat,lon:-111,flight:'UAL140',seen_pos:age,dbFlags:0,emergency});
const resolve=(source,rows,stamp)=>requests.at(-1).resolve({ok:true,status:200,
  headers:{get:k=>k==='X-Flight-Aircraft-Source'?source:null},json:async()=>({ac:rows,now:stamp})});
const flush=()=>new Promise(setImmediate);

async function survey(){
  api.poll();const query=requests.at(-1).url;assert.match(query,/dist=72/);
  resolve('adsb.lol',[{...ac('fed123',32.9),alt_baro:12000}],now);await flush();
  api.drawAircraft();api.updateChrome();assert.equal(api.hits(),0);
  assert.doesNotMatch(traffic(),/^[0-9]+ aircraft shown$/,'fresh in-search but offscreen plane cannot count as shown');
  now+=5000;api.poll();resolve('adsb.lol',[{...ac('abc123',32.01),alt_baro:12000}],now);await flush();
  api.drawAircraft();api.updateChrome();assert.equal(api.hits(),1);assert.equal(traffic(),'1 aircraft shown');
  api.filter(1);api.drawAircraft();api.updateChrome();assert.equal(api.hits(),0);
  assert.match(traffic(),/No current aircraft shown/);
  now+=5000;api.poll();resolve('adsb.lol',[],now);await flush();api.updateChrome();
  assert.equal(traffic(),'No aircraft detected in this search');
}
async function replayInput(){
  for(let i=0;i<2;i++){
    now+=5000;api.poll();resolve('adsb.lol',[{...ac('abc123',32.01),alt_baro:12000}],now);await flush();
  }
  elem('btn-replay').events.get('click')();api.drawReplay();
  assert.equal(doc.activeElement,elem('replay-live'));
  const hit=api.replayHits()[0];assert.ok(hit);
  const emit=(type,target,id=1,dy=0)=>docEvents.get(type)({
    type,target,clientX:hit.x,clientY:hit.y+dy,pointerId:id,stopImmediatePropagation(){}
  });
  const canvas=elem('radar'), panel=elem('replay-panel');
  emit('pointerdown',canvas);emit('pointerup',panel,1,50);
  assert.equal(api.pick(),undefined,'an outside release never picks');
  emit('pointerdown',canvas);emit('pointerup',canvas);
  assert.equal(api.pick(),'abc123','the first valid tap after an outside release must pick');
  emit('pointerdown',canvas);emit('pointerup',panel,2,50);
  assert.equal(api.pointer().id,1,'another pointer does not cancel the active press');
  emit('pointerup',canvas,1,50);
  emit('pointerdown',canvas);emit('pointercancel',panel);
  assert.equal(api.pointer(),null);
  emit('pointerdown',canvas);emit('pointerup',canvas);
  assert.equal(api.pick(),'abc123','a matching outside cancel leaves the next tap usable');
  emit('pointerdown',canvas);doc.visibilityState='hidden';docEvents.get('visibilitychange')();
  assert.equal(api.pointer(),null);
  doc.visibilityState='visible';docEvents.get('visibilitychange')();
  emit('pointerdown',canvas);emit('pointerup',canvas);
  assert.equal(api.pick(),'abc123','a backgrounded gesture cannot consume the next tap');
  elem('replay-panel').events.get('keydown')({key:'Escape',preventDefault(){}});
  assert.equal(doc.activeElement,elem('btn-replay'));
}
(async()=>{
  let failed=false;
  for(const [label,run] of [['viewport count/status',survey],['Replay cancellation/focus',replayInput]]){
    try {await run();console.log('PASS '+label);} catch(e){failed=true;console.error(label,e);}
  }
  if(failed)process.exitCode=1;
})();
