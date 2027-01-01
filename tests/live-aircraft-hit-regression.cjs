/* Actual painted canvas text, gesture handlers, and Controls status, offline. */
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
const nodes = new Map(), painted = [];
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
      querySelectorAll() {return [];}, getContext() {return new Proxy({}, {get:(_,k)=>k==='measureText'?text=>({width:text.length*9}):k==='fillText'?(text,x,y)=>painted.push({text,x,y}):()=>{}});}, getAttribute(){return '0';}, setAttribute(){},
      appendChild(){}, removeChild(){}, focus(){doc.activeElement=this;}, blur(){}, setPointerCapture(){}, hasPointerCapture(){return false;},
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
    enterReplay, leaveReplay, drawReplay, drawAircraft, project, startFollow, hits:()=>hitBoxes.length, replayHits:()=>replayHits, pick:()=>replay?.pick?.hex, pointer:()=>replayPointer, filter:(alt)=>{S.alt=alt;}, ingest, glide, updateCamera, updateChrome, updateDynamicText, poll, snapshot:(hex)=>aircraft[hex], dataSource:()=>provider, enableEmergency:()=>{S.alerts=3;}, schedule, applyHome, tile, selectAircraft,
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


function draw(){
  painted.length=0;
  api.glide(100);
  api.drawAircraft();
  return painted.slice();
}
function contact(type,x,y){
  const canvas=elem('radar');
  const e={type,target:canvas,clientX:x,clientY:y,pointerId:1,pointerType:'mouse',
    button:0,buttons:type==='pointerup'?0:1,preventDefault(){},stopImmediatePropagation(){}};
  canvas.events.get(type)(e);
}
function tap(x,y){contact('pointerdown',x,y);contact('pointerup',x,y);return api.state().selected;}
const callsign='AAL123456789';
const mk=(hex,flight= callsign,lat=32,lon=-111)=>({...ac(hex,lat),flight,lon,alt_baro:2000,track:0});
async function pollRows(rows){
  now+=5000; api.poll();resolve('adsb.lol',rows,now);await flush();api.updateChrome();
}
const failures=[];
async function test(name,fn){
  try {await fn();console.log('PASS '+name);}
  catch(e){failures.push(name);console.error('FAIL '+name+' '+e.message);}
}
(async()=>{
  await test('wide label taps, suppressed labels, marker precedence, and redraw',async()=>{
    await pollRows([mk('abc123')]);
    const l=draw().find(l=>l.text===callsign), edge=l.x+47;
    assert.equal(tap(edge,l.y),'abc123','painted right edge outside the symbol circle selects its aircraft');
    tap(10,150);
    await pollRows([mk('abc123'),mk('def456','QA2',31.945,-110.86)]);
    draw();
    assert.equal(tap(edge,l.y),'def456','marker wins where it overlaps someone else’s label');
    tap(10,150);
    api.filter(4);draw();assert.equal(tap(edge,l.y),'','a redraw with no label removes its hit area');
    api.filter(0);await pollRows([mk('abc123','A'),mk('def456',callsign)]);
    api.selectAircraft('abc123');
    /* v34: a crowded label may move to an alternate offset (above/right/left) instead of
       being suppressed; it must never overlap the higher-priority label. */
    const drawn=draw();assert.ok(drawn.some(l=>l.text==='A'),'selected label is drawn');
    const la=drawn.find(l=>l.text==='A'), lb=drawn.find(l=>l.text===callsign);
    if (lb) {
      const wa='A'.length*9+12, wb=callsign.length*9+12;
      const overlap=Math.abs(la.x-lb.x)<(wa+wb)/2 && Math.abs(la.y-lb.y)<20;
      assert.equal(overlap,false,'alternate-offset label never overlaps the selected label');
      assert.ok(Math.abs(lb.y-la.y)>=16 || Math.abs(lb.x-la.x)>=(wa+wb)/2,'longer label moved off the coincident spot');
    }
    assert.equal(tap(edge,l.y),'','suppressed label is not interactive');
    draw();
    const p=api.project(32,-111);
    assert.equal(tap(p.x,p.y),'def456','last-painted marker wins an exact tie');
    api.startFollow('abc123'); draw();
    assert.equal(tap(p.x,p.y),'abc123','followed marker draws last and wins the exact tie');
  });
  await test('Controls describes the map area, not guaranteed visible symbols',async()=>{
    api.selectAircraft('');api.filter(0);await pollRows([mk('abc123'),mk('def456','QA2',32.04)]);draw();
    assert.equal(traffic(),'2 aircraft shown');
    elem('btn-controls').events.get('click')();
    assert.match(traffic(),/^2 aircraft in map area/);
    elem('btn-controls').events.get('click')();
    assert.equal(traffic(),'2 aircraft shown');
  });
  if(failures.length) process.exitCode=1;
})();
