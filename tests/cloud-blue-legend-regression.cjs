/* eslint-disable no-new-func -- test harness loads app.js functions via new Function in unit tests */
'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs');
const edited=process.argv.includes('--stdin') ? JSON.parse(fs.readFileSync(0,'utf8')) : null;
const js=edited ? edited.js : fs.readFileSync('web/app.js','utf8');
const html=edited ? edited.html : fs.readFileSync('web/index.html','utf8');
const css=edited ? edited.css : fs.readFileSync('web/app.css','utf8');
assert.match(html,/id="cloud-color-legend" class="status-pill hidden" role="group" aria-label="Cloud color legend"/);
assert.match(html,/Darker: colder[\s\S]*Lighter: warmer[\s\S]*Faint blue: temperature unavailable/);
assert.match(css,/linear-gradient\(90deg, #3e8bec, #caedff\)/);
const start=js.indexOf('/* observed precipitation start */'), end=js.indexOf('/* observed precipitation end */');
const bill=js.indexOf('function updateWeatherDataStatus() {'), tail=js.indexOf('function refreshVisibleWeather()');
assert.ok(start>=0 && end>start && bill>=0 && tail>bill);
new Function('assert', [
'var now=1797740400000, requests=[], paints=[], replay=null;',
'var Date={now:()=>now}; var S={layers:2}, W=256,H=256,DPR=1,view={lat:32,lon:-110};',
'var ctx={save(){},restore(){},drawImage(...a){paints.push(a)}};',
'var scale=()=>1024, mercX=()=>0.375,mercY=()=>0.375, clamp=(x,l,h)=>Math.max(l,Math.min(x,h));',
'var weatherCanFetch=()=>true, weatherSourceMs=t=>Number.isSafeInteger(t) && t!==0?t*1000:0, weatherFresh=(s,max)=>!!s&&now-s<=max,weatherUTC=()=> "04:18Z";',
'var apiJson=p=>{requests.push(p);return Promise.resolve({frame:(now-120000)/1000})};',
'var nodes={}, $=k=>nodes[k]??=( {textContent:"",visible:false} ), show=(e,state)=>{e.visible=!!state};',
'var mode={coverage:"full",present:true,img:{}};',
'const flush=()=>new Promise(setImmediate);',
js.slice(start,end),js.slice(bill,tail),
'return (async()=>{',
' observedCloud=createObservedLayer({layer:2,maxAge:900000,opacity:1,label:"Clouds",endpoint:"/api/observed-cloud",tileBase:"/tiles/cloud/",noCoverage:"no satellite coverage",clear:"no clouds detected",readTile:()=>Promise.resolve(mode)});',
' const text=()=> $("weather-data-status").textContent, legend=()=> $("cloud-color-legend").visible, showStatus=()=>updateWeatherDataStatus();',
' showStatus(); assert.equal(legend(),false);',
' observedCloud.refresh(); await flush(); observedCloud.draw(); showStatus(); assert.equal(legend(),false);',
' await flush(); observedCloud.draw(); showStatus(); assert.equal(legend(),true);',
' assert.match(text(),/observed/i); assert.ok(paints.length);',
' replay={}; showStatus(); assert.equal(legend(),false); replay=null;',
' S.layers=0; showStatus(); assert.equal(legend(),false); S.layers=2;',
' mercX=()=>0.625; mode={coverage:"full",present:false,img:null};',
' observedCloud.draw(); await flush(); observedCloud.draw(); showStatus();',
' assert.match(text(),/no clouds detected/i); assert.equal(legend(),false);',
' mercX=()=>0.875; mode={coverage:"none",present:false,img:null};',
' observedCloud.draw(); await flush(); observedCloud.draw(); showStatus();',
' assert.match(text(),/no satellite coverage/i); assert.equal(legend(),false);',
' mercX=()=>0.375; observedCloud.draw(); showStatus(); assert.equal(legend(),true);',
' now+=901000; const count=paints.length; observedCloud.draw(); showStatus();',
' assert.match(text(),/stale/i); assert.equal(legend(),false); assert.equal(paints.length,count);',
' assert.deepEqual(requests,["/api/observed-cloud"]);',
' console.log("PASS Cloud temperature legend: observed, clear, uncovered, stale, Replay and off");',
'})();'
].join('\n'))(assert).catch(e=>{console.error(e);process.exitCode=1});
