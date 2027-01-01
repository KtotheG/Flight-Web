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
  /* v34: the newest bulletin time 2350Z (issue provenance) is shown; 23:50:00.123Z is only the relay observation. */
  assert.equal(two.stamp,DateClass.parse('2026-12-20T23:50:00Z'));assert.equal(two.provenance,'issue');
  assert.ok(two.text.includes("ARRIVAL ATIS") && two.text.includes("DEPARTURE ATIS"));
  now=savedNow;
}
// v34 Codex HOLD regressions: HHMMZ future tolerance, per-kind ARR/DEP merge, Issue vs Observed provenance.
{
  const savedNow=now;
  const P=s=>DateClass.parse(s);
  // 1. cached 23:50 -> plain 0030Z at 23:55Z -> valid 2356Z: the last bulletin wins.
  now=P('2026-12-20T23:50:30Z');
  station='KPHX'; wxTab='atis'; reportRecords.clear(); shownReport=null;
  showReport(); pending[pending.length-1].resolve({text:async()=>'PHX ATIS INFO L 2350Z. CACHED2350'}); await flush();
  assert.equal(shownReport.stamp,P('2026-12-20T23:50:00Z'));
  now=P('2026-12-20T23:55:00Z');
  assert.equal(atisTextTime('PHX ATIS INFO M 0030Z.',now),P('2026-12-20T00:30:00Z'),'plain 0030Z at 23:55Z resolves to today 00:30Z (2-minute future limit)');
  showReport(); pending[pending.length-1].resolve({text:async()=>'PHX ATIS INFO M 0030Z. STRAY0030'}); await flush();
  assert.match(shownReport.text,/CACHED2350/,'plain 0030Z resolved into the future cannot replace cached 23:50');
  now=P('2026-12-20T23:56:30Z');
  showReport(); pending[pending.length-1].resolve({text:async()=>'PHX ATIS INFO M 2356Z. VALID2356'}); await flush();
  assert.match(shownReport.text,/VALID2356/,'valid 2356Z bulletin wins');
  assert.equal(shownReport.stamp,P('2026-12-20T23:56:00Z'));
  assert.equal(atisTextTime('PHX ATIS INFO A 0001Z.',P('2026-12-20T23:59:30Z')),P('2026-12-21T00:01:00Z'),'within 2 minutes ahead still allowed');

  // 2. 23:45 ARR / 23:40 DEP updated with 23:30 ARR / 23:50 DEP keeps 23:45 ARR and 23:50 DEP.
  now=P('2026-12-20T23:55:00Z');
  station='KDFW'; reportRecords.clear(); shownReport=null;
  showReport(); pending[pending.length-1].resolve({text:async()=>'ATIS-OBSERVED 2026-12-20T23:45:10Z\\nATIS-PART ARRIVAL 2026-12-20T23:45:10Z\\nATIS-PART DEPARTURE 2026-12-20T23:40:10Z\\nARRIVAL ATIS\\nDFW ARR INFO A 2345Z. ARR2345\\n\\nDEPARTURE ATIS\\nDFW DEP INFO B 2340Z. DEP2340'}); await flush();
  showReport(); pending[pending.length-1].resolve({text:async()=>'ATIS-OBSERVED 2026-12-20T23:50:10Z\\nATIS-PART DEPARTURE 2026-12-20T23:50:10Z\\nARRIVAL ATIS\\nDFW ARR INFO Z 2330Z. ARR2330\\n\\nDEPARTURE ATIS\\nDFW DEP INFO C 2350Z. DEP2350'}); await flush();
  assert.match(shownReport.text,/ARR2345/,'newer cached 23:45 arrival kept');
  assert.doesNotMatch(shownReport.text,/ARR2330/,'older 23:30 arrival does not replace 23:45 arrival');
  assert.match(shownReport.text,/DEP2350/,'newer 23:50 departure kept');
  assert.doesNotMatch(shownReport.text,/DEP2340/,'older 23:40 departure replaced');
  assert.doesNotMatch(shownReport.text,/ATIS-PART|ATIS-OBSERVED/,'internal markers stripped');
  const secs=Object.fromEntries(shownReport.sections.map(x=>[x.kind,x.stamp]));
  assert.equal(secs.arrival,P('2026-12-20T23:45:00Z'),'arrival keeps its own time');
  assert.equal(secs.departure,P('2026-12-20T23:50:00Z'),'departure keeps its own time');
  // Mixed plain ARR + JSON DEP normalized by the relay: both parts readable.
  const mixed=parseAtisReport('ATIS-OBSERVED 2026-12-20T23:50:00Z\\nATIS-PART DEPARTURE 2026-12-20T23:50:00Z\\nARRIVAL ATIS\\nDFW ARR INFO W 2345Z.\\n\\nDEPARTURE ATIS\\nDFW DEP INFO X 2350Z.','KDFW',now);
  assert.equal(mixed.sections.length,2); assert.doesNotMatch(mixed.text,/[{}]/);

  // 6. Relay observation is "Observed"; only the bulletin time is "Issue".
  now=P('2026-12-21T04:18:27Z');
  station='KPHX'; reportRecords.clear(); shownReport=null;
  showReport(); pending[pending.length-1].resolve({text:async()=>'ATIS-OBSERVED 2026-12-21T04:13:52Z\\nPHX ATIS INFO M 0351Z. CAPTURED'}); await flush();
  updateReportAge();
  assert.match(box.textContent,/\\nIssue 03:51Z\\n/,'bulletin 0351Z labelled Issue: '+box.textContent);
  assert.doesNotMatch(box.textContent,/Issue 04:13Z/,'relay observation not labelled Issue');
  // Later relay observation of the unchanged bulletin keeps Issue 03:51Z.
  now=P('2026-12-21T04:25:00Z');
  showReport(); pending[pending.length-1].resolve({text:async()=>'ATIS-OBSERVED 2026-12-21T04:24:10Z\\nPHX ATIS INFO M 0351Z. CAPTURED'}); await flush();
  assert.match(box.textContent,/\\nIssue 03:51Z\\n/,'later observation of unchanged bulletin: '+box.textContent);
  // Bulletin without its own time: relay time is labelled Observed.
  station='KLAX'; reportRecords.clear(); shownReport=null;
  showReport(); pending[pending.length-1].resolve({text:async()=>'ATIS-OBSERVED 2026-12-21T04:13:52Z\\nLAX ATIS INFO Q. NOTIME'}); await flush();
  assert.match(box.textContent,/\\nObserved 04:13Z\\n/,'relay-only time labelled Observed: '+box.textContent);
  assert.doesNotMatch(box.textContent,/Issue/);
  now=savedNow;
}
// v34 PR #11 HOLD 1: untimed split sections never inherit the other section's global observation;
// a dated section is preserved against an undated replacement (both directions).
{
  const savedNow=now, P=s=>DateClass.parse(s);
  now=P('2026-12-20T23:55:00Z');
  const look=async body=>{showReport(); pending[pending.length-1].resolve({text:async()=>body}); await flush(); return shownReport;};
  const sec=k=>Object.fromEntries(shownReport.sections.map(x=>[x.kind,x]))[k];
  // Direction A: dated ARR 2345Z kept vs untimed plain ARR + JSON DEP observed 23:50Z.
  station='KDFW'; wxTab='atis'; reportRecords.clear(); shownReport=null;
  await look('ATIS-OBSERVED 2026-12-20T23:45:10Z\\nATIS-PART ARRIVAL 2026-12-20T23:45:10Z\\nARRIVAL ATIS\\nDFW ARR INFO A. ARR2345 NODATE\\n\\nDEPARTURE ATIS\\nDFW DEP INFO B 2340Z. DEP2340');
  assert.equal(sec('arrival').stamp,P('2026-12-20T23:45:10Z'),'cached arrival dated by its own part observation');
  const undated=parseAtisReport('ATIS-OBSERVED 2026-12-20T23:50:00Z\\nATIS-PART DEPARTURE 2026-12-20T23:50:00Z\\nARRIVAL ATIS\\nDFW ARR INFO Q. ARRQ NODATE\\n\\nDEPARTURE ATIS\\nDFW DEP INFO X 2350Z. DEP2350','KDFW',now);
  assert.equal(Object.fromEntries(undated.sections.map(x=>[x.kind,x.stamp])).arrival,0,'untimed arrival does not inherit global 23:50');
  await look('ATIS-OBSERVED 2026-12-20T23:50:00Z\\nATIS-PART DEPARTURE 2026-12-20T23:50:00Z\\nARRIVAL ATIS\\nDFW ARR INFO Q. ARRQ NODATE\\n\\nDEPARTURE ATIS\\nDFW DEP INFO X 2350Z. DEP2350');
  assert.match(shownReport.text,/ARR2345/,'dated cached arrival preserved against untimed arrival');
  assert.doesNotMatch(shownReport.text,/ARRQ/,'untimed arrival did not replace dated arrival');
  assert.match(shownReport.text,/DEP2350/,'dated departure updated');
  assert.equal(sec('arrival').stamp,P('2026-12-20T23:45:10Z'));
  await look('ARRIVAL ATIS\\nDFW ARR INFO R 2348Z. ARR2348\\n\\nDEPARTURE ATIS\\nDFW DEP INFO X 2350Z. DEP2350');
  assert.match(shownReport.text,/ARR2348/,'subsequent real ARR 2348Z is not suppressed');
  assert.doesNotMatch(shownReport.text,/ARR2345/);
  assert.equal(sec('arrival').stamp,P('2026-12-20T23:48:00Z'));
  // Direction B: dated DEP 2345Z kept vs dated ARR + untimed DEP.
  station='KDAL'; reportRecords.clear(); shownReport=null;
  await look('ATIS-OBSERVED 2026-12-20T23:45:10Z\\nATIS-PART DEPARTURE 2026-12-20T23:45:10Z\\nARRIVAL ATIS\\nDAL ARR INFO A 2340Z. ARR2340\\n\\nDEPARTURE ATIS\\nDAL DEP INFO B. DEP2345 NODATE');
  assert.equal(sec('departure').stamp,P('2026-12-20T23:45:10Z'),'cached departure dated by its own part observation');
  await look('ATIS-OBSERVED 2026-12-20T23:50:00Z\\nATIS-PART ARRIVAL 2026-12-20T23:50:00Z\\nARRIVAL ATIS\\nDAL ARR INFO X 2350Z. ARR2350\\n\\nDEPARTURE ATIS\\nDAL DEP INFO Q. DEPQ NODATE');
  assert.match(shownReport.text,/DEP2345/,'dated cached departure preserved against untimed departure');
  assert.doesNotMatch(shownReport.text,/DEPQ/,'untimed departure did not replace dated departure');
  assert.match(shownReport.text,/ARR2350/,'dated arrival updated');
  assert.equal(sec('departure').stamp,P('2026-12-20T23:45:10Z'));
  await look('ARRIVAL ATIS\\nDAL ARR INFO X 2350Z. ARR2350\\n\\nDEPARTURE ATIS\\nDAL DEP INFO R 2348Z. DEP2348');
  assert.match(shownReport.text,/DEP2348/,'subsequent real DEP 2348Z is not suppressed');
  assert.doesNotMatch(shownReport.text,/DEP2345/);
  // Single (combined) report without its own time still uses the relay observation.
  now=P('2026-12-21T04:18:27Z');
  const single=parseAtisReport('ATIS-OBSERVED 2026-12-21T04:13:52Z\\nLAX ATIS INFO Q. NOTIME','KLAX',P('2026-12-21T04:18:27Z'));
  assert.equal(single.sections[0].stamp,P('2026-12-21T04:13:52Z'),'combined single report keeps relay observation');
  // Explicit DDHHMMZ: same 2-minute future limit and calendar-day validation.
  now=P('2026-12-20T23:55:00Z');
  assert.notEqual(atisTextTime('PHX ATIS INFO A 210030Z.',now),P('2026-12-21T00:30:00Z'),'210030Z at 23:55Z is 35 min ahead: rejected');
  station='KPHX'; reportRecords.clear(); shownReport=null;
  await look('PHX ATIS INFO L 2350Z. CACHED2350');
  await look('PHX ATIS INFO M 210030Z. STRAY210030');
  assert.match(shownReport.text,/CACHED2350/,'210030Z cannot replace cached 23:50');
  assert.doesNotMatch(shownReport.text,/STRAY210030/);
  now=P('2026-12-20T23:56:30Z');
  await look('PHX ATIS INFO M 202356Z. VALID2356');
  assert.match(shownReport.text,/VALID2356/,'202356Z a minute later wins');
  assert.equal(atisTextTime('PHX ATIS INFO A 202356Z.',now),P('2026-12-20T23:56:00Z'));
  assert.equal(atisTextTime('PHX ATIS INFO A 210001Z.',P('2026-12-20T23:59:30Z')),P('2026-12-21T00:01:00Z'),'explicit day within 2 minutes ahead still allowed');
  now=P('2026-03-01T12:00:00Z');
  assert.equal(atisTextTime('ATIS INFO A 301200Z.',now),0,'Feb 30 does not roll over to March 2');
  now=P('2026-05-01T12:00:00Z');
  assert.equal(atisTextTime('ATIS INFO A 311200Z.',now),0,'April 31 does not roll over to May 1');
  assert.equal(atisTextTime('ATIS INFO A 321200Z.',now),0,'day 32 rejected');
  assert.equal(atisTextTime('ATIS INFO A 011200Z.',now),P('2026-05-01T12:00:00Z'),'valid explicit day still resolves');
  now=savedNow;
}
console.log('PASS weather clock, radar ready/empty/failure, A→B→A and unknown report time, v33 ATIS midnight/offset/header cases, v34 HHMMZ tolerance, ARR/DEP merge, Issue/Observed provenance');
})();
`);
run(assert).catch(e=>{console.error(e);process.exitCode=1;});
