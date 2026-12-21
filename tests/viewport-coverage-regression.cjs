'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm');
const path=require('node:path'), mode=process.argv[3]||'all';
const elements=new Map(), canvasDraw=[], network=[],writes=[];
const context={save(){},restore(){},fillRect(){},beginPath(){},moveTo(){},lineTo(){},stroke(){},drawImage(...args){canvasDraw.push(args);}};
function node(id){
 if(elements.has(id))return elements.get(id);
 const classes=new Set(['hidden']), events=new Map();
 const el={textContent:'',innerHTML:'',events,offsetHeight:20,style:{setProperty(){}},addEventListener(k,f){events.set(k,f);},
  classList:{toggle(k,on){if(on)classes.add(k);else classes.delete(k);},contains:k=>classes.has(k),add:k=>classes.add(k),remove:k=>classes.delete(k)},
  getContext:()=>context,querySelectorAll:()=>[],setAttribute(){},getAttribute(){return 0;},appendChild(){},focus(){},blur(){},setPointerCapture(){}};
 elements.set(id,el);return el;
}
const doc={getElementById:node,body:node('body'),querySelectorAll:()=>[],addEventListener(){},createElement:()=>node('created'),visibilityState:'visible'};
const win={document:doc,innerWidth:812,innerHeight:368,devicePixelRatio:1,addEventListener(){},FLIGHT_WEB_CONFIG:{}};
class FixedClock extends Date{static now(){return Date.UTC(2026,11,19,19);}constructor(...a){super(...(a.length?a:[Date.UTC(2026,11,19,19)]));}}
const src=fs.readFileSync(process.argv[2]||path.join(__dirname,'../web/app.js'),'utf8');
const boot=src.indexOf('/* ---------------------------------------------------------------- boot */');assert.ok(boot>=0);
const fixture=`
window.test={poll,layout,notice:trafficCoverageNotice, set(r){S.home={lat:32,lon:-111};view.lat=32;view.lon=-111;freeMap=true;S.range=r;},
 coverage(o){lastAircraftCoverage=o;}, hold(ms){noteAdsbQuota(String(ms),Date.now());}};
})();`;
vm.runInNewContext(src.slice(0,boot)+fixture,{window:win,document:doc,navigator:{onLine:true},Date:FixedClock,console,Math,URLSearchParams,Image:class {},
 localStorage:{getItem:()=>null},setTimeout:(f,ms)=>{schedules.push(ms);return 1;},clearTimeout(){},setInterval(){},
 fetch(url){return new Promise(resolve=>network.push({url,resolve}));}});
const schedules=[],t=win.test;
const update=(w,h,r)=>{win.innerWidth=w;win.innerHeight=h;t.layout();t.set(r);};
const dist=()=>Number(new URL(network.at(-1).url,'https://fixture.test').searchParams.get('dist'));
const done=async()=>{network.at(-1).resolve({ok:true,json:async()=>({ac:[],now:FixedClock.now()})});await new Promise(setImmediate);};
(async()=>{
 update(1536,709,116);t.poll();
 assert.equal(dist(),34,'11.6-NM wide landscape requires 34 NM, not legacy 19');
 assert.match(t.notice(),/Updating aircraft/);await done();
 assert.equal(t.notice(),'');assert.equal(schedules.at(-1),5000);
 update(844,390,116);assert.equal(network.length,1,'resize alone never requests aircraft');
 t.poll();assert.equal(dist(),34);await done();
 update(390,844,116);t.poll();assert.equal(dist(),35);await done();
 update(390,440,116);t.poll();assert.equal(dist(),22);await done();
 update(1536,709,2500);t.poll();assert.equal(dist(),250);await done();
 /* v34: coverage is judged by the map centre; a 250 NM scan centred on the view covers it even when wide corners exceed the cap. */
 assert.equal(t.notice(),'');
 const n=network.length;t.hold(40);t.poll();assert.equal(network.length,n);
 assert.equal(schedules.at(-1),40000);assert.doesNotMatch(t.notice(),/Updating/);
 console.log('PASS viewport-sized radius, pending versus capped/held coverage, no resize poll, unchanged receipt cadence and quota');
})().catch(e=>{console.error(e);process.exitCode=1;});
