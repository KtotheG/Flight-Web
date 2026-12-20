'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm');
const path=require('node:path'), mode=process.argv[3]||'all';
let now=100000, serial=0; const timers=new Map(), docs=new Map();
function advance(ms){const end=now+ms; for(;;){const next=[...timers].filter(([,t])=>t.at<=end).sort((a,b)=>a[1].at-b[1].at)[0]; if(!next)break; const [id,t]=next; timers.delete(id); now=t.at; t.fn();}now=end;}
const elements=new Map(), canvasDraw=[], network=[],writes=[];
const context={save(){},restore(){},fillRect(){},beginPath(){},moveTo(){},lineTo(){},stroke(){},drawImage(...args){canvasDraw.push(args);}};
function node(id){
 if(elements.has(id))return elements.get(id);
 const classes=new Set(['hidden']), events=new Map();
 const el={id,textContent:'',innerHTML:'',events,offsetHeight:20,style:{setProperty(){}},addEventListener(k,f){events.set(k,f);},
  classList:{toggle(k,on){if(on)classes.add(k);else classes.delete(k);},contains:k=>classes.has(k),add:k=>classes.add(k),remove:k=>classes.delete(k)},
  getContext:()=>context,querySelectorAll:()=>[],setAttribute(){},getAttribute(){return 0;},appendChild(){},focus(){},blur(){},setPointerCapture(){}};
 elements.set(id,el);return el;
}
const doc={getElementById:node,body:node('body'),querySelectorAll:()=>[],addEventListener(k,f){docs.set(k,f);},createElement:()=>node('created'),visibilityState:'visible'};
const win={document:doc,innerWidth:812,innerHeight:368,devicePixelRatio:1,addEventListener(){},FLIGHT_WEB_CONFIG:{}};
class FixedClock extends Date{static now(){return now;}constructor(...a){super(...(a.length?a:[Date.UTC(2026,11,19,19)]));}}
const src=fs.readFileSync(process.argv[2]||path.join(__dirname,'../web/app.js'),'utf8');
const boot=src.indexOf('/* ---------------------------------------------------------------- boot */');assert.ok(boot>=0);
const fixture = `
window.zoomFixture={
 setHome(){S.home={lat:32,lon:-111};S.demo=false;S.layers=17;},
 mode(){return [freeMap,followHex];}, generation(){return pollGeneration;},
 hold(){adsbRetryUntil=Date.now()+120000;},
 hit(){hitBoxes=[{x:210,y:150,r:20,hex:'abc123'}];aircraft.abc123={hex:'abc123',lat:32,lon:-111,trail:[]};},
 selected(){return selected;}, radar(){return radarAnchor||home();}, range(r){S.range=r;}, getRange(){return S.range;},
 follow(on){followHex=on?'abc123':'';}, view(){return {...view};},
 scale, mercX, mercY, invMercX, invMercY
}; layout();view.lat=32;view.lon=-111;})();`;
vm.runInNewContext(src.slice(0,boot)+fixture,{window:win,document:doc,navigator:{onLine:true},Date:FixedClock,console,Math,URLSearchParams,Image:class {},
 localStorage:{getItem:()=>null,setItem:(k,v)=>writes.push(JSON.parse(v))},setTimeout:(fn,ms)=>{const id=++serial;timers.set(id,{fn,at:now+ms});return id;},clearTimeout(id){timers.delete(id);},setInterval(){},
 fetch(...a){network.push(a);return new Promise(()=>{});}});
const z=win.zoomFixture;
function touch(ev,id,x,y){const cb=node('radar').events.get(ev);assert.ok(cb,ev);cb({pointerType:'touch',pointerId:id,clientX:x,clientY:y,preventDefault(){}});}
function approx(a,b,t=1e-7){assert.ok(Math.abs(a-b)<t,a+' != '+b);}
function geoAt(x,y){const v=z.view(),s=z.scale();return {lat:z.invMercY(z.mercY(v.lat)+(y-win.innerHeight/2)/s),lon:z.invMercX(z.mercX(v.lon)+(x-win.innerWidth/2)/s)};}

const x=210,y=150;
z.setHome(); z.range(250); const saved=z.view();
const snap=()=>JSON.stringify(z.view());
const p=geoAt(x,y); const initial=snap(), generation=z.generation();
touch('pointerdown',1,x,y); advance(499); assert.equal(snap(),initial);
advance(1); approx(z.view().lat,p.lat); approx(z.view().lon,p.lon);
approx(z.radar().lat,p.lat); approx(z.radar().lon,p.lon);
assert.equal(z.getRange(),250); assert.equal(z.mode()[0],true);
assert.match(node('follow-chip').textContent,/home/i);
const moved=snap(); advance(550);
const aircraft=()=>network.filter(([url])=>url.startsWith('/api/adsb'));
assert.equal(aircraft().length,1,'one settled aircraft request');
assert.ok(aircraft()[0][0].includes('lat='+p.lat.toFixed(4)+'&lon='+p.lon.toFixed(4)));
assert.ok(network.some(([url])=>url.startsWith('/api/weather?')));
assert.ok(network.some(([url])=>url.startsWith('/api/metar?')));
assert.equal(writes.length,0); assert.ok(z.generation()>generation);
touch('pointermove',1,x+80,y);touch('pointerup',1,x+80,y);
assert.equal(snap(),moved,'lifting or moving after a recognized hold must not pan or tap');
let clicks=0;
node('radar').events.get('click')({preventDefault(){clicks++;},stopImmediatePropagation(){clicks++;}});
assert.equal(clicks,2,'native click after long press is consumed');
z.hold();const before=network.length;node('follow-chip').events.get('click')();advance(201);
assert.deepEqual(z.view(),saved);assert.deepEqual(z.radar(),saved);assert.equal(writes.length,0);
assert.ok(network.length>before,'Home still refreshes enabled weather during aircraft quota hold');
assert.equal(aircraft().length,1);
const cancel=(action,msg)=>{const from=snap();touch('pointerdown',1,x,y);advance(280);action();advance(540);assert.equal(snap(),from,msg);};
cancel(()=>touch('pointercancel',1,x,y),'cancelled');
cancel(()=>touch('lostpointercapture',1,x,y),'lost contact');
cancel(()=>{touch('pointerdown',2,x+50,y);touch('pointerup',1,x,y);touch('pointerup',2,x+50,y);},'pinch');
cancel(()=>{doc.visibilityState='hidden';docs.get('visibilitychange')();doc.visibilityState='visible';},'page hidden');
cancel(()=>{node('btn-range').events.get('click')();node('legend-close').events.get('click')();touch('pointerup',1,x,y);},'panel toggled');
z.follow(true);touch('pointerdown',1,x,y);touch('pointermove',1,x+18,y);advance(600);touch('pointerup',1,x+18,y);
assert.equal(z.mode()[1],'abc123','movement cancels hold while Following');
touch('pointerdown',1,x,y);advance(500);touch('pointerup',1,x,y);assert.equal(z.mode()[1],'','stationary hold exits Follow');
z.hit();touch('pointerdown',1,x,y);advance(55);touch('pointerup',1,x,y);assert.equal(z.selected(),'abc123','quick aircraft tap still selects');
console.log('PASS long press/Home, stationary one-shot, saved Home and zoom, quota/weather separation, stale-generation invalidation, cancel paths, Follow exit and ordinary aircraft tap');
