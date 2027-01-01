'use strict';
const a=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const s=fs.readFileSync(process.argv[2]||require('node:path').join(__dirname,'../web/app.js'),'utf8');
const tile=s.slice(Math.max(0,s.lastIndexOf('var tileInFlight',s.indexOf('function tile(')))||s.indexOf('function tile('),s.indexOf('/* Draw a slippy'));
let now=0,timers=[],images=[];
const clock={now:()=>now};
const v={Date:clock,tiles:{},Image:class{constructor(){images.push(this);}},setInterval(){},setTimeout(f,d){timers.push({f,d});return timers.length;},clearTimeout(i){timers[i-1].f=null;}};
vm.runInNewContext(tile,v);
for(let i=0;i<100;i++)v.tile('/box/'+i);
a.equal(images.length,24,'in-flight tile requests bounded at TILE_LIMIT 24 (raised from 12 for faster photo fill)');
const first=images[0],late=first.onload;
const timer=timers.find(t=>t.f);a.ok(timer,'a hanging image must get a deadline');
now+=timer.d;timer.f();late();
a.equal(v.tiles['/box/0'].ok,false,'late abandoned callback cannot revive image');
now+=3001;v.tile('/box/0');a.notEqual(images.at(-1),first);
for(let i=0;i<268;i++){now+=1;v.tile('/fresh/'+i);const im=images.at(-1);im.naturalWidth=512;im.naturalHeight=512;if(im.onload) im.onload();}
a.ok(Object.values(v.tiles).filter(t=>t.ok).reduce((sum,t)=>sum+(t.img.naturalWidth*t.img.naturalHeight*4),0)<=64*1024*1024,'decoded tile byte estimate bounded');
const boot=s.slice(s.indexOf('/* ---------------------------------------------------------------- boot */'));
a.ok(boot.indexOf("params.get('home')")<boot.indexOf('view.lat = home().lat')&&boot.indexOf('view.lat = home().lat')<boot.indexOf('poll();'));

a.match(s,/refreshReplayPicker\(/);
console.log('PASS mobile shell: tile deadline, retry, in-flight/decoded budgets, Home camera init order, Replay picker hook');

(async()=>{
 const cleanStart=boot.indexOf("if ('serviceWorker'"), cleanEnd=boot.indexOf('window.FlightWeb');
 const removed=[], dropped=[], base='https://fixture.test/app/', reg=(scope,name)=>({scope,active:{scriptURL:base+name},unregister(){removed.push(name);}});
 const registrations=[reg(base,'sw.js?v=15'),reg(base,'foreign.js'),reg('https://fixture.test/another/','sw.js')];
 vm.runInNewContext(boot.slice(cleanStart,cleanEnd),{navigator:{serviceWorker:{getRegistrations:async()=>registrations}},location:{href:base+'index.html'},URL,window:{caches:true},caches:{keys:async()=>['flight-web-old','shared-app-cache'],delete:async k=>dropped.push(k)}});
 await new Promise(setImmediate);
 a.deepEqual(removed,['sw.js?v=15']);a.deepEqual(dropped,['flight-web-old']);
 console.log('PASS cleanup leaves unrelated registration and cache intact');
})().catch(e=>{console.error(e);process.exitCode=1;});

const root=require('node:path').join(__dirname,'../web');
const html=fs.readFileSync(require('node:path').join(root,'index.html'),'utf8');
const worker=fs.readFileSync(require('node:path').join(root,'sw.js'),'utf8');
a.match(html,/<meta name="flight-web-release" content="32">/);
for(const asset of ['manifest.json','app.css','config.js'])a.ok(html.includes(asset+'?v=32'),asset+' cache revision');a.ok(html.includes('app.js?v=36'),'app.js cache revision');
a.match(worker,/shell v24/);
a.doesNotMatch(worker,/addEventListener\(['"]fetch/);
