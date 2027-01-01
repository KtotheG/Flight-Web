'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const root=path.join(__dirname,'../web'),src=fs.readFileSync(process.argv[2]||path.join(root,'app.js'),'utf8');
const chunk=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
const symbols={W:390,H:844,window:{innerWidth:390,innerHeight:844,devicePixelRatio:2},
 canvas:{style:{}},document:{body:{classList:{toggle(){}}}},downAt:{},ended:0, finishMapGesture(){symbols.ended++;symbols.downAt=null;},
 view:{lat:0,lon:179.9},followHex:'abc123',aircraft:{abc123:{lat:1,lon:-179.9,dLat:1,dLon:-179.9}},
 freeMap:false,followLocked:false,acquireStart:1000,acquireFrom:{lat:0,lon:179.9},clamp:(v,a,b)=>Math.min(b,Math.max(a,v)),home:()=>({lat:0,lon:-179.9}),positionStale:()=>false};
const geo=src.includes('function shortestLongitudeDelta')?chunk('function normalizeLongitude','function updateCamera'):'';
vm.runInNewContext(geo+chunk('function updateCamera','function fetchWxGrid') .split('/* ----------------------------------------------------------------')[0]+chunk('function layout','window.addEventListener(\'resize\''),symbols);
symbols.updateCamera(.05,1750);assert.ok(Math.abs(symbols.view.lon)>179.8,'camera must not cross Greenwich between adjacent date-line coordinates');
symbols.updateCamera(.05,2500);assert.equal(symbols.view.lon,-179.9,'lock ends at real, signed coordinate');
symbols.followHex='';symbols.view.lon=179.9;symbols.updateCamera(.08,2550);assert.ok(symbols.view.lon>179.9);
symbols.layout();assert.equal(symbols.ended,0,'duplicate size event leaves touch intact');
symbols.window.innerWidth=844;symbols.window.innerHeight=390;symbols.layout();assert.equal(symbols.ended,1,'geometry change cancels contact');
const html=fs.readFileSync(path.join(root,'index.html'),'utf8');assert.match(html,/<meta name="flight-web-release" content="32">/);
for(const x of ['app.css','config.js','manifest.json'])assert.ok(html.includes(x+'?v=32'));assert.ok(html.includes('app.js?v=36'));
assert.match(html,/<section id="setup"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*aria-labelledby="setup-title"/);
console.log('PASS mobile geo: shortest Follow/Home paths, canonical signed end, viewport contact invalidation only after dimensions change, setup modal and v24 markers');
