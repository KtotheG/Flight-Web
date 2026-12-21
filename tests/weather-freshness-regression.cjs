/* eslint-disable no-new-func -- test harness loads app.js functions via new Function in unit tests */
'use strict';
const fs=require('fs'), assert=require('assert/strict');
const source=fs.readFileSync(process.argv[2]||require('path').join(__dirname,'../web/app.js'),'utf8');
function extract(start,end){const i=source.indexOf(start);assert.ok(i>=0,start);return source.slice(i,source.indexOf(end,i+start.length));}
const helpers=extract('function weatherSourceMs','/* weather-clock helpers end */');
const fetchRain=extract('function fetchRain()','/* ---------------------------------------------------------------- rendering */');
const showReport=extract('var reportRecords = ','function cycleFavorite()');
const run=new Function('assert',`
let now=1797726000000;const DateClass=globalThis.Date;function Date(stamp){return new DateClass(stamp)} Date.now=()=>now; Date.parse=DateClass.parse; Date.UTC=DateClass.UTC;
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

// v33 HOLD 1: plain HHMMZ across the UTC midnight / month boundary.
{
  const midnightNow=DateClass.parse('2026-12-21T00:05:00Z');
  assert.equal(atisTextTime('PHX ATIS INFO J 2351Z.',midnightNow),DateClass.parse('2026-12-20T23:51:00Z'),'plain 2351Z at 00:05Z Dec 21 resolves to Dec 20 23:51Z');
  assert.equal(atisTextTime('PHX ATIS INFO J 0002Z.',midnightNow),DateClass.parse('2026-12-21T00:02:00Z'));
  const newYear=DateClass.parse('2027-01-01T00:10:00Z');
  assert.equal(atisTextTime('ATIS INFO A 2355Z.',newYear),DateClass.parse('2026-12-31T23:55:00Z'),'year boundary');
  assert.equal(atisTextTime('ATIS INFO A 202351Z.',midnightNow),DateClass.parse('2026-12-20T23:51:00Z'),'DDHHMMZ unchanged');
  const savedNow=now; now=midnightNow;
  station='KPHX'; wxTab='atis'; reportRecords.clear(); shownReport=null;
  showReport(); pending[pending.length-1].resolve({text:async()=>'ATIS-OBSERVED 2026-12-20T23:45:00Z\\nPHX ATIS INFO I 2345Z. OLD'}); await flush();
  assert.equal(shownReport.stamp,DateClass.parse('2026-12-20T23:45:00Z'));
  showReport(); pending[pending.length-1].resolve({text:async()=>'PHX ATIS INFO J 2351Z. NEWER'}); await flush();
  assert.equal(shownReport.stamp,DateClass.parse('2026-12-20T23:51:00Z'),'newer 2351Z replaces 23:45Z across midnight');
  assert.match(shownReport.text,/NEWER/); assert.ok(!shownReport.retained);
  // v33 HOLD 2: offsets, six fractional digits, and all ATIS-OBSERVED header lines stripped.
  assert.equal(weatherSourceMs('2026-12-20T23:51:00.123456Z',true),DateClass.parse('2026-12-20T23:51:00.123Z'));
  assert.equal(weatherSourceMs('2026-12-21T00:30:00+01:00',true),DateClass.parse('2026-12-20T23:30:00Z'));
  assert.equal(weatherSourceMs('2026-12-20T16:30:00.654321-07:00',true),DateClass.parse('2026-12-20T23:30:00.654Z'));
  const two=parseAtisReport('ATIS-OBSERVED 2026-12-21T00:30:00+01:00\\nARRIVAL ATIS\\nDFW ARR INFO W 2330Z.\\n\\nATIS-OBSERVED 2026-12-20T23:50:00.123456Z\\nDEPARTURE ATIS\\nDFW DEP INFO X 2350Z.','KDFW',midnightNow);
  assert.doesNotMatch(two.text,/ATIS-OBSERVED/,'every header line is stripped');
  assert.equal(two.stamp,DateClass.parse('2026-12-20T23:50:00.123Z'));
  assert.ok(two.text.includes("ARRIVAL ATIS") && two.text.includes("DEPARTURE ATIS"));
  now=savedNow;
}
console.log('PASS weather clock, radar ready/empty/failure, A→B→A and unknown report time, v33 ATIS midnight/offset/header cases');
})();
`);
run(assert).catch(e=>{console.error(e);process.exitCode=1;});
