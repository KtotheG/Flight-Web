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
class FixedClock extends Date{constructor(...a){super(...(a.length?a:[Date.UTC(2026,11,19,19)]));}}
const src=fs.readFileSync(process.argv[2]||path.join(__dirname,'../web/app.js'),'utf8');
const boot=src.indexOf('/* ---------------------------------------------------------------- boot */');assert.ok(boot>=0);
const fixture=[
"var lastAircraftCoverage = null;",
"window.zoomFixture={",
"  range(r){S.range=r;}, getRange(){return S.range;}, zoomLabel(){return fmtRange(S.range);},",
"  free(on){freeMap=on;}, follow(on){followHex=on?'abc123':'';},",
"  setView(lat,lon){view.lat=lat;view.lon=lon;}, view(){return {...view};},",
"  coverage(r){lastAircraftCoverage=r;}, coverageNotice(){return typeof trafficCoverageNotice==='function'?trafficCoverageNotice():null;},",
"  project, scale, mercX, mercY, invMercX, invMercY, updateChrome,",
"  photo(){S.photo=true;}, paint(){drawBasemap();return typeof photoViewport==='undefined'?null:photoViewport;},",
"  pill(){if(typeof updateCoverageReadout==='function')updateCoverageReadout();return $('map-coverage').textContent;},",
"  cache(z,x,y){var url='/tiles/eox/'+z+'/'+y+'/'+x+'.jpg?v=esri1';tiles[url]={img:{url,naturalWidth:512,naturalHeight:512},ok:true,usedAt:1};}, resetTiles(){tiles={};},",
"  failPending(){for(var u in tiles){var t=tiles[u];if(!t.ok){t.loading=false;t.failed=true;t.tries=5;t.retryAt=Infinity;t.img=null;}}},",
"}; layout();view.lat=32;view.lon=-111;})();"].join('\n');
vm.runInNewContext(src.slice(0,boot)+fixture,{window:win,document:doc,navigator:{onLine:true},Date:FixedClock,console,Math,URLSearchParams,Image:class {},
 localStorage:{getItem:()=>null,setItem:(k,v)=>writes.push(JSON.parse(v))},setTimeout:()=>1,clearTimeout(){},setInterval(){},
 fetch(...a){network.push(a);return new Promise(()=>{});}});
