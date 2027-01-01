/* Exact production functions and event handlers, isolated with offline fixtures. */
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=process.argv.includes('--stdin') ? fs.readFileSync(0,'utf8') :
  fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
const nodes = new Map(), requests = [];
let now=1760000000000;
class Clock extends Date { static now() { return now; } }
function elem(id) {
  if (!nodes.has(id)) {
    const flags=new Set(['hidden']), handlers={};
    nodes.set(id, { id, handlers, textContent:'', value:'', style:{setProperty(){}},
      classList:{contains:k=>flags.has(k),toggle(k,on){if(on)flags.add(k);else flags.delete(k);}},
      setAttribute(){}, querySelectorAll(){return [];}, addEventListener(type,fn){handlers[type]=fn;},
      getContext(){return {};}, focus(){}, blur(){} });
  }
  return nodes.get(id);
}
const document={getElementById:elem,querySelectorAll:()=>[],body:elem('body'),
  visibilityState:'visible',addEventListener(){}};
const window={innerWidth:844,innerHeight:390,addEventListener(){}};
const sandbox={window,document,navigator:{onLine:true},Date:Clock,URLSearchParams,AbortController,
  localStorage:{getItem:()=>JSON.stringify({home:{lat:32,lon:-111},range:250}),setItem(){}},
  fetch(url){return new Promise((resolve,reject)=>requests.push({url,resolve,reject}));},
  setInterval(){},setTimeout(){return 1;},clearTimeout(){}};
const cut=source.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(cut>0);
vm.runInNewContext(source.slice(0,cut)+`
  window.oracle={lookupStation,selectAircraft,poll,updateDynamicText,aircraft:hex=>aircraft[hex]};
  view.lat=32; view.lon=-111; layout();
})();`,sandbox);
const api=window.oracle, click=id=>elem(id).handlers.click();
const report=()=>elem('weather-report').textContent;
const flush=()=>new Promise(setImmediate);
const plane=(hex,lat)=>({hex,lat,lon:-111,seen_pos:0,dbFlags:0,flight:'TEST1'});
function aircraftResponse(prov,rows,stamp=now) {
  assert.match(requests.at(-1).url,/^\/api\/adsb/);
  requests.at(-1).resolve({ok:true,status:200,
    headers:{get:k=>k==='X-Flight-Aircraft-Source'?prov:null},json:async()=>({now:stamp,ac:rows})});
}
function reportResponse(req,text) {
  req.resolve({ok:true,status:200,headers:{get(){return null;}},
    text:async()=>JSON.stringify([{rawOb:text,obsTime:now/1000}])});
}
const failures=[];
async function run(name,fn) {
  try { await fn(); console.log('PASS '+name); }
  catch (e) { failures.push(name); console.error('FAIL '+name+': '+e.message); }
}
(async()=>{
  await run('stale card source stays with the accepted observation',async()=>{
    api.poll(); aircraftResponse('adsb.lol',[plane('abc123',32.01)]); await flush();
    api.selectAircraft('abc123');
    assert.match(elem('detail-body').textContent,/^adsb\.lol/);
    now+=5000; api.poll(); aircraftResponse('airplanes.live',[plane('def456',32.02)]); await flush();
    api.updateDynamicText();
    assert.equal(api.aircraft('abc123').missing,true);
    assert.match(elem('detail-body').textContent,/^STALE +adsb\.lol/);
    now+=5000; api.poll(); aircraftResponse(null,[plane('abc123',32.03)]); await flush();
    api.updateDynamicText();
    assert.match(elem('detail-body').textContent,/^Aircraft feed \(provider unverified\)/);
  });
  if (failures.length) process.exitCode=1;
})();
