/* Whole-script boot uses a deterministic offline DOM/feed; no outbound calls. */
'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const root=path.join(__dirname,'..');
const app=fs.readFileSync(path.join(root,'web/app.js'),'utf8'), html=fs.readFileSync(path.join(root,'web/index.html'),'utf8');
const css=fs.readFileSync(path.join(root,'web/app.css'),'utf8'), readme=fs.readFileSync(path.join(root,'README.md'),'utf8');
function boot(search, legacyDemo){
  const elems=new Map(), requests=[], writes=[];
  function get(id){
    if(!elems.has(id)){
      const flags=new Set(['hidden']), node={id,dataset:{}, children:[], style:{setProperty(){}}, handlers:{},
        textContent:'',offsetHeight:10,getContext(){return new Proxy({},{get:()=>()=>{}});},classList:{contains:k=>flags.has(k),
          toggle(k,on){if(on)flags.add(k);else flags.delete(k);},add:k=>flags.add(k),remove:k=>flags.delete(k)},
        addEventListener(type,handler){this.handlers[type]=handler;},focus(){},blur(){},getAttribute(){return '0';},setAttribute(){},
        appendChild(el){this.children.push(el);},querySelectorAll(){return [];}};
      elems.set(id,node);
    }
    return elems.get(id);
  }
  let created=0;
  const document={getElementById:get,querySelectorAll:()=>[],createElement:()=>get('tmp'+(++created)),
    body:get('body'),visibilityState:'visible',addEventListener(){}};
  const window={innerWidth:844,innerHeight:390,devicePixelRatio:1,location:{origin:'https://flight.test'},addEventListener(){}};
  const saved={home:{lat:32,lon:-111},range:250,layers:17,rain:1};if(legacyDemo)saved.demo=true;
  const sandbox={window,document,navigator:{onLine:true},URLSearchParams,URL,AbortController,location:{search},requestAnimationFrame(){},
    localStorage:{getItem:()=>JSON.stringify(saved),setItem(_,value){writes.push(JSON.parse(value));}},setTimeout(){return 1;},
    setInterval(){},clearTimeout(){},fetch(url){return new Promise((resolve,reject)=>requests.push({url,resolve,reject}));}};
  vm.runInNewContext(app,sandbox);
  return {state:()=>window.FlightWeb.state(), requests, writes, get};
}
const flush=()=>new Promise(setImmediate);
(async()=>{
  for(const [query,saved] of [['?demo=1',false],['?crowd=1',false],['',true],['?demo=1&crowd=1',true]]){
    const ui=boot(query,saved), routes=ui.requests.map(r=>r.url.split('?')[0]);
    assert.deepEqual(routes.sort(),['/api/adsb','/api/metar','/api/rainviewer','/api/weather'],query+' must make exactly the ordinary live requests');
    assert.equal(ui.state().S.range,250); assert.equal(ui.state().count,0);
    ui.get('btn-alert').handlers.click(); assert.ok(!Object.hasOwn(ui.writes.at(-1),'demo'),'normal save drops obsolete mode key');
    ui.requests.forEach(r=>r.reject(Error('offline fixture'))); await flush();
    assert.equal(ui.state().count,0,'unavailable live feed must never manufacture a marker');
    assert.match(ui.get('traffic').textContent,/Traffic stale.*unavailable/);
  }
  for(const contents of [html,css,readme]) assert.doesNotMatch(contents,/btn-demo|demo-badge|\bDemo (?:simulation|mode)\b|\?demo=1|\?crowd=1/);
  assert.doesNotMatch(app,/\bdemoTraffic\b|\bsimulated precipitation cell\b|\bSimulated report for preview\b/);
  console.log('PASS ordinary live boot for obsolete URLs/settings; no synthetic traffic, obsolete controls, or settings on outage');
})().catch(e=>{console.error(e);process.exitCode=1});