const z=win.zoomFixture;
function touch(ev,id,x,y){const cb=node('radar').events.get(ev);assert.ok(cb,ev);cb({pointerType:'touch',pointerId:id,clientX:x,clientY:y,preventDefault(){}});}
function startPair(x,y,span){touch('pointerdown',1,x-span/2,y);touch('pointerdown',2,x+span/2,y);}
function movePair(x,y,span){touch('pointermove',1,x-span/2,y);touch('pointermove',2,x+span/2,y);}
function release(x,y,span){touch('pointerup',1,x-span/2,y);touch('pointerup',2,x+span/2,y);}
function approx(a,b,t=1e-7){assert.ok(Math.abs(a-b)<t,a+' != '+b);}
function geoAt(x,y){const v=z.view(),s=z.scale();return {lat:z.invMercY(z.mercY(v.lat)+(y-win.innerHeight/2)/s),lon:z.invMercX(z.mercX(v.lon)+(x-win.innerWidth/2)/s)};}
function continuous(){
 z.free(true);z.range(1000);const p=geoAt(200,180);
 startPair(200,180,100);movePair(210,181,83);approx(z.getRange(),1000*100/83);
 const first=z.getRange();movePair(215,182,76);approx(z.getRange(),1000*100/76);
 assert.ok(z.getRange()>first&&!z.zoomLabel().includes('000000'));
 const projected=z.project(p.lat,p.lon);approx(projected.x,215,.01);approx(projected.y,182,.01);
 assert.equal(writes.length,0);assert.equal(network.length,0);release(215,182,76);assert.equal(writes.length,1);
 z.free(false);z.range(1000);const h=z.view();
 startPair(250,181,120);movePair(250,181,30);approx(z.getRange(),2500);
 assert.deepEqual(z.view(),h,'Home pinch must not move camera');release(250,181,30);
 z.range(5);z.follow(true);const f=z.view();
 startPair(260,180,90);movePair(270,190,320);approx(z.getRange(),5*90/320);
 assert.deepEqual(z.view(),f,'Follow pinch must not move camera');
 movePair(270,190,1200);approx(z.getRange(),0.5); /* closer zoom floor: 0.05 NM */
 assert.equal(z.zoomLabel(),'0.05');release(270,190,1200);
 z.follow(false);z.range(142);node('btn-range-cycle').events.get('click')();approx(z.getRange(),250);
 console.log('PASS actual app.js: continuous 100→120.48→131.58, exact finger anchor, Home/Follow lock, 0.05–250 NM bounds, quick presets, no intermediate poll/write');
}
function photo(){
 const area=win.innerWidth*win.innerHeight;
 z.setView(32,-111);z.range(1000);z.photo();
 const sc=z.scale(), level=Math.round(Math.log(sc/256)/Math.LN2), n=2**level, cx=z.mercX(-111)*n,cy=z.mercY(32)*n;
 const size=sc/n,left=Math.floor(cx-win.innerWidth/(2*size)),right=Math.floor(cx+win.innerWidth/(2*size));
 const top=Math.floor(cy-win.innerHeight/(2*size)),bottom=Math.floor(cy+win.innerHeight/(2*size));
 for(let y=top;y<=bottom;y++)z.cache(level,Math.floor(cx),y);
 const strip=z.paint();
 const pz=level-4;assert.ok(pz>=2);
 for(let x=left;x<=right;x++)for(let y=top;y<=bottom;y++)z.cache(pz,Math.floor(x/16),Math.floor(y/16));
 canvasDraw.length=0;const filled=z.paint();
 const parent=canvasDraw.find(d=>d[0]?.url?.startsWith('/tiles/eox/'+pz+'/'));
 assert.ok(parent,'georeferenced cached ancestor four levels down must fill the rectangular holes');
 assert.equal(parent.length,9);assert.equal(parent[3],32);assert.equal(parent[4],32,'crop respects the actual 512px decoded ancestor');
 assert.ok(parent[7]<size+1&&parent[8]<size+1,'draw only one geographic footprint, no viewport stretch');
 assert.ok(strip.missing>0&&strip.ready>0);assert.equal(filled.missing,0);approx(filled.ready+filled.lower,area,.1);
 /* Exact tiles that are still downloading are a placeholder, not a settled lower-detail fallback. */
 assert.ok(filled.lower>0);assert.equal(filled.lowerLoading,true,'exact tiles are still loading in this fixture');
 assert.doesNotMatch(z.pill(),/lower detail/,'lower-detail pill waits until exact tiles stop loading');
 z.failPending();const settled=z.paint();
 assert.ok(settled.lower>0);assert.equal(settled.lowerLoading,false);
 assert.match(z.pill(),/lower detail/,'lower-detail pill shown once the exact tiles failed');
 z.resetTiles();canvasDraw.length=0;
 z.cache(level+2,Math.floor(cx)*4+1,Math.floor(cy)*4+2);
 const descendant=z.paint();
 const retained=canvasDraw.find(d=>d[0]?.url?.startsWith('/tiles/eox/'+(level+2)+'/'));
 assert.ok(retained&&descendant.ready>0&&descendant.missing>0,'two-level cached descendants fill only their proper geographic quarter');
 assert.ok(retained[3]<=size/4+1&&retained[4]<=size/4+1,'cached higher detail is not stretched into missing areas');
 z.resetTiles();z.paint();assert.match(z.pill(),/Satellite coverage incomplete/);
 z.coverage({lat:32,lon:-111,radius:250,receivedAt:1700000000000});
 z.range(2500);assert.equal(z.coverageNotice(),'','v34: centre of the view is inside the last 250 NM scan');
 z.coverage({lat:20,lon:-111,radius:250,receivedAt:1700000000000});assert.match(z.coverageNotice(),/Outside last ADS-B search: not scanned/,'centre genuinely outside the last scan');
 z.range(10);assert.match(z.coverageNotice(),/not scanned/,'v34: centre still outside the last scan at any zoom');
 z.coverage({lat:32,lon:-111,radius:250,receivedAt:1700000000000});assert.equal(z.coverageNotice(),'','fresh scan centred on the view clears the notice');
 console.log('PASS actual app.js: partial-width fixture, registered ancestor covers viewport, explicit lower-detail/missing state, honest ADS-B footprint');
}
if(mode==='pinch'||mode==='all')continuous();
if(mode==='photo'||mode==='all')photo();
