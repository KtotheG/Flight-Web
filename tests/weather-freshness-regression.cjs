'use strict';
const fs=require('fs'), assert=require('assert/strict');
const source=fs.readFileSync(process.argv[2]||require('path').join(__dirname,'../web/app.js'),'utf8');
function extract(start,end){const i=source.indexOf(start);assert.ok(i>=0,start);return source.slice(i,source.indexOf(end,i+start.length));}
const helpers=extract('function weatherSourceMs','/* weather-clock helpers end */');
const fetchRain=extract('function fetchRain()','/* ---------------------------------------------------------------- rendering */');
const showReport=extract('var reportRecords = ','function cycleFavorite()');
const run=new Function('assert',`
let now=1797726000000;const DateClass=globalThis.Date;function Date(stamp){return new DateClass(stamp)} Date.now=()=>now; Date.parse=DateClass.parse;
let rainInfo=null,rainFetched=0,radarCoverage=0,station='KAAA',wxTab='metar',reportGeneration=0,reportRequestedAt=0;
const pending=[],box={};const $=()=>box,REPORT_SOURCE={metar:'AWC'};
const apiJson=()=>new Promise((resolve,reject)=>pending.push({resolve,reject}));
const apiOperation=(path, consume)=>apiJson(path).then(consume), weatherCanFetch=()=>true;
const flush=()=>new Promise(setImmediate);
`+helpers+fetchRain+showReport+`
return (async()=>{
assert.equal(weatherSourceMs('2026-12-19T00:00',true),DateClass.parse('2026-12-19T00:00Z'));
assert.equal(weatherSourceMs('invalid'),0);
assert.equal(weatherSourceMs(now+600000),0);
fetchRain(); pending[0].resolve({radar:{past:[{time:now/1000,path:'/v2/radar/abcdef12'}]}});await flush();
assert.equal(rainInfo.state,'ready');
now+=300000;fetchRain();pending[1].resolve({radar:{past:[]}});await flush();
assert.equal(rainInfo.state,'empty');assert.equal(rainInfo.frame,null);
now+=300000;fetchRain();pending[2].reject(Error('offline'));await flush();
assert.equal(rainInfo.state,'failed');assert.equal(rainInfo.frame,null);
showReport();station='KBBB';showReport();station='KAAA';showReport();
pending[5].resolve({text:async()=>JSON.stringify([{rawOb:'NEW',obsTime:now/1000}])});await flush();
pending[3].resolve({text:async()=>JSON.stringify([{rawOb:'OLD',obsTime:now/1000-3600}])});await flush();
assert.match(box.textContent,/NEW/);assert.doesNotMatch(box.textContent,/OLD/);
showReport();pending[6].resolve({text:async()=>JSON.stringify([{rawOb:'UNKNOWN'}])});await flush();
assert.match(box.textContent,/Source time unverified/);
now+=300000;fetchRain();pending[7].resolve({radar:{past:[{time:(now-910000)/1000,path:'/v2/radar/abcdef10'}]}});await flush();
assert.equal(rainInfo.state,'stale','older frame cannot become current after a failure');
console.log('PASS weather clock, radar ready/empty/failure, A→B→A and unknown report time');
})();
`);
run(assert).catch(e=>{console.error(e);process.exitCode=1;});
