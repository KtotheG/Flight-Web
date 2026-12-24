'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const src=fs.readFileSync(process.argv[2]||require('node:path').join(__dirname,'../web/app.js'),'utf8');
const read=(from,to)=>src.slice(src.indexOf(from),src.indexOf(to,src.indexOf(from)));
const box={};
vm.runInNewContext(`
 var aircraft={}, replay=null, replayHits=[], refreshes=0;
 var refreshReplay=()=>{ refreshes++; replay.shown=replayHistory.at(replay.when,replay.when); };
 ${src.includes('function aircraftPrivacyRestricted')?read('function aircraftPrivacyRestricted','function ingest('):''}
 ${read('function createReplayHistory','function replayClock')}
 globalThis.test={recordLiveReplay, replayHistory,
  setup(id,t){replay={when:t,pick:{hex:id},pickTrail:[{hex:id}],shown:replayHistory.at(t,t)}; replayHits=[{row:{hex:id}}];},
  picked(){return replay.pick||replay.pickTrail;},
  hitCount(){return replayHits.length;}, refreshes(){return refreshes;},
  load(row,t){aircraft[row.hex.toLowerCase()]={lat:row.lat,lon:row.lon,seenAt:t,callsign:row.flight};}
 };`,box);
const h=box.test, start=1797726000000;
const mk=(hex,flight,more)=>({hex,flight,lat:32,lon:-111,seen_pos:0,dbFlags:0,...more});
const eligible=mk('aaa001','N123AB'), ordinary=mk('bbb002','ITY110');
const initiallyRestricted=[mk('cd0001','MASKED'),mk('cd0002','N123AB',{dbFlags:4}),mk('cd0003','N123AB',{type:'tisb_trackfile'}),mk('~cd0004','N123AB'),mk('cd0005','LADD'),mk('cd0006','N123AB',{type:'adsb_icao_nt'})];
function frame(t,...rows){for(const row of rows)h.load(row,t);h.recordLiveReplay({now:t,ac:rows},t);}
const ids=(when,now=when)=>Array.from(h.replayHistory.at(when,now).points,p=>p.hex);
frame(start,eligible,ordinary,...initiallyRestricted);
assert.deepEqual(ids(start),['aaa001','bbb002'],'protected/masked/temporary tracks must never be retained or eligible for Replay selection');
const time=start+2500;
frame(time,eligible,ordinary);
h.setup('aaa001',time);
h.recordLiveReplay({ac:[{hex:'AAA001',dbFlags:8}]},time+400,'privacy update does not need coordinates or provider time');
assert.deepEqual(ids(start,time+400),['bbb002'],'any previous historical frame must lose newly protected aircraft');
assert.deepEqual(ids(time,time+400),['bbb002']);
assert.equal(h.replayHistory.trail('aaa001',time,time+400).length,0);
assert.ok(!h.picked(),'old selected details and cached trail invalidated immediately');
assert.equal(h.hitCount(),0);
assert.ok(h.refreshes()>0);
frame(time+2500,eligible,ordinary);
assert.deepEqual(ids(time+2500),['bbb002'],'contradictory ordinary duplicate does not reintroduce a recently protected identity');
console.log('PASS actual Replay recorder: restricted categories excluded, past observations and active selection revoked immediately, ordinary private tracks preserved');

// v31: relay notices for padded/long PRIVATE labels carry flight "PRIVATE" and revoke Replay.
{
  const t = time + 5000;
  frame(t, eligible, ordinary);
  h.setup('aaa001', t);
  const notice = { hex: 'AAA001', flight: 'PRIVATE', dbFlags: 8 };
  h.recordLiveReplay({ ac: [notice] }, t + 400, 'padded PRIVATE notice');
  assert.deepEqual(ids(t, t + 400), ['bbb002'], 'padded PRIVATE notice must purge Replay frames');
  assert.ok(!h.picked(), 'padded PRIVATE notice must clear the Replay selection');
  assert.equal(h.replayHistory.trail('aaa001', t, t + 400).length, 0);
}
console.log('PASS v31 padded PRIVATE relay notice revokes Replay frames and selection');
