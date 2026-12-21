/* eslint-disable no-new-func -- test harness loads app.js functions via new Function in unit tests */
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs');
const js = fs.readFileSync('web/app.js', 'utf8');
const html = fs.readFileSync('web/index.html', 'utf8');
assert.doesNotMatch(js, /cur\.precipitation|typeof c\.precip|cloud_cover,precipitation/, 'Precip is no longer forecast circles');
assert.match(html, /flight-web-release" content="32"/);
const start = js.indexOf('/* observed precipitation start */');
const end = js.indexOf('/* observed precipitation end */');
assert.ok(start >= 0 && end > start, 'observed client is present');
const run = new Function('assert', `
var now=1797740400000, requests=[], tileReads=[], paints=[], active=true;
var Date={now:()=>now}; var S={layers:4}, W=256,H=256,DPR=1,view={lat:32,lon:-110};
var ctx={save(){},restore(){},drawImage(...a){paints.push(a)}};
var scale=()=>1024, mercX=()=>0.375,mercY=()=>0.375, clamp=(x,l,h)=>Math.max(l,Math.min(x,h));
var weatherCanFetch=()=>active, weatherSourceMs=t=>Number.isSafeInteger(t)&&t*1000<=now+120000?t*1000:0, weatherFresh=(s,max)=>!!s&&now-s<=max,weatherUTC=()=> '04:18Z';
var apiJson=p=>{requests.push(p);return Promise.resolve({frame:(now-120000)/1000})};
var readTile=p=>{tileReads.push(p);return Promise.resolve({coverage:'full', present:false,img:null})};
const flush=()=>new Promise(setImmediate);
` + js.slice(start,end) + `
return (async()=>{
  const layer=createObservedLayer({layer:4,maxAge:600000,opacity:.72,label:'Precip',
    endpoint:'/api/observed-precip',tileBase:'/tiles/precip/',noCoverage:'no radar coverage',
    clear:'no precipitation detected',readTile:p=>readTile(p)});
  layer.refresh(); await flush();
  assert.deepEqual(requests,['/api/observed-precip']);
  layer.draw(); assert.match(layer.status(),/loading/i); await flush();
  layer.draw(); assert.match(layer.status(),/no precipitation detected/i);
  assert.equal(paints.length,0); assert.ok(tileReads.every(p=>p.startsWith('/tiles/precip/')));
  mercX=()=>0.875; readTile=()=>Promise.resolve({coverage:'none',present:false,img:null});
  layer.draw(); await flush(); layer.draw();
  assert.match(layer.status(),/no radar coverage/i);
  mercX=()=>0.625; readTile=()=>Promise.resolve({coverage:'full',present:true,img:{}});
  layer.draw(); await flush(); layer.draw();
  assert.match(layer.status(),/observed/i); assert.ok(paints.length>0);
  const before=paints.length; now+=11*60000; layer.draw();
  assert.equal(paints.length,before); assert.match(layer.status(),/stale/i);
  S.layers=0; layer.refresh(); assert.equal(requests.length,1);
  console.log('PASS observed precipitation client: dry, uncovered, wet, stale, off');
})();
`);
run(assert).catch(e=>{console.error(e);process.exitCode=1});
