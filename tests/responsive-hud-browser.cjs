'use strict';
// Run with an existing local Chromium and Playwright. All page I/O is intercepted.
const { chromium } = require('playwright');
const { strict: assert } = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const capture = process.env.HUD_SCREENSHOTS;
const sizes = [[320,568,20,0,0],[390,844,47,34,0],[568,320,0,0,0],[667,375,0,21,44],[844,390,0,21,44]];
const origin = 'https://airspace-hud.test';
const geometry = (page, ids) => page.evaluate(ids => Object.fromEntries(ids.map(id => {
  const el = document.getElementById(id), r = el?.getBoundingClientRect();
  if (!r) return [id,null];
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return [id,{x:r.x,y:r.y,w:r.width,h:r.height,hit:el.contains(hit),overflow:el.scrollWidth > el.clientWidth}];
})),ids);
function intersect(a,b){ return Math.min(a.x+a.w,b.x+b.w) > Math.max(a.x,b.x) && Math.min(a.y+a.h,b.y+b.h) > Math.max(a.y,b.y); }
(async()=>{
  const b = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE || '/tmp/chromium',args:['--disable-dev-shm-usage']});
  let failed = false;
  try { for (const [w,h,top,bottom,side] of sizes) {
    const c = await b.newContext({viewport:{width:w,height:h},isMobile:true,hasTouch:true,serviceWorkers:'block'});
    const p = await c.newPage();
    try {
      await p.addInitScript(()=>localStorage.setItem('flight-web-settings-v1',JSON.stringify({home:{lat:32,lon:-111},range:2500})));
      await p.route('**/*',r=>{
        const u=new URL(r.request().url());
        if(u.origin!==origin)return r.abort();
        if(u.pathname==='/api/adsb')return r.fulfill({headers:{'X-Flight-Aircraft-Source':'adsb.lol'},json:{now:Date.now(),ac:[]}});
        const f=path.join(root,u.pathname);
        return fs.existsSync(f)&&fs.statSync(f).isFile()?r.fulfill({path:f}):r.fulfill({status:404,body:''});
      });
      await p.goto(origin+'/index.html');
      await p.evaluate(([top,bottom,side])=>Object.entries({sat:top,sab:bottom,sal:side,sar:side}).forEach(([n,v])=>document.documentElement.style.setProperty('--'+n,v+'px')),[top,bottom,side]);
      const ids = await p.locator('#topbar button').evaluateAll(b=>b.map(x=>x.id));
      const primary = await geometry(p,ids.concat('btn-controls'));
      await p.locator('#btn-settings').tap();
      const close = (await geometry(p,['settings-close']))['settings-close'];
      await p.locator('#settings-close').tap();
      let compact = null;
      if (w===568) {
        await p.locator('#btn-controls').tap();
        compact = await p.evaluate(()=>{const s=document.getElementById('control-stack');return [s.scrollHeight,s.clientHeight,!!document.querySelector('#control-scroll-hint')?.getBoundingClientRect().height];});
        const cdp=await c.newCDPSession(p), stack=await p.locator('#control-stack').boundingBox();
        const sx=stack.x+stack.width/2, sy=stack.y+stack.height-14;
        for(let i=0;i<3;i++){await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:sx,y:sy}]});for(let d=8;d<82;d+=8)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:sx,y:sy-d}]});await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await p.waitForTimeout(160);}
        compact.push((await geometry(p,['btn-home','btn-settings2'])));
        await p.locator('#btn-controls').tap();
      }
      await p.evaluate(()=>{
        document.body.classList.add('has-banner');
        const copy={banner:'HIJACK · AIRLINE123 · SQUAWK 7500','follow-chip':'FOLLOWING AIRLINE123 · STALE ×','map-coverage':'Outside last ADS-B search: not scanned','weather-data-status':'Radar frame 17:46Z · coverage unconfirmed · Forecast partial · 28/35 sites · incomplete layers · METAR unavailable'};
        Object.entries(copy).forEach(([id,text])=>{const e=document.getElementById(id);e.classList.remove('hidden');e.textContent=text;});
        document.getElementById('weather-data-pill').classList.remove('hidden');
        document.getElementById('banner').classList.add('emergency');
        document.getElementById('weather-radar-credit').classList.remove('hidden');
      });
      const hud = await geometry(p,['banner','follow-chip','map-coverage','weather-data-pill']);
      const overlaps = [];
      for (const [i,a] of Object.values(hud).entries()) for(const [j,b] of Object.values(hud).entries()) if(i<j&&intersect(a,b))overlaps.push([Object.keys(hud)[i],Object.keys(hud)[j]]);
      if(capture)await p.screenshot({path:path.join(capture,'hud-'+w+'x'+h+'.png')});
      console.log(JSON.stringify({w,h,short:Object.entries(primary).filter(([,r])=>r.w<44||r.h<44||r.overflow||!r.hit).map(([k,r])=>[k,r.w,r.h,r.overflow,r.hit]),close,compact,overlaps,hud}));
      for(const [id,r] of Object.entries(primary))assert.ok(r.w>=44 && r.h>=44 && !r.overflow && r.hit,id+' touch area, label and actual hit');
      assert.ok(close.w>=44&&close.h>=44&&close.hit,'Settings Close area and hit');
      assert.deepEqual(overlaps,[],'live HUD does not overlap');
      assert.ok(hud['follow-chip'].hit,'Follow chip is actionable');
      if(compact){assert.ok(compact[0]>compact[1]&&compact[2],'compact scroll is discoverable');assert.ok(compact[3]['btn-home'].hit && compact[3]['btn-settings2'].hit,'touch scroll reveals both shortcuts');}
    } catch(e) {failed=true;console.error(w,h,e.message);}
    finally{await c.close();}
  } } finally{await b.close();}
  if(failed)process.exitCode=1;
})().catch(e=>{console.error(e);process.exitCode=1;});
